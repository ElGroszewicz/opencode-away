# opencode-away

Thin lifecycle plugin for OpenCode v2 (`@opencode/plugin`): unattended work (`/away`),
clean re-engagement (`/back`), zero-token maintenance shutdown (`/drain`), and lossless
pickup (`/resume` + startup banner).

It is glue only. It does **not** implement a continuation engine (use
`opencode-loop` / `opencode2-autocontinue` — it will stop them via their stop command
when draining) and it does **not** re-summarize sessions (use `opencode-handoff`).
What it adds is the away/back/drain state machine, blocker deferral, and a
deterministic drain snapshot — all host-side, no model calls.

## Requirements

- OpenCode v2 (developed and smoke-tested on 2.4.1)
- Node >= 20 (runtime resolves the TS itself; no build step, no dependencies to install)

## Install

Global (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "plugins": [
    "opencode-handoff",
    "@bybrawe/opencode-loop",
    {
      "package": "file:///C:/Users/noteb/OneDrive/Documentos/Projetos/opencode-away",
      "options": { "cooldownMs": 3000, "maxTurns": 40, "stopCommand": "loop-stop" }
    }
  ]
}
```

Per project (`.opencode/plugins/away/` — copy `index.ts` + `src/` there; auto-discovered,
no config entry needed).

`options`: `maxTurns` (default 40), `cooldownMs` (default 3000), `stopCommand`
(default `loop-stop`), `scope` (`global` | `project`).

## Commands

| Command | Effect |
|---|---|
| `/away [project\|--local]` | Away mode on: rules injected (`AWAY MODE active…`), blockers go to `away_defer_question`, turn ends only with the literal reply `AWAY: idle`. `project`/`--local` switches state scope to `<workspace>/.opencode/away-state/`. |
| `/back` | Interactive mode: clears away flags, queues a ≤8-line debrief + counts of deferred questions and manual tasks. |
| `/drain [--note]` | Freezes state first (`mode: draining`, `pendingHandoff: true`), then calls the foreign stop command **only if registered** (unknown names make the server start a turn and hang drain), then writes `handoff.md` from `ctx.vcs` + `ctx.worktree` — 0 model turns. `--note` queues one terse turn that calls `away_next_step`. |
| `/resume` | Queues the handoff content into the session and clears `pendingHandoff`. |

## Tools

- `away_defer_question(question, context?, complexity: simple|manual_task)` → appends to
  `questions.md` or `manual-tasks.md` (atomic append, timestamped bullet).
- `away_next_step(next)` → rewrites the `## Next` bullet of `handoff.md`.

## State

- Machine state (`mode`, `scope`, `sessionID`, `turns`, `lastPromptAt`,
  `pendingHandoff`, `handoffReason`, `bannerSent`): `ctx.storage` key
  `away:<project-id>:state`.
  `ctx.storage` is ONE global kv namespace for the plugin, so the project id in
  the key is the only isolation — without it one repo's draining state leaked a
  bogus banner into every new session of every project.
- One more kv key, `away:<project-id>:lastEvent`, holds the last handled event
  id: a plugin reload leaves the previous instance's loop subscribed, and without
  the guard two loops answered one event with two prompts.
- Files: global `~/.config/opencode/away-state/<project-id>/`, project
  `<workspace>/.opencode/away-state/`. All writes are temp-file + `rename`.
- `handoff.md` is YAML frontmatter + bullets (< 600 chars), never prose.

## Continuation loop

Subscribes to `session.execution.succeeded` (v2 `session.idle` is unreliable; one
observation: `session.idle` never fired, `session.execution.succeeded` did). Continues
only when the saved state is `away` for that exact session, `cooldownMs` elapsed and
`turns < maxTurns`; at the cap it drops to `back` and posts a synthetic notice.
On `session.created` with `pendingHandoff`, primary sessions only (`parentID` absent)
get a synthetic banner pointing at `handoff.md` — once per drain, then `/resume` is
explicit. The subscription carries an AbortSignal aborted by setup's cleanup, so a
reload kills the old loop instead of leaving it running beside the new one.

## Away-mode rules

AWAY_RULES (injected on `/away`) add exactly one rule: never stop to wait for the user.
Blockers go to `away_defer_question` and the turn ends only with the literal reply
`AWAY: idle`. The plugin has no opinion on how the work is done — dispatch, subagents,
commits and tree state stay with the project contract. `/away` refuses while another live
session of the same project is away (a dead previous session hands over): that is state
hygiene, since one project shares one state row, not a workflow rule.

## Smoke test (how this was verified)

```powershell
$env:OPENCODE_PASSWORD='probepass'
opencode serve --port 4106            # workdir = a project with .opencode/plugins/away/
opencode api --server http://127.0.0.1:4106 get /api/plugin   # triggers location boot
opencode api --server http://127.0.0.1:4106 post /api/session -d '{\"title\":\"t\"}'
# then POST /api/session/<id>/command with {"name":"away","text":""} / {"name":"drain","text":""}
```

Verified on 2.4.1: setup + tools + commands register; `/drain` wrote
`handoff.md` with real `ctx.vcs` data (branch `master`, dirty file `scratch.txt
(added +1/-0)`) with no model turn; a new session got the synthetic pending-handoff
banner; `/away` produced autonomous multi-turn work on a real model.

Two gotchas found the hard way: `Start-Process -WorkingDirectory` loses the cwd (the
npm `.cmd` shim boots the server at `$HOME` and local plugins silently never load) —
start the server from a shell whose workdir is the project; and `GET /api/plugin`
returns `data: []` on headless servers even when plugins are loaded, so use side-effect
files or `GET /api/command --param "location[directory]=<dir>"` as the load check.

## Tests

```
node --test test/away.test.ts         # 8 tests: atomic write, bullets, handoff, next-step, project scoping
node --test test/integration.test.ts  # 4 tests: /away -> /drain round-trip, banner gate + once,
                                      #   one continuation per event, one away session per project
```

## Known limits

- `shortcut: drain does not capture mid-task intent; run /drain --note (one capped
  turn) or keep progress notes in away mode. Upgrade: hook session.compaction and
  write its summary into handoff.md.
- `shortcut: the project id in the storage key comes from ctx.location.project.id,
  which changes when a directory becomes a git repo (path hash -> repo-root hash);
  that project starts from a fresh state. Upgrade: migrate on id change.
- `shortcut: one project shares one state row, so /away in a second live session is
  refused instead of cross-injecting. Upgrade: per-session state with a project-level
  coordinator that owns continuation.