import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  ANSWERS_FILE,
  HANDOFF_FILE,
  MANUAL_FILE,
  QUESTIONS_FILE,
  type Answer,
  type AwayState,
  lastEventKey,
  listCount,
  loadAnswers,
  loadHandoff,
  loadState,
  readIfExists,
  saveAnswers,
  saveHandoff,
  saveState,
  stateFile,
  tailBullets,
  writeAtomic,
} from "./state.ts"
import { nextStepOf, writeHandoff } from "./drain.ts"
import { portableDrain, type PortabilityOptions } from "./portability.ts"
import { registerTools } from "./tools.ts"

const AWAY_RULES = `AWAY MODE active. The only rule this mode adds: never stop to wait for the user.
- Unblocked task? Do it. Do not ask, do not confirm plans, do not request permission.
- Blocker, ambiguity, product decision, manual QA, missing secret? Call away_defer_question (complexity "simple" or "manual_task") and take the next unblocked task.
- If that blocker cuts off a multi-step task, first save its full resumable context with away_plan_save (status "blocked"). The task is then closed for context even while blocked: if a compress tool is available, compress its message range with a one-line summary pointing at the plan id, then defer the blocker.
- End a turn only when no unblocked task remains; then reply exactly: AWAY: idle
- Never call the question tool: it blocks the session. Call away_defer_question instead.
- Everything else follows the project contract: this mode changes only when you stop for the user.`

const CONTINUE = `Continue away mode: take the next unblocked task. If none remains, reply exactly: AWAY: idle`

const BACK_RULES = `BACK: interactive mode restored.
- At most 8 lines: what finished, what is blocked.
- Then ask the deferred questions with the question tool, one entry per decision. Carry the context (what it is, why it blocks, what you tried) in exactly one place — the question text or the option labels — never both, and never repeated across options. Never compress a question to bare words.
- The deferred items are inlined below: use them as the source for those questions; open the state files only when you need more detail than the bullets carry.`

const DRAIN_NOTE = `DRAIN: one turn only. Call away_next_step with the exact next action, then stop. No summary, no file edits.`

// Run in a PARALLEL session while another session of this project stays away.
// This session is the interactive one, so the question tool works here; the
// away session keeps working and is never interrupted.
const SIDEBACK = `SIDE re-engagement: another session of this project is away and keeps working. You are the interactive one.
- Ask the deferred items with the question tool, one entry per decision. Carry the context (what it is, why it blocks, what you tried) in exactly one place — the question text or the option labels — never both, and never repeated across options. Never compress a question to bare words.
- After each answer, call away_answer(question, answer) so the away session receives it on its next turn.
- Do not run /away, /back, /drain or /resume here: they move THIS session's state, never the away one's.`

const TRACE = process.env.AWAY_TRACE ?? path.join(os.tmpdir(), "away-trace.log")
const trace = (msg: string) => {
  try {
    fs.appendFileSync(TRACE, `${new Date().toISOString()} ${msg}\n`)
  } catch {}
}

