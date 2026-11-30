import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  appendBullet,
  defaultState,
  listCount,
  loadState,
  readIfExists,
  saveState,
  stateDir,
  stateKey,
  writeAtomic,
} from "../src/state.ts"
import { renderHandoff, setNextStep } from "../src/drain.ts"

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
  assert.deepEqual(await loadState(ctx), defaultState())

  const broken = { storage: { get: async () => { throw new Error("boom") } } }
  assert.equal((await loadState(broken)).mode, "idle")
})

test("state round-trips through storage", async () => {
  const store = new Map<string, unknown>()
  const ctx = fakeCtx(store)
  await saveState(ctx, { ...defaultState("project"), mode: "away", turns: 3 })
  const loaded = await loadState(ctx)
  assert.equal(loaded.mode, "away")
  assert.equal(loaded.turns, 3)
  assert.equal(loaded.scope, "project")
})

test("scope resolves global vs project dirs", () => {
  const ctx = fakeCtx(new Map())
  assert.equal(stateDir(ctx, "project"), path.join(tmp, ".opencode", "away-state"))
  assert.ok(stateDir(ctx, "global").endsWith(path.join("opencode", "away-state", "abc123")))
})

test("state is scoped per project: one repo's draining never reaches another", async () => {
  const store = new Map<string, unknown>()
  const a = fakeCtx(store)
  const b = { ...fakeCtx(store), location: { directory: tmp, project: { id: "zzz999" } } }
  await saveState(a, { ...defaultState(), mode: "draining", pendingHandoff: true, handoffReason: "drain" })
  assert.equal((await loadState(a)).mode, "draining")
  // project b reads its own key: idle, and no pending handoff to chase
  assert.equal((await loadState(b)).mode, "idle")
  assert.equal((await loadState(b)).pendingHandoff, false)
  assert.notEqual(stateKey(a), stateKey(b))
  assert.match(stateKey(a), /^away:abc123:state$/)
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

test("handoff is terse and carries branch + dirty files", () => {
  const state = { ...defaultState(), mode: "draining" as const, handoffReason: "drain" as const, turns: 7 }
  const text = renderHandoff(
    state,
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
