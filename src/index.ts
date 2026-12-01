import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  HANDOFF_FILE,
  MANUAL_FILE,
  QUESTIONS_FILE,
  lastEventKey,
  loadState,
  listCount,
  readIfExists,
  saveState,
  stateFile,
  writeAtomic,
  type Scope,
} from "./state.ts"
import { writeHandoff } from "./drain.ts"
import { registerTools } from "./tools.ts"

const AWAY_RULES = `AWAY MODE active. Work continuously; never wait for the user.
- Unblocked task? Do it. No permission requests, no plan confirmations, no "shall I".
- Blocker, ambiguity, product decision, manual QA, missing secret? Call away_defer_question (complexity "simple" or "manual_task") and take the next unblocked task.
- Do not spawn subagents or new sessions: unattended sessions that create sessions are the bug this mode exists to avoid.
- Keep commits per concern, leave the tree green.
- End a turn only when no unblocked task remains; then reply exactly: AWAY: idle`

const CONTINUE = `Continue away mode: take the next unblocked task. If none remains, reply exactly: AWAY: idle`

const BACK_RULES = `BACK: interactive mode restored.
- At most 8 lines: what finished, what is blocked.
- Then at most 3 simple questions inline, each answerable in a few words.
- Anything larger: list its file path from manual-tasks.md instead of explaining it.`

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
  scope?: Scope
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