interface Options {
  maxTurns?: number
  cooldownMs?: number
  stopCommand?: string
  portability?: PortabilityOptions
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

async function commandNames(ctx: any): Promise<string[]> {
  try {
    const list = await ctx.command.list()
    const rows = list?.data ?? list ?? []
    return rows.map((c: any) => c?.name ?? c?.id).filter(Boolean)
  } catch {
    return []
  }
}

export default Plugin.define({
  id: "opencode-away",
  async setup(ctx: any) {
    trace("setup:start")
    // which location this instance serves: two instances sharing one kv row is
    // the duplicate-injection shape, and the owner gate is only as good as this
    trace(`loc project=${ctx.location?.project?.id ?? "?"} dir=${ctx.location?.directory ?? "?"}`)
    const opts = (ctx.options ?? {}) as Options
    const maxTurns = opts.maxTurns ?? 40
    const cooldownMs = opts.cooldownMs ?? 3000
    const stopCommand = opts.stopCommand ?? "loop-stop"

    const counts = () => ({
      questions: listCount(stateFile(ctx, QUESTIONS_FILE)),
      manualTasks: listCount(stateFile(ctx, MANUAL_FILE)),
    })

    // Inline the deferred bullets, newest last, capped: the agent summarizes
    // from content instead of being sent to read the files.
    const deferred = (title: string, file: string) =>
      `${title} (${listCount(file)} total, newest last):\n${tailBullets(file).join("\n") || "- none"}`

    const formatAnswers = (answers: Answer[]) =>
      answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join("\n\n")

    // Take the side-channel queue: it is delivered exactly once, wherever the
    // away session next speaks (a continuation, /back, /resume).
    const takeAnswers = async (): Promise<Answer[]> => {
      const answers = await loadAnswers(ctx)
      if (answers.length) await saveAnswers(ctx, [])
      return answers
    }

    try {
      await registerTools(ctx)
      trace("tools:ok")
    } catch (e) {
      const log = stateFile(ctx, "plugin-error.log")
      writeAtomic(log, String(e instanceof Error ? e.stack : e))
      trace("tools:error " + String(e))
    }

    // a question call in away mode is an unrecoverable stall: no execution event
    // fires until it is answered, so nothing can continue the session. A session
    // inherits this from an away ancestor (a subagent's question stalls the parent
    // waiting on it), so walk up the parent chain, bounded.
    const awayInChain = async (sessionID: string) => {
      let id: string | undefined = sessionID
      for (let depth = 0; depth < 16 && id; depth++) {
        const state = await loadState(ctx, id)
        if (state.mode === "away") return true
        if (typeof (ctx.session as any)?.get !== "function") return false
        const info: any = await (ctx.session as any).get({ sessionID: id }).catch(() => null)
        id = info?.parentID ?? undefined
      }
      return false
    }
    try {
      await ctx.tool.hook("execute.before", async (e: any) => {
        if (e?.tool !== "question") return
        if (await awayInChain(e.sessionID)) {
          throw new Error("question is blocked while this session or a parent is in away mode: call away_defer_question and continue")
        }
      })
      trace("hook:ok")
    } catch (e) {
      trace("hook:error " + String(e))
    }

    try {
      trace("commands:before")
      await withTimeout(
        ctx.command.transform((editor: any) => {
          trace("commands:cb")
          // Every command touches exactly the session it was run in: the state
          // row is keyed by that session id, nothing here is project-global.
          editor.add({
            name: "away",
            description: "Unattended mode for this session: keep working, defer human-only items instead of asking.",
            execute: async ({ sessionID }: any) => {
              const state = await loadState(ctx, sessionID)
              await saveState(ctx, sessionID, {
                ...state,
                mode: "away",
                since: Date.now(),
                turns: 0,
                lastPromptAt: Date.now(),
                // stamped so another location's plugin instance never continues
                // this session: the state lives in one global kv
                owner: {
                  projectID: ctx.location?.project?.id ?? "",
                  directory: ctx.location?.directory ?? "",
                },
              })
              await ctx.session.synthetic({ sessionID, text: AWAY_RULES, description: "away mode rules", delivery: "queue" })
              return { text: "away mode on (this session)" }
            },
          })

          editor.add({
            name: "back",
            description: "Return this session to interactive mode: short debrief, then the deferred questions asked with the question tool.",
            execute: async ({ sessionID }: any) => {
              const state = await loadState(ctx, sessionID)
              await saveState(ctx, sessionID, { ...state, mode: "back" })
              const brief = `${BACK_RULES}\n\n${deferred("Deferred questions", stateFile(ctx, QUESTIONS_FILE))}\n\n${deferred("Manual tasks", stateFile(ctx, MANUAL_FILE))}`
              const answers = await takeAnswers()
              if (answers.length) {
                await ctx.session.synthetic({
                  sessionID,
                  text: `User answered while you were away:\n${formatAnswers(answers)}`,
                  description: "side answers",
                  delivery: "queue",
                })
              }
              await ctx.session.synthetic({ sessionID, text: brief, description: "back to interactive mode", delivery: "queue" })
              return { text: "back to interactive mode" }
            },
          })

          editor.add({
            name: "sideback",
            description: "Re-engage from a parallel session while another session of this project stays away: ask the deferred items, deliver each answer with away_answer.",
            execute: async ({ sessionID }: any) => {
              // deliberately touches NO away state: the other session keeps
              // running, this one only collects and relays
              const pending = await loadAnswers(ctx)
              const brief = `${SIDEBACK}\n\n${deferred("Deferred questions", stateFile(ctx, QUESTIONS_FILE))}\n\n${deferred("Manual tasks", stateFile(ctx, MANUAL_FILE))}${
                pending.length
                  ? `\n\nAlready answered, still waiting for the away session (${pending.length}):\n${formatAnswers(pending)}`
                  : ""
              }`
              await ctx.session.synthetic({ sessionID, text: brief, description: "side re-engagement", delivery: "queue" })
              return { text: "side re-engagement: ask the deferred items, deliver answers with away_answer" }
            },
          })

          editor.add({
            name: "drain",
            description: "Freeze this session and snapshot state to handoff.md with no model turn (add --note for one next-step turn).",
            execute: async ({ sessionID, prompt }: any) => {
              const state = await loadState(ctx, sessionID)
              const frozen = { ...state, mode: "draining" as const }
              // freeze first: nothing new may start even if the snapshot fails
              await saveState(ctx, sessionID, frozen)

              // stop another plugin's loop only when it is actually registered:
              // an unknown name makes the server start a turn, which hangs drain
              if ((await commandNames(ctx)).includes(stopCommand)) {
                try {
                  await withTimeout(ctx.session.command({ sessionID, name: stopCommand, text: "" }), 5000)
                } catch {
                  // draining mode already froze our own loop; a foreign loop keeps running
                }
              }

              const { path, snap } = await writeHandoff(ctx, frozen, "drain", counts())
              await saveHandoff(ctx, { pending: true, reason: "drain", bannerSent: false })

              // Opt-in only: a default /drain never commits or pushes. The
              // portability block is for repos that have wip/state refs and a
              // remote; other projects keep the plain snapshot.
              let portable: string[] = []
              try {
                portable = portableDrain(
                  ctx.location?.directory ?? process.cwd(),
                  snap.dirty.length > 0,
                  opts.portability ?? {},
                )
              } catch (e) {
                portable = [`portability failed: ${e instanceof Error ? e.message : String(e)}`]
              }

              if (/--note/.test(String(prompt ?? ""))) {
                await ctx.session.synthetic({ sessionID, text: DRAIN_NOTE, description: "drain note", delivery: "queue" })
              }
              return {
                text: `drained: ${snap.dirty.length} dirty file(s), branch ${snap.branch}, handoff ${path}${
                  portable.length ? `; ${portable.join("; ")}` : ""
                }`,
              }
            },
          })

          editor.add({
            name: "resume",
            description: "Load the pending drain handoff into this session.",
            execute: async ({ sessionID }: any) => {
              const handoff = readIfExists(stateFile(ctx, HANDOFF_FILE))
              if (!handoff) return { text: "no handoff.md: nothing to resume" }
              const answers = await takeAnswers()
              await ctx.session.synthetic({
                sessionID,
                text: `Resume work from this handoff. Do not restate it.\n\n${handoff}\n${deferred("Deferred questions", stateFile(ctx, QUESTIONS_FILE))}\n\n${deferred("Manual tasks", stateFile(ctx, MANUAL_FILE))}${
                  answers.length ? `\n\nUser answered while you were away:\n${formatAnswers(answers)}` : ""
                }`,
                description: "resume handoff",
                delivery: "queue",
              })
              const state = await loadState(ctx, sessionID)
              await saveState(ctx, sessionID, { ...state, mode: "back" })
              await saveHandoff(ctx, { pending: false, reason: null, bannerSent: false })
              return { text: "handoff loaded" }
            },
          })
        }),
        8000,
      )
      trace("commands:ok")
    } catch (e) {
      trace("commands:error " + String(e))
    }

    // Deterministic continuation: session.idle is unreliable in v2, execution.succeeded is not.
    const abort = new AbortController()
    // last assistant text per session: the AWAY: idle sentinel is a reply, not an event
    const lastText = new Map<string, string>()

    // The away row names the location that ran /away. ctx.storage is one global
    // kv and the event bus is not location-scoped, so a plugin instance booted
    // in another project sees the same event and the same away row: without
    // this check two locations inject two CONTINUEs for one turn. A row with no
    // owner (written before the field) is allowed through.
    const owns = (state: AwayState) => {
      const own = ctx.location ?? {}
      if (state.owner?.projectID && own.project?.id && state.owner.projectID !== own.project.id) return false
      if (state.owner?.directory && own.directory && state.owner.directory !== own.directory) return false
      return true
    }

    const continueSession = async (id: string, retried = false, ev?: string) => {
      const state = await loadState(ctx, id)
      // scoped by the key: only the session that ran /away has an away row
      if (state.mode !== "away") {
        lastText.delete(id)
        return
      }
      if (!owns(state)) return
      // a parallel session answered while this one worked: deliver on this
      // natural continuation, once. An answer is new work, so it outranks the
      // idle sentinel — an idle turn that follows still delivers it.
      const answers = await takeAnswers()
      if (answers.length) {
        trace(`answers ${id} n=${answers.length}`)
        await saveState(ctx, id, { ...state, turns: state.turns + 1, lastPromptAt: Date.now() })
        await ctx.session.synthetic({
          sessionID: id,
          text: `${CONTINUE}\n\nUser answered while you were away:\n${formatAnswers(answers)}`,
          description: "away continuation",
          delivery: "queue",
        })
        return
      }
      const tail = lastText.get(id) ?? ""
      trace(`cont ${id} ev=${ev ?? "?"} retried=${retried} tail=${JSON.stringify(tail.slice(0, 40))}`)
      // session.text.ended lands a few ms AFTER session.execution.succeeded
      // (measured: 0.11s and 0.26s), so reading the tail immediately injects on
      // a guess and one idle turn in two burned its budget that way. Wait once
      // for the text to arrive, then decide. A turn that emits no text at all
      // falls through on the retry and continues, as it always did.
      if (!tail && !retried) {
        setTimeout(() => void continueSession(id, true).catch(() => {}), 300)
        return
      }
      lastText.delete(id)
      // the model said "nothing unblocked": pausing costs nothing, and the
      // next background result wakes it again. Without this, one 7-minute
      // wait on running gates burned 30 of 40 turns and killed away mode.
      if (/AWAY:\s*idle/.test(tail)) {
        trace(`idle ${id}`)
        return
      }
      if (Date.now() - state.lastPromptAt < cooldownMs) return

      if (state.turns >= maxTurns) {
        await saveState(ctx, id, { ...state, mode: "back" })
        await ctx.session.synthetic({
          sessionID: id,
          text: `Away budget exhausted (${maxTurns} turns). Run /back.`,
        })
        return
      }

      await saveState(ctx, id, { ...state, turns: state.turns + 1, lastPromptAt: Date.now() })
      await ctx.session.synthetic({ sessionID: id, text: CONTINUE, description: "away continuation", delivery: "queue" })
    }
    const loop = async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.execution.succeeded", "session.created", "session.text.ended"],
        signal: abort.signal,
      })) {
        const id = event?.data?.sessionID
        if (!id) continue
        if (event.type === "session.text.ended") {
          lastText.set(id, String(event?.data?.text ?? ""))
          continue
        }
        // one handling per event per project: a reload leaves the previous
        // instance's loop running, and two injections for one event are what
        // repeated a prompt four times
        try {
          const seen = await ctx.storage.get(lastEventKey(ctx))
          if (seen === event?.id) continue
          await ctx.storage.set(lastEventKey(ctx), event?.id)
        } catch {}
        try {
          if (event.type === "session.created") {
            const d = event?.data ?? {}
            const handoff = await loadHandoff(ctx)
            if (!handoff.pending || handoff.bannerSent) continue
            // a child session is never the one waiting on a handoff
            if (d.parentID) continue
            // the event bus is not location-scoped: every loaded plugin instance
            // hears every session.created. Without this check one new session
            // collected a banner from each stale instance, each naming its own
            // project's handoff, and the agent went chasing all of them
            const ownProject = ctx.location?.project?.id
            const ownDir = ctx.location?.directory
            const sessionDir = d.location?.directory ?? event?.location?.directory
            if (d.projectID && ownProject && d.projectID !== ownProject) continue
            if (sessionDir && ownDir && sessionDir !== ownDir) continue
            if (!d.projectID && !sessionDir && ownProject) continue
            // no banner without a real handoff on disk
            const file = stateFile(ctx, HANDOFF_FILE)
            const text = readIfExists(file)
            if (!text || !text.trim()) continue
            // the next step inline: the agent acts on the pending handoff
            // without being sent to read the file
            const next = nextStepOf(text)
            await ctx.session.synthetic({
              sessionID: id,
              text: next
                ? `Pending ${handoff.reason ?? "drain"} handoff. Next: ${next}. Run /resume to load it.`
                : `Pending ${handoff.reason ?? "drain"} handoff. Run /resume to load it.`,
            })
            // once per drain: every later new session stays silent, /resume is explicit
            await saveHandoff(ctx, { ...handoff, bannerSent: true })
            continue
          }

          // continuation: the sentinel, the owner gate and the budget all live
          // in continueSession so the deferred re-check runs the same logic
          await continueSession(id, false, event?.id)
        } catch {
          // a failed continuation must never kill the subscription
        }
      }
    }
    void loop().catch((e) => trace("loop:error " + String(e)))

    // a reload must kill this instance's loop: the signal ends the subscription
    return () => abort.abort()
  },
})