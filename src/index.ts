import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  HANDOFF_FILE,
  MANUAL_FILE,
  QUESTIONS_FILE,
  lastEventKey,
  listCount,
  loadHandoff,
  loadState,
  readIfExists,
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
- End a turn only when no unblocked task remains; then reply exactly: AWAY: idle
- Never call the question tool: it blocks the session. Call away_defer_question instead.
- Everything else follows the project contract: this mode changes only when you stop for the user.`

const CONTINUE = `Continue away mode: take the next unblocked task. If none remains, reply exactly: AWAY: idle`

const BACK_RULES = `BACK: interactive mode restored.
- At most 8 lines: what finished, what is blocked.
- Then at most 3 simple questions inline, each answerable in a few words.
- The deferred items are inlined below: summarize them, and open the state files only when the user asks for more detail than the bullets carry.`

const DRAIN_NOTE = `DRAIN: one turn only. Call away_next_step with the exact next action, then stop. No summary, no file edits.`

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
              })
              await ctx.session.prompt({ sessionID, text: AWAY_RULES, delivery: "queue" })
              return { text: "away mode on (this session)" }
            },
          })

          editor.add({
            name: "back",
            description: "Return this session to interactive mode with a short debrief and ranked questions.",
            execute: async ({ sessionID }: any) => {
              const state = await loadState(ctx, sessionID)
              await saveState(ctx, sessionID, { ...state, mode: "back" })
              const brief = `${BACK_RULES}\n\n${deferred("Deferred questions", stateFile(ctx, QUESTIONS_FILE))}\n\n${deferred("Manual tasks", stateFile(ctx, MANUAL_FILE))}`
              await ctx.session.prompt({ sessionID, text: brief, delivery: "queue" })
              return { text: "back to interactive mode" }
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
                await ctx.session.prompt({ sessionID, text: DRAIN_NOTE, delivery: "queue" })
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
              await ctx.session.prompt({
                sessionID,
                text: `Resume work from this handoff. Do not restate it.\n\n${handoff}\n${deferred("Deferred questions", stateFile(ctx, QUESTIONS_FILE))}\n\n${deferred("Manual tasks", stateFile(ctx, MANUAL_FILE))}`,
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

          // continuation is scoped by the key: only the session that ran /away
          // has an away row, so no other session can be continued by this event
          const state = await loadState(ctx, id)
          if (state.mode !== "away") continue
          // the model said "nothing unblocked": pausing costs nothing, and the
          // next background result wakes it again. Without this, one 7-minute
          // wait on running gates burned 30 of 40 turns and killed away mode.
          const tail = lastText.get(id) ?? ""
          lastText.delete(id)
          if (tail.includes("AWAY: idle")) continue
          if (Date.now() - state.lastPromptAt < cooldownMs) continue

          if (state.turns >= maxTurns) {
            await saveState(ctx, id, { ...state, mode: "back" })
            await ctx.session.synthetic({
              sessionID: id,
              text: `Away budget exhausted (${maxTurns} turns). Run /back.`,
            })
            continue
          }

          await saveState(ctx, id, { ...state, turns: state.turns + 1, lastPromptAt: Date.now() })
          await ctx.session.prompt({ sessionID: id, text: CONTINUE, delivery: "queue" })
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