import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { after } from "node:test"

import {
  appendPlan,
  listPlans,
  loadPlan,
  newPlanId,
  planPath,
  plansDir,
  savePlan,
  setPlanStatus,
  slug,
} from "../src/plans.ts"
import { stateDir } from "../src/state.ts"

const ctx = {
  location: { project: { id: `plan-test-${process.pid}-${Date.now()}` } },
}

after(() => {
  fs.rmSync(stateDir(ctx), { recursive: true, force: true })
})

test("plan id is a dated slug, path is inside the external state dir", () => {
  assert.equal(slug("  Dispatch State!  "), "dispatch-state")
  assert.equal(newPlanId("Dispatch State", Date.UTC(2026, 11, 7)), "P-2026-12-07-dispatch-state")
  assert.equal(planPath(ctx, "P-1"), path.join(plansDir(ctx), "P-1.md"))
  assert.ok(planPath(ctx, "P-1").startsWith(stateDir(ctx)))
  assert.throws(() => planPath(ctx, "../escape"), /invalid plan id/)
})

test("save, load, list and append round-trip a capsule", () => {
  const body = "# Goal\nMove state out of the main tree.\n\n# Verification\nRun the suite."
  const saved = savePlan(ctx, {
    id: "P-2026-12-07-state",
    title: "Portable state",
    stream: "workflow",
    status: "ready",
    base: "abc123",
    scope: ["scripts/", "docs/"],
    body,
  })
  assert.equal(saved.id, "P-2026-12-07-state")

  const text = loadPlan(ctx, saved.id)
  assert.ok(text)
  assert.match(text!, /^---\nid: P-2026-12-07-state/)
  assert.match(text!, /status: ready/)
  assert.match(text!, /scope: \[scripts\/, docs\/\]/)
  assert.match(text!, /# Goal\nMove state out/)

  const plans = listPlans(ctx)
  assert.equal(plans.length, 1)
  assert.equal(plans[0].title, "Portable state")
  assert.deepEqual(plans[0].scope, ["scripts/", "docs/"])
  assert.equal(listPlans(ctx, { status: "ready" }).length, 1)
  assert.equal(listPlans(ctx, { status: "done" }).length, 0)
  assert.equal(listPlans(ctx, { stream: "other" }).length, 0)

  appendPlan(ctx, saved.id, "Execution log", "commit abc, gate green")
  appendPlan(ctx, saved.id, "Execution log", "second note")
  const updated = loadPlan(ctx, saved.id)!
  assert.match(updated, /## Execution log/)
  assert.match(updated, /commit abc, gate green/)
  assert.match(updated, /second note/)

  appendPlan(ctx, saved.id, "Open questions", "one?")
  const withSection = loadPlan(ctx, saved.id)!
  assert.match(withSection, /## Open questions\n- \[[^\]]+\] one\?/)

  setPlanStatus(ctx, saved.id, "done")
  const done = loadPlan(ctx, saved.id)!
  assert.match(done, /status: done/)
  assert.match(done, /# Goal\nMove state out/)
  assert.equal(listPlans(ctx, { status: "done" }).length, 1)
  assert.equal(listPlans(ctx, { status: "ready" }).length, 0)
})

test("save refuses to replace a capsule without overwrite", () => {
  savePlan(ctx, { id: "P-guard", title: "Guard", stream: "s", body: "a" })
  assert.throws(
    () => savePlan(ctx, { id: "P-guard", title: "Guard", stream: "s", body: "b" }),
    /exists/,
  )
  savePlan(ctx, { id: "P-guard", title: "Guard", stream: "s", body: "b", overwrite: true })
  assert.match(loadPlan(ctx, "P-guard")!, /b/)
  assert.throws(() => appendPlan(ctx, "P-missing", "Execution log", "x"), /no plan/)
})
