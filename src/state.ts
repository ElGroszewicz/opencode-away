import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type Mode = "idle" | "away" | "back" | "draining"
export type Scope = "global" | "project"

export interface AwayState {
  mode: Mode
  scope: Scope
  since: number
  sessionID: string | null
  turns: number
  lastPromptAt: number
  pendingHandoff: boolean
  handoffReason: "drain" | "away" | null
  bannerSent: boolean
}

// ctx.storage is one global kv namespace shared by every project: scope the key
// by project id or one repo's away/drain state leaks into every other session.
export function stateKey(ctx: any): string {
  const projectID = ctx.location?.project?.id ?? "unknown"
  return `away:${projectID}:state`
}
// One project, one event handling: every loop instance sharing this key must not
// inject twice for the same event (a reload leaves the old loop running).
export function lastEventKey(ctx: any): string {
  return `away:${ctx.location?.project?.id ?? "unknown"}:lastEvent`
}
export const QUESTIONS_FILE = "questions.md"
export const MANUAL_FILE = "manual-tasks.md"
export const HANDOFF_FILE = "handoff.md"

export function defaultState(scope: Scope = "global"): AwayState {
  return {
    mode: "idle",
    scope,
    since: 0,
    sessionID: null,
    turns: 0,
    lastPromptAt: 0,
    pendingHandoff: false,
    handoffReason: null,
    bannerSent: false,
  }
}

// ctx.storage is plugin-scoped, durable across service restarts (probed).
export async function loadState(ctx: any): Promise<AwayState> {
  let saved: Partial<AwayState> | null = null
  try {
    saved = await ctx.storage.get(stateKey(ctx))
  } catch {
    saved = null
  }
  return { ...defaultState(), ...(saved ?? {}) }
}

export function saveState(ctx: any, state: AwayState): Promise<void> {
  return ctx.storage.set(stateKey(ctx), state)
}

// global: ~/.config/opencode/away-state/<project-id>/  |  project: <workspace>/.opencode/away-state/
export function stateDir(ctx: any, scope: Scope): string {
  if (scope === "project") return path.join(ctx.location.directory, ".opencode", "away-state")
  const projectID = ctx.location?.project?.id ?? "unknown"
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return path.join(base, "opencode", "away-state", projectID)
}

export function stateFile(ctx: any, scope: Scope, name: string): string {
  return path.join(stateDir(ctx, scope), name)
}

export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
}

export function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

export function appendBullet(file: string, title: string, bullet: string): void {
  const prev = readIfExists(file) ?? `# ${title}\n`
  const next = prev.endsWith("\n") ? prev : prev + "\n"
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ")
  writeAtomic(file, `${next}- [${stamp}] ${bullet}\n`)
}

export function listCount(file: string): number {
  const text = readIfExists(file)
  if (!text) return 0
  return text.split("\n").filter((line) => line.startsWith("- [")).length
}
