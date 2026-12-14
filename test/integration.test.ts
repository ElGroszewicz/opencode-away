import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import plugin from "../src/index.ts"
import { answersKey, handoffKey, loadHandoff, loadState, stateKey } from "../src/state.ts"

// Drives the real setup() with a fake ctx: proves the command/tool wiring, the
// per-session state scoping, the location-scoped banner and the event dedupe
// without a server.
function fakeCtx(projectID: string, store: Map<string, unknown>, dir: string, options: Record<string, unknown> = {}) {
  const prompts: Array<{ sessionID: string; text: string }> = []
  const synthetics: Array<{ sessionID: string; text: string }> = []
  const commands = new Map<string, any>()
  const tools = new Map<string, any>()
  const queue: Array<Record<string, unknown>> = []
  const waiters: Array<(e: Record<string, unknown>) => void> = []
  const hooks = new Map<string, any>()
  const parents = new Map<string, string>()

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
      list: async () => ({ data: [] }),
      get: async (a: any) => ({ id: a?.sessionID, parentID: parents.get(a?.sessionID) }),
    },
    command: {
      list: async () => ({ data: [{ name: "loop-stop" }] }),
      transform: (fn: any) => fn({ add: (c: any) => commands.set(c.name, c) }),
    },
    tool: {
      transform: (fn: any) => fn({ add: (t: any) => tools.set(t.name, t) }),
      hook: async (name: string, cb: any) => {
        hooks.set(name, cb)
        return { dispose: async () => {} }
      },
    },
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
    hooks,
    parents,
    push: (e: Record<string, unknown>) => {
      queue.push(e)
      const w = waiters.shift()
      if (w) w(queue.shift() as Record<string, unknown>)
    },
  }
}

const created = (id: string, projectID: string, dir: string, extra: Record<string, unknown> = {}) => ({
  id: `evt-${id}`,
  type: "session.created",
  data: { sessionID: id, projectID, location: { directory: dir }, ...extra },
})

test("integration: commands touch only the session they ran in", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projA", store, tmp)

  await (plugin as any).setup(a.ctx)
  assert.ok(a.commands.has("away") && a.commands.has("drain") && a.commands.has("resume"))
  assert.ok(a.commands.has("sideback"))
  assert.ok(a.tools.has("away_defer_question") && a.tools.has("away_next_step"))
  assert.ok(a.tools.has("away_answer"))
  assert.ok(
    a.tools.has("away_plan_save") &&
      a.tools.has("away_plan_load") &&
      a.tools.has("away_plan_list") &&
      a.tools.has("away_plan_append") &&
      a.tools.has("away_plan_status"),
  )

  // two sessions of the same project may both be away: no shared row to fight over
  await a.commands.get("away").execute({ sessionID: "ses_a", prompt: "" })
  await a.commands.get("away").execute({ sessionID: "ses_b", prompt: "" })
  assert.equal((await loadState(a.ctx, "ses_a")).mode, "away")
  assert.equal((await loadState(a.ctx, "ses_b")).mode, "away")

  // draining one session leaves the other away
  const drained = await a.commands.get("drain").execute({ sessionID: "ses_b", prompt: "" })
  assert.match(drained.text, /drained: 1 dirty file\(s\), branch main/)
  assert.equal((await loadState(a.ctx, "ses_b")).mode, "draining")
  assert.equal((await loadState(a.ctx, "ses_a")).mode, "away")

  // the handoff file lives in one fixed home, never inside the workspace
  const file = path.join(os.homedir(), ".config", "opencode", "away-state", "projA", "handoff.md")
  const text = fs.readFileSync(file, "utf8")
  assert.match(text, /reason: drain/)
  assert.match(text, /- a\.txt \(modified \+1\/-0\)/)
  assert.ok(!file.startsWith(tmp))
  assert.deepEqual(await loadHandoff(a.ctx), { pending: true, reason: "drain", bannerSent: false })
  fs.rmSync(path.dirname(file), { recursive: true, force: true })
})

