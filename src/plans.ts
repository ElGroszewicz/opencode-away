import fs from "node:fs"
import path from "node:path"
import { readIfExists, stateDir, writeAtomic } from "./state.ts"

// A plan capsule is the verbose handoff between a planning session and an
// executing one. It lives beside the other away files, never in the workspace.
export interface PlanMeta {
  id: string
  title: string
  stream: string
  status: string
  base: string
  scope: string[]
  updated: string
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function plansDir(ctx: any): string {
  return path.join(stateDir(ctx), "plans")
}

export function planPath(ctx: any, id: string): string {
  if (!ID_RE.test(id)) throw new Error(`invalid plan id: ${id}`)
  return path.join(plansDir(ctx), `${id}.md`)
}

export function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "plan"
  )
}

export function newPlanId(title: string, at = Date.now()): string {
  return `P-${new Date(at).toISOString().slice(0, 10)}-${slug(title)}`
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function renderPlan(meta: PlanMeta, body: string): string {
  const scope = meta.scope.length ? `[${meta.scope.join(", ")}]` : "[]"
  return [
    "---",
    `id: ${meta.id}`,
    `title: ${oneLine(meta.title)}`,
    `stream: ${oneLine(meta.stream)}`,
    `status: ${oneLine(meta.status)}`,
    `base: ${meta.base}`,
    `scope: ${scope}`,
    `updated: ${meta.updated}`,
    "---",
    "",
    body.trimEnd(),
    "",
  ].join("\n")
}

export function savePlan(
  ctx: any,
  input: {
    id?: string
    title: string
    stream: string
    body: string
    status?: string
    base?: string
    scope?: string[]
    overwrite?: boolean
  },
): { id: string; path: string } {
  const id = input.id ?? newPlanId(input.title)
  const file = planPath(ctx, id)
  if (!input.overwrite && readIfExists(file) !== null) {
    throw new Error(`plan ${id} exists: pass overwrite=true or append instead`)
  }
  const meta: PlanMeta = {
    id,
    title: input.title,
    stream: input.stream,
    status: input.status ?? "draft",
    base: input.base ?? "",
    scope: input.scope ?? [],
    updated: new Date().toISOString(),
  }
  writeAtomic(file, renderPlan(meta, input.body))
  return { id, path: file }
}

export function loadPlan(ctx: any, id: string): string | null {
  return readIfExists(planPath(ctx, id))
}

function parsePlan(file: string, text: string): PlanMeta | null {
  const match = text.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return null
  const field = (name: string) => {
    const line = match[1].match(new RegExp(`^${name}:\\s*(.*)$`, "m"))
    return line?.[1]?.trim() ?? ""
  }
  const scope = field("scope").replace(/^\[|\]$/g, "")
  return {
    id: field("id") || file.replace(/\.md$/, ""),
    title: field("title"),
    stream: field("stream"),
    status: field("status"),
    base: field("base"),
    scope: scope
      ? scope
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean)
      : [],
    updated: field("updated"),
  }
}

export function listPlans(ctx: any, filter?: { stream?: string; status?: string }): PlanMeta[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(plansDir(ctx)).filter((name) => name.endsWith(".md"))
  } catch {
    return []
  }
  return names
    .map((name) => parsePlan(name, readIfExists(path.join(plansDir(ctx), name)) ?? ""))
    .filter((plan): plan is PlanMeta => Boolean(plan))
    .filter((plan) => !filter?.stream || plan.stream === filter.stream)
    .filter((plan) => !filter?.status || plan.status === filter.status)
    .sort((a, b) => b.updated.localeCompare(a.updated))
}

// Append under a heading, before the next heading. The execution log is the
// only section a worker writes; the planner owns the rest of the capsule.
export function appendPlan(ctx: any, id: string, section: string, text: string): string {
  const file = planPath(ctx, id)
  const prev = readIfExists(file)
  if (prev === null) throw new Error(`no plan ${id}`)
  const heading = `## ${oneLine(section) || "Execution log"}`
  const stamp = new Date().toISOString()
  const entry = `- [${stamp}] ${oneLine(text)}`
  const start = prev.indexOf(heading)
  if (start === -1) {
    writeAtomic(file, `${prev.trimEnd()}\n\n${heading}\n${entry}\n`)
    return file
  }
  const next = prev.indexOf("\n## ", start + heading.length)
  const before = prev.slice(0, next === -1 ? prev.length : next).trimEnd()
  const after = next === -1 ? "" : prev.slice(next)
  writeAtomic(file, `${before}\n${entry}\n${after}`)
  return file
}

// Status is the one frontmatter field a worker may move; the body stays the
// planner's. A done/blocked capsule must stop appearing as dispatchable.
export function setPlanStatus(ctx: any, id: string, status: string): string {
  const file = planPath(ctx, id)
  const prev = readIfExists(file)
  if (prev === null) throw new Error(`no plan ${id}`)
  const next = prev
    .replace(/^status:\s*.*$/m, `status: ${oneLine(status)}`)
    .replace(/^updated:\s*.*$/m, `updated: ${new Date().toISOString()}`)
  writeAtomic(file, next)
  return file
}