// A dead session id must not block /away forever: get() throwing = takeover.
async function sessionAlive(ctx: any, id: string): Promise<boolean> {
  try {
    return Boolean(await ctx.session.get({ sessionID: id }))
  } catch {
    return false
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
    let scope: Scope = opts.scope === "project" ? "project" : "global"

    const getScope = async (): Promise<Scope> => (await loadState(ctx)).scope ?? scope

    const counts = () => ({
      questions: listCount(stateFile(ctx, scope, QUESTIONS_FILE)),
      manualTasks: listCount(stateFile(ctx, scope, MANUAL_FILE)),
    })

    try {
      await registerTools(ctx, getScope)
      trace("tools:ok")
    } catch (e) {
      const log = stateFile(ctx, scope, "plugin-error.log")
      writeAtomic(log, String(e instanceof Error ? e.stack : e))
      trace("tools:error " + String(e))
    }

    try {
      trace("commands:before")
      await withTimeout(
        ctx.command.transform((editor: any) => {
          trace("commands:cb")
      editor.add({
        name: "away",
        description: "Unattended mode: keep working, defer human-only items instead of asking.",
        execute: async ({ sessionID, prompt }: any) => {
          const text = String(prompt ?? "")
          scope = /(^|\s)(project|--local)(\s|$)/.test(text) ? "project" : opts.scope ?? "global"
          const state = await loadState(ctx)
          // one away session per project: two away sessions sharing one state row
          // fought over it and each dispatched its own unattended rounds
          if (
            state.mode === "away" &&
            state.sessionID &&
            state.sessionID !== sessionID &&
            (await sessionAlive(ctx, state.sessionID))
          ) {
            return { text: `already away in session ${state.sessionID}; run /back or /drain there first` }
          }
          await saveState(ctx, {
            ...state,
            mode: "away",
            scope,
            since: Date.now(),
            sessionID,
            turns: 0,
            lastPromptAt: Date.now(),
            pendingHandoff: false,
            bannerSent: false,
            handoffReason: null,
          })
          await ctx.session.prompt({ sessionID, text: AWAY_RULES, delivery: "queue" })
          return { text: `away mode on (scope: ${scope})` }
        },
      })

      editor.add({
        name: "back",
        description: "Return to interactive mode with a short debrief and ranked questions.",
        execute: async ({ sessionID }: any) => {
          const state = await loadState(ctx)
          scope = state.scope
          await saveState(ctx, { ...state, mode: "back", sessionID: null, pendingHandoff: false, bannerSent: false })
          const c = counts()
          const brief = `${BACK_RULES}\n\nDeferred: ${c.questions} question(s) in ${stateFile(ctx, scope, QUESTIONS_FILE)}; ${c.manualTasks} manual task(s) in ${stateFile(ctx, scope, MANUAL_FILE)}.`
          await ctx.session.prompt({ sessionID, text: brief, delivery: "queue" })
          return { text: "back to interactive mode" }
        },
      })

      editor.add({
        name: "drain",
        description: "Freeze work and snapshot state to handoff.md with no model turn (add --note for one next-step turn).",
        execute: async ({ sessionID, prompt }: any) => {
          const state = await loadState(ctx)
          scope = state.scope
          // freeze first: nothing new may start even if the snapshot fails
          await saveState(ctx, { ...state, mode: "draining", handoffReason: "drain", pendingHandoff: true, bannerSent: false })

          // stop another plugin's loop only when it is actually registered:
          // an unknown name makes the server start a turn, which hangs drain
          if ((await commandNames(ctx)).includes(stopCommand)) {
            try {
              await withTimeout(ctx.session.command({ sessionID, name: stopCommand, text: "" }), 5000)
            } catch {
              // draining mode already froze our own loop; a foreign loop keeps running
            }
          }

          const { path, snap } = await writeHandoff(ctx, { ...state, mode: "draining", handoffReason: "drain" }, counts())

          if (/--note/.test(String(prompt ?? ""))) {
            await ctx.session.prompt({ sessionID, text: DRAIN_NOTE, delivery: "queue" })
          }
          return {
            text: `drained: ${snap.dirty.length} dirty file(s), branch ${snap.branch}, handoff ${path}`,
          }
        },
      })

      editor.add({
        name: "resume",
        description: "Load the pending drain handoff into this session.",
        execute: async ({ sessionID }: any) => {
          const state = await loadState(ctx)
          scope = state.scope
          const handoff = readIfExists(stateFile(ctx, scope, HANDOFF_FILE))
          if (!handoff) return { text: "no handoff.md: nothing to resume" }
          const c = counts()
          await ctx.session.prompt({
            sessionID,
            text: `Resume work from this handoff. Do not restate it.\n\n${handoff}\nDeferred: ${c.questions} question(s), ${c.manualTasks} manual task(s).`,
            delivery: "queue",
          })
          await saveState(ctx, { ...state, mode: "back", pendingHandoff: false, sessionID: null, bannerSent: false })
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
    const loop = async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.execution.succeeded", "session.created"],
        signal: abort.signal,
      })) {
        const id = event?.data?.sessionID
        if (!id) continue
        // one handling per event per project: a reload leaves the previous
        // instance's loop running against the same kv row, and two injections
        // for one event are what repeated a prompt four times
        try {
          const seen = await ctx.storage.get(lastEventKey(ctx))
          if (seen === event?.id) continue
          await ctx.storage.set(lastEventKey(ctx), event?.id)
        } catch {}
        try {
          if (event.type === "session.created") {
            const state = await loadState(ctx)
            if (!state.pendingHandoff || state.bannerSent) continue
            let primary = true
            try {
              const row = await ctx.session.get({ sessionID: id })
              primary = !row?.parentID && !row?.data?.parentID
            } catch {
              primary = true
            }
            if (!primary) continue
            // no banner without a real handoff on disk: a stale flag from another
            // project must not send every new session chasing an empty file
            const file = stateFile(ctx, state.scope, HANDOFF_FILE)
            const handoff = readIfExists(file)
            if (!handoff || !handoff.trim()) continue
            await ctx.session.synthetic({
              sessionID: id,
              text: `Pending ${state.handoffReason ?? "drain"} handoff at ${file}. Run /resume to load it.`,
            })
            // once per drain: every later new session stays silent, /resume is explicit
            await saveState(ctx, { ...state, bannerSent: true })
            continue
          }

          const state = await loadState(ctx)
          if (state.mode !== "away" || !state.sessionID || state.pendingHandoff) continue
          if (state.sessionID !== id) continue
          if (Date.now() - state.lastPromptAt < cooldownMs) continue

          if (state.turns >= maxTurns) {
            await saveState(ctx, { ...state, mode: "back", sessionID: null, bannerSent: false })
            await ctx.session.synthetic({
              sessionID: id,
              text: `Away budget exhausted (${maxTurns} turns). Run /back.`,
            })
            continue
          }

          await saveState(ctx, { ...state, turns: state.turns + 1, lastPromptAt: Date.now() })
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
