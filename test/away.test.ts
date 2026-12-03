import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  appendBullet,
  defaultHandoff,
  defaultState,
  handoffKey,
  listCount,
  loadHandoff,
  loadState,
  readIfExists,
  saveHandoff,
  saveState,
  stateDir,
  stateKey,
  tailBullets,
  writeAtomic,
} from "../src/state.ts"
import { nextStepOf, renderHandoff, setNextStep } from "../src/drain.ts"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "away-test-"))
const fakeCtx = (store: Map<string, unknown>) => ({
  location: { directory: tmp, project: { id: "abc123" } },
  storage: {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: unknown) => void store.set(k, v),
  },
})

test("state defaults when storage is empty or throws", async () => {
  const ctx = fakeCtx(new Map())
  assert.deepEqual(await loadState(ctx, "ses_x"), defaultState())

  const broken = { storage: { get: async () => { throw new Error("boom") } } }
  assert.equal((await loadState(broken, "ses_x")).mode, "idle")
})

test("state round-trips through storage", async () => {
  const store = new Map<string, unknown>()
  const ctx = fakeCtx(store)
  await saveState(ctx, "ses_x", { ...defaultState(), mode: "away", turns: 3 })
  const loaded = await loadState(ctx, "ses_x")
  assert.equal(loaded.mode, "away")
  assert.equal(loaded.turns, 3)
})

test("state is scoped per session: one session's away never reaches another", async () => {
  const store = new Map<string, unknown>()
  const a = fakeCtx(store)
  await saveState(a, "ses_a", { ...defaultState(), mode: "draining", turns: 2 })
  assert.equal((await loadState(a, "ses_a")).mode, "draining")
  // same project, other session: its own row, idle
  assert.equal((await loadState(a, "ses_b")).mode, "idle")
  assert.equal((await loadState(a, "ses_b")).turns, 0)
  assert.notEqual(stateKey(a, "ses_a"), stateKey(a, "ses_b"))
  assert.match(stateKey(a, "ses_a"), /^away:ses_a:state$/)
})

test("handoff mailbox defaults and round-trips", async () => {
  const ctx = fakeCtx(new Map())
  assert.deepEqual(await loadHandoff(ctx), defaultHandoff())
  await saveHandoff(ctx, { pending: true, reason: "drain", bannerSent: false })
  const loaded = await loadHandoff(ctx)
  assert.equal(loaded.pending, true)
  assert.equal(loaded.reason, "drain")
  assert.match(handoffKey(ctx), /^away:abc123:handoff$/)
})

test("state dir is one fixed home under the project id", () => {
  const ctx = fakeCtx(new Map())
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  assert.equal(stateDir(ctx), path.join(base, "opencode", "away-state", "abc123"))
  // nothing is written inside the workspace
  assert.ok(!stateDir(ctx).startsWith(tmp))
})

test("atomic write leaves no temp file and survives re-read", () => {
  const file = path.join(tmp, "nested", "a.md")
  writeAtomic(file, "hello")
  assert.equal(readIfExists(file), "hello")
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1)
  assert.equal(readIfExists(path.join(tmp, "missing.md")), null)
})

test("bullets append with a header and count", () => {
  const file = path.join(tmp, "questions.md")
  appendBullet(file, "Deferred questions", "first?")
  appendBullet(file, "Deferred questions", "second?")
  assert.equal(listCount(file), 2)
  assert.match(readIfExists(file)!, /^# Deferred questions\n/)
})

test("tailBullets returns the newest bullets, capped, header excluded", () => {
  const file = path.join(tmp, "tail.md")
  writeAtomic(file, "# Deferred questions\n")
  for (let i = 1; i <= 12; i++) appendBullet(file, "Deferred questions", `q${i}?`)
  const tail = tailBullets(file, 10)
  assert.equal(tail.length, 10)
  assert.match(tail[0], /q3\?$/)
  assert.match(tail[9], /q12\?$/)
  assert.ok(tail.every((line) => line.startsWith("- [")))
  assert.deepEqual(tailBullets(path.join(tmp, "missing.md")), [])
})

test("handoff is terse and carries branch + dirty files", () => {
  const state = { ...defaultState(), mode: "draining" as const, turns: 7 }
  const text = renderHandoff(
    state,
    "drain",
    {
      branch: "main",
      dirty: [{ file: "src/a.ts", status: "modified", additions: 2, deletions: 1 }],
      branches: ["main", "round-1"],
      worktrees: ["C:/wt/one"],
      questions: 1,
      manualTasks: 0,
    },
    Date.UTC(2026, 10, 27, 12, 0, 0),
  )
  assert.match(text, /^---\nreason: drain\nat: 2026-11-27T12:00:00.000Z/)
  assert.match(text, /- src\/a\.ts \(modified \+2\/-1\)/)
  assert.match(text, /- other: round-1/)
  assert.match(text, /- C:\/wt\/one/)
  assert.ok(text.length < 600, "handoff must stay small")
})

test("setNextStep replaces only the Next bullet", () => {
  const current = "---\nx: 1\n---\n\n## Next\n- (not captured)\n\n## Dirty\n- clean\n"
  const updated = setNextStep("  run   the\nsuite ", current)
  assert.match(updated, /## Next\n- run the suite\n/)
  assert.match(updated, /## Dirty\n- clean/)
})

test("nextStepOf reads the Next bullet and tolerates its absence", () => {
  assert.equal(nextStepOf("---\nx: 1\n---\n\n## Next\n- do the thing\n\n## Dirty\n- clean\n"), "do the thing")
  assert.equal(nextStepOf("## Dirty\n- clean\n"), null)
})