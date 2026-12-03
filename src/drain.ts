import {
  HANDOFF_FILE,
  stateFile,
  writeAtomic,
  type AwayState,
  type HandoffState,
} from "./state.ts"

export interface Snapshot {
  branch: string
  dirty: Array<{ file: string; status: string; additions: number; deletions: number }>
  branches: string[]
  worktrees: string[]
  questions: number
  manualTasks: number
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

async function soft<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await withTimeout(fn(), 5000)
  } catch {
    return fallback
  }
}

// Deterministic capture: ctx.vcs only, no shell git, no model call.
export async function snapshot(ctx: any, counts: { questions: number; manualTasks: number }): Promise<Snapshot> {
  const vcs = await soft(() => ctx.vcs.get(), null as any)
  const status = await soft(() => ctx.vcs.status(), null as any)
  const branches = await soft(() => ctx.vcs.branch.list({ limit: 20 }), null as any)
  const worktrees = await soft(
    () => ctx.worktree.list({ projectID: ctx.location?.project?.id }),
    null as any,
  )
  const branch = vcs?.data?.branch?.name ?? vcs?.data?.branch?.current ?? "unknown"
  return {
    branch: String(branch),
    dirty: (status?.data ?? []).map((row: any) => ({
      file: row.file,
      status: row.status ?? "modified",
      additions: row.additions ?? 0,
      deletions: row.deletions ?? 0,
    })),
    branches: (branches?.data ?? []).map((b: any) => (typeof b === "string" ? b : b?.name ?? "?")),
    worktrees: (worktrees?.data ?? []).map((w: any) => w.directory),
    questions: counts.questions,
    manualTasks: counts.manualTasks,
  }
}

// Token-lean, frontmatter + bullets. No prose: a future session reads this, not a human.
export function renderHandoff(
  state: AwayState,
  reason: HandoffState["reason"],
  snap: Snapshot,
  at: number,
  nextStep?: string,
): string {
  const iso = new Date(at).toISOString()
  const lines = [
    "---",
    `reason: ${reason ?? state.mode}`,
    `at: ${iso}`,
    `branch: ${snap.branch}`,
    `dirty_files: ${snap.dirty.length}`,
    `turns: ${state.turns}`,
    `questions: ${snap.questions}`,
    `manual_tasks: ${snap.manualTasks}`,
    "---",
    "",
    "## Next",
    nextStep ? `- ${nextStep.replace(/\s+/g, " ").trim()}` : "- (not captured: drain ran without a model turn)",
    "",
    "## Dirty",
    ...(snap.dirty.length
      ? snap.dirty.map((d) => `- ${d.file} (${d.status} +${d.additions}/-${d.deletions})`)
      : ["- clean"]),
    "",
    "## Branches",
    `- current: ${snap.branch}`,
    ...(snap.branches.length > 1 ? snap.branches.filter((b) => b !== snap.branch).map((b) => `- other: ${b}`) : []),
    "",
    "## Worktrees",
    ...(snap.worktrees.length ? snap.worktrees.map((w) => `- ${w}`) : ["- none"]),
    "",
  ]
  return lines.join("\n")
}

export async function writeHandoff(
  ctx: any,
  state: AwayState,
  reason: HandoffState["reason"],
  counts: { questions: number; manualTasks: number },
  nextStep?: string,
): Promise<{ path: string; snap: Snapshot }> {
  const snap = await snapshot(ctx, counts)
  const file = stateFile(ctx, HANDOFF_FILE)
  writeAtomic(file, renderHandoff(state, reason, snap, Date.now(), nextStep))
  return { path: file, snap }
}

// Replace the "## Next" bullet of an existing handoff without re-snapshotting.
export function setNextStep(text: string, current: string): string {
  const body = text.replace(/\s+/g, " ").trim()
  if (!current.includes("## Next")) return current
  return current.replace(/## Next\n(- .*)(\n|$)/, `## Next\n- ${body}\n`)
}

// The "## Next" bullet of a handoff, or null: the startup banner shows it so the
// agent acts on the pending handoff without opening the file.
export function nextStepOf(text: string): string | null {
  const m = text.match(/## Next\n- (.*)(?:\n|$)/)
  return m ? m[1].trim() : null
}