test("integration: no banner when the handoff file is missing or empty", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projBanner", store, tmp)
  await (plugin as any).setup(a.ctx)

  // pending flag set by hand, no handoff.md on disk -> silence
  store.set(handoffKey(a.ctx), { pending: true, reason: "drain", bannerSent: false })
  a.push(created("ses_new", "projBanner", tmp))
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 0)

  // with a real handoff on disk -> exactly one banner
  const dir = path.join(os.homedir(), ".config", "opencode", "away-state", "projBanner")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "handoff.md"), "---\nreason: drain\n---\n")
  a.push(created("ses_new2", "projBanner", tmp))
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 1)
  assert.match(a.synthetics[0].text, /Pending drain handoff/)

  // a third new session must not repeat the banner: once per drain
  a.push(created("ses_new3", "projBanner", tmp))
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("integration: a banner never crosses into another project's session", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projOwn", store, tmp)
  await (plugin as any).setup(a.ctx)

  const dir = path.join(os.homedir(), ".config", "opencode", "away-state", "projOwn")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "handoff.md"), "---\nreason: drain\n---\n")
  store.set(handoffKey(a.ctx), { pending: true, reason: "drain", bannerSent: false })

  // a session created in another project (or directory): this instance stays silent
  a.push(created("ses_other", "projOther", path.join(tmp, "elsewhere")))
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 0)

  // a child session is never the one waiting on a handoff
  a.push(created("ses_child", "projOwn", tmp, { parentID: "ses_parent" }))
  await new Promise((r) => setImmediate(r))
  assert.equal(a.synthetics.length, 0)

  // a primary session of this project gets the banner
  a.push(created("ses_mine", "projOwn", tmp))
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
  const before = a.synthetics.length

  // the same event delivered twice (a reload leaves the old loop subscribed)
  a.push({ id: "evt1", type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  a.push({ id: "evt1", type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, before + 1)

  // a genuinely new event continues
  a.push({ id: "evt2", type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, before + 2)
})

test("integration: a continuation never reaches a session that is not away", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projScope", store, tmp, { cooldownMs: 0 })
  await (plugin as any).setup(a.ctx)

  // ses_a is away, ses_b never ran /away: its event must not continue anything
  await a.commands.get("away").execute({ sessionID: "ses_a", prompt: "" })
  const before = a.synthetics.length
  a.push({ id: "evtB", type: "session.execution.succeeded", data: { sessionID: "ses_b" } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(a.synthetics.length, before)
  assert.equal((await loadState(a.ctx, "ses_b")).mode, "idle")

  // /back in ses_a stops its own loop and nothing else
  await a.commands.get("back").execute({ sessionID: "ses_a" })
  assert.equal((await loadState(a.ctx, "ses_a")).mode, "back")
  const afterBack = a.synthetics.length
  a.push({ id: "evtA", type: "session.execution.succeeded", data: { sessionID: "ses_a" } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(a.synthetics.length, afterBack)
})

test("integration: an idle reply pauses the loop without spending a turn", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projIdle", store, tmp, { cooldownMs: 0, maxTurns: 2 })
  await (plugin as any).setup(a.ctx)
  await a.commands.get("away").execute({ sessionID: "ses_idle", prompt: "" })
  const before = a.synthetics.length

  // the turn ended with the sentinel: no continuation, no budget spent
  a.push({ id: "evt_t1", type: "session.text.ended", data: { sessionID: "ses_idle", text: "Nothing unblocked. AWAY: idle" } })
  a.push({ id: "evt_e1", type: "session.execution.succeeded", data: { sessionID: "ses_idle" } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(a.synthetics.length, before)
  assert.equal((await loadState(a.ctx, "ses_idle")).mode, "away")
  assert.equal((await loadState(a.ctx, "ses_idle")).turns, 0)

  // the sentinel is consumed once: the next event continues normally
  a.push({ id: "evt_e2", type: "session.execution.succeeded", data: { sessionID: "ses_idle" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, before + 1)
  assert.equal((await loadState(a.ctx, "ses_idle")).turns, 1)
})

test("integration: question is blocked while away and free otherwise", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projQuestion", store, tmp)
  await (plugin as any).setup(a.ctx)
  const hook = a.hooks.get("execute.before")
  assert.ok(hook, "tool execute.before hook must be registered")

  await a.commands.get("away").execute({ sessionID: "ses_q", prompt: "" })
  await assert.rejects(() => hook({ tool: "question", sessionID: "ses_q" }), /away_defer_question/)
  // other tools and other sessions are untouched
  await hook({ tool: "bash", sessionID: "ses_q" })
  await hook({ tool: "question", sessionID: "ses_other" })

  // a child and a grandchild inherit the block; an unrelated session in the same project does not
  a.parents.set("ses_child", "ses_q")
  a.parents.set("ses_grand", "ses_child")
  await assert.rejects(() => hook({ tool: "question", sessionID: "ses_child" }), /away_defer_question/)
  await assert.rejects(() => hook({ tool: "question", sessionID: "ses_grand" }), /away_defer_question/)
  await hook({ tool: "question", sessionID: "ses_unrelated" })

  await a.commands.get("back").execute({ sessionID: "ses_q" })
  await hook({ tool: "question", sessionID: "ses_q" })
  await hook({ tool: "question", sessionID: "ses_child" })
})

test("integration: a second location never continues another location's away session", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  // one global kv, two booted locations: both hear every event, exactly like
  // the real bus, which is not location-scoped
  const a = fakeCtx("projOwnerA", store, tmp, { cooldownMs: 0 })
  const b = fakeCtx("projOwnerB", store, tmp, { cooldownMs: 0 })
  await (plugin as any).setup(a.ctx)
  await (plugin as any).setup(b.ctx)
  await a.commands.get("away").execute({ sessionID: "ses_owner", prompt: "" })
  // /away itself queues the rules message in the owning location
  const base = a.synthetics.length
  const bus = (e: Record<string, unknown>) => {
    a.push(e)
    b.push(e)
  }

  // one event, one continuation: the owner answers it, the other location refuses
  bus({ id: "evt_o1", type: "session.execution.succeeded", data: { sessionID: "ses_owner" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, base + 1)
  assert.equal(b.synthetics.length, 0)

  // a second event behaves the same: still exactly one injection
  bus({ id: "evt_o2", type: "session.execution.succeeded", data: { sessionID: "ses_owner" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, base + 2)
  assert.equal(b.synthetics.length, 0)
})

test("integration: a late AWAY: idle still pauses the loop", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projLate", store, tmp, { cooldownMs: 0 })
  await (plugin as any).setup(a.ctx)
  await a.commands.get("away").execute({ sessionID: "ses_late", prompt: "" })
  // /away itself queues the rules message: baseline past it
  const before = a.synthetics.length

  // the text event lands after the execution event: the continuation is
  // deferred, and the sentinel that arrives in the meantime stops it
  a.push({ id: "evt_l1", type: "session.execution.succeeded", data: { sessionID: "ses_late" } })
  a.push({ id: "evt_l2", type: "session.text.ended", data: { sessionID: "ses_late", text: "Nothing unblocked. AWAY: idle" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, before)
  assert.equal((await loadState(a.ctx, "ses_late")).mode, "away")
  assert.equal((await loadState(a.ctx, "ses_late")).turns, 0)

  // a turn with real text continues, and the spacing-less sentinel also pauses
  a.push({ id: "evt_l3", type: "session.text.ended", data: { sessionID: "ses_late", text: "Dispatched the fence audit." } })
  a.push({ id: "evt_l4", type: "session.execution.succeeded", data: { sessionID: "ses_late" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, before + 1)
  assert.equal((await loadState(a.ctx, "ses_late")).turns, 1)

  a.push({ id: "evt_l5", type: "session.text.ended", data: { sessionID: "ses_late", text: "AWAY:idle" } })
  a.push({ id: "evt_l6", type: "session.execution.succeeded", data: { sessionID: "ses_late" } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(a.synthetics.length, before + 1)
  assert.equal((await loadState(a.ctx, "ses_late")).turns, 1)
})

test("integration: /sideback collects answers and never moves the away session", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projSide", store, tmp, { cooldownMs: 0 })

  await (plugin as any).setup(a.ctx)
  await a.commands.get("away").execute({ sessionID: "ses_main", prompt: "" })
  const beforeAway = a.synthetics.length

  // the parallel session runs /sideback: the main session stays away
  await a.commands.get("sideback").execute({ sessionID: "ses_side", prompt: "" })
  assert.equal((await loadState(a.ctx, "ses_main")).mode, "away")
  assert.equal((await loadState(a.ctx, "ses_side")).mode, "idle")

  // the brief went to the parallel session, and the away session heard nothing
  const brief = a.synthetics.at(-1)
  assert.equal(brief?.sessionID, "ses_side")
  assert.match(brief?.text ?? "", /SIDE re-engagement/)
  assert.match(brief?.text ?? "", /Deferred questions/)
  assert.equal(a.synthetics.length, beforeAway + 1)

  // the side session asks, then queues the answer
  await a.tools.get("away_answer").execute({ question: "close the batch now?", answer: "dispatch R130 first" })
  const queued = (await a.ctx.storage.get(answersKey(a.ctx))) as any[]
  assert.equal(queued.length, 1)
  assert.equal(queued[0].answer, "dispatch R130 first")

  // the main session's next continuation delivers it, once
  a.push({ id: "evt-side-1", type: "session.execution.succeeded", data: { sessionID: "ses_main" } })
  await new Promise((r) => setTimeout(r, 350))
  const delivered = a.synthetics.at(-1)
  assert.equal(delivered?.sessionID, "ses_main")
  assert.match(delivered?.text ?? "", /User answered while you were away/)
  assert.match(delivered?.text ?? "", /dispatch R130 first/)
  assert.equal((await loadState(a.ctx, "ses_main")).turns, 1)
  assert.equal(((await a.ctx.storage.get(answersKey(a.ctx))) as any[]).length, 0)

  // the next turn is a plain continuation: nothing repeats
  const after = a.synthetics.length
  a.push({ id: "evt-side-2", type: "session.execution.succeeded", data: { sessionID: "ses_main" } })
  await new Promise((r) => setTimeout(r, 350))
  assert.equal(a.synthetics.length, after + 1)
  assert.doesNotMatch(a.synthetics.at(-1)?.text ?? "", /User answered/)
})

test("integration: a side answer wakes a session that just said AWAY: idle", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projSideIdle", store, tmp, { cooldownMs: 0 })
  await (plugin as any).setup(a.ctx)
  await a.commands.get("away").execute({ sessionID: "ses_main", prompt: "" })

  // the turn ends with the sentinel: paused, no injection
  a.push({ id: "evt-si-t1", type: "session.text.ended", data: { sessionID: "ses_main", text: "Nothing unblocked. AWAY: idle" } })
  a.push({ id: "evt-si-e1", type: "session.execution.succeeded", data: { sessionID: "ses_main" } })
  await new Promise((r) => setTimeout(r, 20))
  const paused = a.synthetics.length

  // an answer arrives while it is paused, then a new turn lands
  await a.tools.get("away_answer").execute({ question: "ratify the contract change?", answer: "ratify" })
  a.push({ id: "evt-si-t2", type: "session.text.ended", data: { sessionID: "ses_main", text: "Nothing unblocked. AWAY: idle" } })
  a.push({ id: "evt-si-e2", type: "session.execution.succeeded", data: { sessionID: "ses_main" } })
  await new Promise((r) => setTimeout(r, 350))
  assert.equal(a.synthetics.length, paused + 1)
  assert.match(a.synthetics.at(-1)?.text ?? "", /ratify/)
  assert.equal((await loadState(a.ctx, "ses_main")).mode, "away")
})

test("integration: /back and /resume inline pending answers", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projSideBack", store, tmp)
  await (plugin as any).setup(a.ctx)
  await a.commands.get("away").execute({ sessionID: "ses_main", prompt: "" })
  await a.tools.get("away_answer").execute({ question: "kill the codex sessions?", answer: "already dead" })

  await a.commands.get("back").execute({ sessionID: "ses_main" })
  const backTexts = a.synthetics.map((s) => s.text).join("\n")
  assert.match(backTexts, /User answered while you were away/)
  assert.match(backTexts, /already dead/)
  assert.equal(((await a.ctx.storage.get(answersKey(a.ctx))) as any[]).length, 0)

  // a fresh answer survives to /resume
  await a.tools.get("away_answer").execute({ question: "register the GER samples?", answer: "register" })
  await a.commands.get("drain").execute({ sessionID: "ses_main", prompt: "" })
  await a.commands.get("resume").execute({ sessionID: "ses_other", prompt: "" })
  const resumeText = a.synthetics.at(-1)?.text ?? ""
  assert.match(resumeText, /register/)
  assert.equal(((await a.ctx.storage.get(answersKey(a.ctx))) as any[]).length, 0)
})

test("integration: /resume loads the handoff into the session it ran in", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-it-"))
  const store = new Map<string, unknown>()
  const a = fakeCtx("projResume", store, tmp)
  await (plugin as any).setup(a.ctx)

  const none = await a.commands.get("resume").execute({ sessionID: "ses_r" })
  assert.match(none.text, /nothing to resume/)

  const dir = path.join(os.homedir(), ".config", "opencode", "away-state", "projResume")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "handoff.md"), "---\nreason: drain\n---\n\n## Next\n- do the thing\n")
  await a.commands.get("away").execute({ sessionID: "ses_r", prompt: "" })
  const ok = await a.commands.get("resume").execute({ sessionID: "ses_r" })
  assert.match(ok.text, /handoff loaded/)
  assert.match(a.synthetics.at(-1)!.text, /do the thing/)
  assert.equal(a.synthetics.at(-1)!.sessionID, "ses_r")
  assert.equal((await loadState(a.ctx, "ses_r")).mode, "back")
  assert.deepEqual(await loadHandoff(a.ctx), { pending: false, reason: null, bannerSent: false })
  fs.rmSync(dir, { recursive: true, force: true })
})