import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type Mode = "idle" | "away" | "back" | "draining"

// Away state belongs to exactly one session: the row is keyed by its id, so a
// command run in one session can never move another session's mode.
export interface AwayState {
  mode: Mode
  since: number
  turns: number
  lastPromptAt: number
  // The location that ran /away. ctx.storage is one global kv and the event bus
  // is not location-scoped, so without this every booted location continues
  // every away session. Absent on rows written before the field existed.
  owner?: { projectID: string; directory: string }
}

// The one project-level fact: a drained handoff waits to be resumed, and the
// banner about it fires once. Files live under the project id, state under the
// session id.
export interface HandoffState {
  pending: boolean
  reason: "drain" | "away" | null
  bannerSent: boolean
}

export function stateKey(ctx: any, sessionID: string): string {
  return `away:${sessionID}:state`
}

export function handoffKey(ctx: any): string {
  return `away:${ctx.location?.project?.id ?? "unknown"}:handoff`
}

// One project, one event handling: every loop instance sharing this key must not
// inject twice for the same event (a reload leaves the old loop running).
export function lastEventKey(ctx: any): string {
  return `away:${ctx.location?.project?.id ?? "unknown"}:lastEvent`
}

export const QUESTIONS_FILE = "questions.md"
export const MANUAL_FILE = "manual-tasks.md"
export const HANDOFF_FILE = "handoff.md"
export const ANSWERS_FILE = "answers.md"

export function defaultState(): AwayState {
  return { mode: "idle", since: 0, turns: 0, lastPromptAt: 0 }
}

export function defaultHandoff(): HandoffState {
  return { pending: false, reason: null, bannerSent: false }
}

// ctx.storage is plugin-scoped, durable across service restarts (probed).
export async function loadState(ctx: any, sessionID: string): Promise<AwayState> {
  let saved: Partial<AwayState> | null = null
  try {
    saved = await ctx.storage.get(stateKey(ctx, sessionID))
  } catch {
    saved = null
  }
  return { ...defaultState(), ...(saved ?? {}) }
}

export function saveState(ctx: any, sessionID: string, state: AwayState): Promise<void> {
  return ctx.storage.set(stateKey(ctx, sessionID), state)
}

export async function loadHandoff(ctx: any): Promise<HandoffState> {
  let saved: Partial<HandoffState> | null = null
  try {
    saved = await ctx.storage.get(handoffKey(ctx))
  } catch {
    saved = null
  }
  return { ...defaultHandoff(), ...(saved ?? {}) }
}

export function saveHandoff(ctx: any, handoff: HandoffState): Promise<void> {
  return ctx.storage.set(handoffKey(ctx), handoff)
}

// The side-channel mailbox: an answer collected in a parallel session waits
// here until the away session's next continuation takes it. Project-level, like
// the handoff mailbox, because the answering session is a different one.
export interface Answer {
  question: string
  answer: string
  at: number
}

export function answersKey(ctx: any): string {
  return `away:${ctx.location?.project?.id ?? "unknown"}:answers`
}

export async function loadAnswers(ctx: any): Promise<Answer[]> {
  try {
    const saved = await ctx.storage.get(answersKey(ctx))
    return Array.isArray(saved) ? (saved as Answer[]) : []
  } catch {
    return []
  }
}

export function saveAnswers(ctx: any, answers: Answer[]): Promise<void> {
  return ctx.storage.set(answersKey(ctx), answers)
}

// ~/.config/opencode/away-state/<project-id>/ — one fixed home: no global vs
// project scope to choose, nothing is written inside the workspace.
export function stateDir(ctx: any): string {
  const projectID = ctx.location?.project?.id ?? "unknown"
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return path.join(base, "opencode", "away-state", projectID)
}

export function stateFile(ctx: any, name: string): string {
  return path.join(stateDir(ctx), name)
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

// The last N bullets, newest last: /back and /resume inline these so the agent
// summarizes from content instead of being pointed at the file.
export function tailBullets(file: string, limit = 10): string[] {
  const text = readIfExists(file)
  if (!text) return []
  return text.split("\n").filter((line) => line.startsWith("- [")).slice(-limit)
}