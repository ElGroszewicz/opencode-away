import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { after } from "node:test"

import { portableDrain } from "../src/portability.ts"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "away-port-"))

after(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function git(directory: string, ...args: string[]): string {
  return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim()
}

function repo(name: string): { dir: string; branch: string } {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, "init", "-q")
  git(dir, "config", "user.email", "test@example.com")
  git(dir, "config", "user.name", "Test")
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n")
  git(dir, "add", "a.txt")
  git(dir, "commit", "-q", "-m", "init")
  return { dir, branch: git(dir, "branch", "--show-current") }
}

test("default portability is a no-op: dirty tree stays dirty", () => {
  const { dir } = repo("disabled")
  fs.writeFileSync(path.join(dir, "a.txt"), "two\n")
  assert.deepEqual(portableDrain(dir, true, {}), [])
  assert.notEqual(git(dir, "status", "--porcelain"), "")
})

test("opt-in commitWip records the drain snapshot on the current branch", () => {
  const { dir, branch } = repo("commit")
  fs.writeFileSync(path.join(dir, "a.txt"), "two\n")
  const actions = portableDrain(dir, true, { enabled: true, commitWip: true })
  assert.deepEqual(actions, [`committed WIP on ${branch}`])
  assert.match(git(dir, "log", "-1", "--format=%s"), /^wip: drain /)
  assert.equal(git(dir, "status", "--porcelain"), "")
})

test("opt-in push sends only refs that exist", () => {
  const { dir, branch } = repo("push")
  const remote = path.join(root, "remote.git")
  execFileSync("git", ["init", "--bare", "-q", remote])
  git(dir, "remote", "add", "origin", remote)
  fs.writeFileSync(path.join(dir, "a.txt"), "two\n")
  const actions = portableDrain(dir, true, {
    enabled: true,
    commitWip: true,
    pushRefs: [`refs/heads/${branch}`, "refs/heads/does-not-exist"],
  })
  assert.match(actions.join("; "), /committed WIP/)
  assert.match(actions.join("; "), /pushed 1 ref\(s\) to origin/)
  assert.equal(
    execFileSync("git", ["--git-dir", remote, "rev-parse", `refs/heads/${branch}`], {
      encoding: "utf8",
    }).trim(),
    git(dir, "rev-parse", "HEAD"),
  )
})

test("a configured state branch that is missing is reported, not invented", () => {
  const { dir } = repo("state-missing")
  const actions = portableDrain(dir, false, { enabled: true, stateBranch: "state" })
  assert.deepEqual(actions, ["state branch state missing: not pushed"])
})
