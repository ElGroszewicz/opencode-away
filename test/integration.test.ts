import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import plugin from "../src/index.ts"
import { loadState, stateKey } from "../src/state.ts"

// Drives the real setup() with a fake ctx: proves the command/tool wiring, the
// per-project state scoping and the banner gate without a server.
function fakeCtx(projectID: string, store: Map<string, unknown>, dir: string, options: Record<string, unknown> = {}) {
  const prompts: Array<{ sessionID: string; text: string }> = []
  const synthetics: Array<{ sessionID: string; text: string }> = []
  const commands = new Map<string, any>()
  const tools = new Map<string, any>()
  const queue: Array<Record<string, unknown>> = []
  const waiters: Array<(e: Record<string, unknown>) => void> = []

  const ctx = {
    location: { directory: dir, project: { id: projectID, directory: dir, canonical: dir } },
    app: { version: "2.4.3" },
    options,
    storage: {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: unknown) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k),
    },
    session: {
      prompt: async (a: any) => void prompts.push(a),
      synthetic: async (a: any) => void synthetics.push(a),
      command: async (a: any) => ({ called: a }),
      get: async ({ sessionID }: any) => {
        // ses_dead* stands for a session the server no longer knows
        if (String(sessionID).startsWith("ses_dead")) throw new Error("not found")
        return {}
      },
      list: async () => ({ data: [] }),
    },
    command: {
      list: async () => ({ data: [{ name: "loop-stop" }] }),
      transform: (fn: any) => fn({ add: (c: any) => commands.set(c.name, c) }),
    },
    tool: { transform: (fn: any) => fn({ add: (t: any) => tools.set(t.name, t) }) },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (queue.length) {
              yield queue.shift() as Record<string, unknown>
              continue
            }
            yield await new Promise<Record<string, unknown>>((r) => waiters.push(r))
          }
        },
      }),
    },
    vcs: {
      get: async () => ({ data: { branch: { name: "main" } } }),
      status: async () => ({ data: [{ file: "a.txt", status: "modified", additions: 1, deletions: 0 }] }),
      branch: { list: async () => ({ data: ["main", "other"] }) },
    },
    worktree: { list: async () => ({ data: [{ directory: path.join(dir, "wt") }] }) },
  }
  return {
    ctx,
    prompts,
    synthetics,
    commands,
    tools,
    push: (e: Record<string, unknown>) => {
      queue.push(e)
      const w = waiters.shift()
      if (w) w(queue.shift() as Record<string, unknown>)
    },
  }
}

test("integration: /away -> /drain round-trip is scoped to its own project", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projA", store, tmp)
  const b = fakeCtx("projB", store, tmp)

  await (plugin as any).setup(a.ctx)
  assert.ok(a.commands.has("away") && a.commands.has("drain") && a.commands.has("resume"))
  assert.ok(a.tools.has("away_defer_question") && a.tools.has("away_next_step"))

  await a.commands.get("away").execute({ sessionID: "ses_a", prompt: "" })
  assert.equal((await loadState(a.ctx)).mode, "away")

  const drained = await a.commands.get("drain").execute({ sessionID: "ses_a", prompt: "" })
  assert.match(drained.text, /drained: 1 dirty file\(s\), branch main/)
  const handoff = path.join(tmp, ".opencode", "away-state") // project scope? no: global dir
  const file = fs.readFileSync(
    path.join(os.homedir(), ".config", "opencode", "away-state", "projA", "handoff.md"),
    "utf8",
  )
  assert.match(file, /reason: drain/)
  assert.match(file, /- a\.txt \(modified \+1\/-0\)/)
  assert.ok(handoff.length > 0)

  // project B never sees A's draining state
  assert.equal((await loadState(b.ctx)).mode, "idle")
  assert.equal((await loadState(b.ctx)).pendingHandoff, false)
  assert.notEqual(stateKey(a.ctx), stateKey(b.ctx))
})

test("integration: no banner when the handoff file is missing or empty", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projBanner", store, tmp)
  await (plugin as any).setup(a.ctx)

  // pending flag set by hand, no handoff.md on disk -> silence
  store.set(stateKey(a.ctx), { mode: "draining", scope: "global", pendingHandoff: true, handoffReason: "drain" })
  a.push({ id: "evt1", type: "session.created", data: { sessionID: "ses_new" } })
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 0)

  // with a real handoff on disk -> exactly one banner
  const dir = path.join(os.homedir(), ".config", "opencode", "away-state", "projBanner")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "handoff.md"), "---\nreason: drain\n---\n")
  a.push({ id: "evt2", type: "session.created", data: { sessionID: "ses_new2" } })
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 1)
  assert.match(a.synthetics[0].text, /Pending drain handoff/)

  // a third new session must not repeat the banner: once per drain
  a.push({ id: "evt3", type: "session.created", data: { sessionID: "ses_new3" } })
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("integration: one continuation per event, not one per loop instance", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projDedupe", store, tmp, { cooldownMs: 0 })
  await (plugin as any).setup(a.ctx)
  await a.commands.get("away").execute({ sessionID: "ses_a", prompt: "" })
  const before = a.prompts.length

  // the same event delivered twice (a reload leaves the old loop subscribed)
  a.push({ id: "evt1", type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  a.push({ id: "evt1", type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(a.prompts.length, before + 1)

  // a genuinely new event continues
  a.push({ id: "evt2", type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(a.prompts.length, before + 2)
})

test("integration: /away refuses while another live session is away", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projOne", store, tmp, { cooldownMs: 0 })
  await (plugin as any).setup(a.ctx)

  await a.commands.get("away").execute({ sessionID: "ses_a", prompt: "" })
  const refused = await a.commands.get("away").execute({ sessionID: "ses_b", prompt: "" })
  assert.match(refused.text, /already away in session ses_a/)
  assert.equal((await loadState(a.ctx)).sessionID, "ses_a")

  // a dead previous session hands over instead of blocking forever
  store.set(stateKey(a.ctx), { ...(store.get(stateKey(a.ctx)) as object), sessionID: "ses_dead" })
  const taken = await a.commands.get("away").execute({ sessionID: "ses_b", prompt: "" })
  assert.match(taken.text, /away mode on/)
})