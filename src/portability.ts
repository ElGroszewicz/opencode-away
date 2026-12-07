import { execFileSync } from "node:child_process"

// Repo-specific portability, opt-in only. The default /drain never commits or
// pushes: other projects have no state branch, no round refs and no remote.
export interface PortabilityOptions {
  enabled?: boolean
  commitWip?: boolean
  remote?: string
  pushRefs?: string[]
  stateBranch?: string
}

function git(directory: string, args: string[]): string {
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function gitOk(directory: string, args: string[]): boolean {
  try {
    git(directory, args)
    return true
  } catch {
    return false
  }
}

function expandRef(directory: string, pattern: string): string[] {
  if (!pattern.includes("*")) {
    return gitOk(directory, ["rev-parse", "--verify", "--quiet", pattern]) ? [pattern] : []
  }
  const out = git(directory, ["for-each-ref", "--format=%(refname)", pattern])
  return out ? out.split("\n").filter(Boolean) : []
}

// Called after handoff.md is written. Returns human-readable actions so /drain
// can report exactly what it did, and never fails the drain itself.
export function portableDrain(
  directory: string,
  dirty: boolean,
  options: PortabilityOptions = {},
): string[] {
  if (!options.enabled) return []
  const actions: string[] = []

  if (options.commitWip && dirty) {
    const branch = (() => {
      try {
        return git(directory, ["symbolic-ref", "--quiet", "--short", "HEAD"])
      } catch {
        return ""
      }
    })()
    if (!branch) {
      actions.push("detached HEAD: WIP not committed")
    } else {
      git(directory, ["add", "-A"])
      git(directory, ["commit", "-m", `wip: drain ${new Date().toISOString()}`])
      actions.push(`committed WIP on ${branch}`)
    }
  }

  const remote = options.remote || "origin"
  const refs = new Set<string>()
  for (const pattern of options.pushRefs ?? []) {
    for (const ref of expandRef(directory, pattern)) refs.add(ref)
  }
  if (options.stateBranch) {
    const stateRef = `refs/heads/${options.stateBranch}`
    if (gitOk(directory, ["rev-parse", "--verify", "--quiet", stateRef])) refs.add(stateRef)
    else actions.push(`state branch ${options.stateBranch} missing: not pushed`)
  }

  if (refs.size) {
    git(directory, ["push", remote, ...[...refs].map((ref) => `${ref}:${ref}`)])
    actions.push(`pushed ${refs.size} ref(s) to ${remote}`)
  }

  return actions
}
