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
    "github:ElGroszewicz/opencode-away#master"
  ]
}
```

Or from the CLI:

```sh
opencode plugin add github:ElGroszewicz/opencode-away#master
```

`options`: `maxTurns` (default 40), `cooldownMs` (default 3000), `stopCommand`
(default `loop-stop`). There is no scope option: every command applies only to the
session it was run in.

## Commands

| Command | Effect |
|---|---|
| `/away` | Away mode on **for this session**: rules injected (`AWAY MODE active…`), blockers go to `away_defer_question`, turn ends only with the literal reply `AWAY: idle`. |
| `/back` | Interactive mode: clears this session's away flag, queues a ≤8-line debrief with the deferred bullets inlined (last 10 per file, newest last, total in the header). |
| `/drain [--note]` | Freezes this session first (`mode: draining`), then calls the foreign stop command **only if registered** (unknown names make the server start a turn and hang drain), then writes `handoff.md` from `ctx.vcs` + `ctx.worktree` — 0 model turns. `--note` queues one terse turn that calls `away_next_step`. |
| `/resume` | Queues the handoff content into the session it ran in, followed by the inlined deferred bullets, and clears the pending flag. |

## Tools

- `away_defer_question(question, context?, complexity: simple|manual_task)` → appends to
  `questions.md` or `manual-tasks.md` (atomic append, timestamped bullet).
- `away_next_step(next)` → rewrites the `## Next` bullet of `handoff.md`.

## State

- Machine state (`mode`, `since`, `turns`, `lastPromptAt`): `ctx.storage` key
  `away:<session-id>:state`. **Session-scoped**: `/away` in one session cannot
  move another session's mode, and two sessions of one project may both be away.
- Handoff mailbox (`pending`, `reason`, `bannerSent`): `ctx.storage` key
  `away:<project-id>:handoff` — the one project-level fact, because a handoff
  drained in one session is resumed in a later one.
- One more kv key, `away:<project-id>:lastEvent`, holds the last handled event
  id: a plugin reload leaves the previous instance's loop subscribed, and without
  the guard two loops answered one event with two prompts.
- Files: `~/.config/opencode/away-state/<project-id>/` only — one fixed home,
  nothing is written inside the workspace. All writes are temp-file + `rename`.
  The files stay the full record; `/back` and `/resume` inline the last 10 bullets
  of each (`tailBullets`) so the agent summarizes content instead of being handed
  a path, and reads the file only for detail beyond the cap.
- `handoff.md` is YAML frontmatter + bullets (< 600 chars), never prose.

## Continuation loop

Subscribes to `session.execution.succeeded` (v2 `session.idle` is unreliable; one
observation: `session.idle` never fired, `session.execution.succeeded` did) and
remembers each session's last `session.text.ended` text. The state key is the event's
session id, so a continuation can only ever reach the session that ran `/away`:
`cooldownMs` elapsed and `turns < maxTurns`, else it drops to `back` and posts a
synthetic notice. A turn whose text contains the `AWAY: idle` sentinel is not
continued and costs no turn, so a wait on running gates pauses the loop instead of
burning the budget (one pre-fix wait burned 30 of 40 turns in 7 minutes). The
subscription carries an AbortSignal aborted by setup's cleanup, so a reload kills the
old loop instead of leaving it running beside the new one.

While a session is away — or has an away ancestor — `ctx.tool.hook("execute.before")`
rejects any `question` call: it blocks the session until answered, and no event fires
to continue it. The hook walks the parent chain (bounded at 16, via `ctx.session.get`)
so a subagent cannot stall the away parent waiting on it, while an unrelated session
in the same project stays free. The rejection tells the model to use
`away_defer_question` instead.

On `session.created` with a pending handoff, primary sessions only (`parentID`
absent, and the event's `projectID`/`location` matching this instance's own) get
one synthetic banner naming the handoff's `## Next` step and pointing at
`/resume`; then `/resume` is explicit. The
location check matters: the event bus is not location-scoped, and before it one
new session collected a banner from every stale plugin instance, each naming its
own project's handoff.

## Away-mode rules

AWAY_RULES (injected on `/away`) add exactly one rule: never stop to wait for the user.
Blockers go to `away_defer_question` and the turn ends only with the literal reply
`AWAY: idle`. The `question` tool is blocked by a hook while away (see above). The
plugin has no opinion on how the work is done — dispatch, subagents,
commits and tree state stay with the project contract.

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
node --test test/away.test.ts         # 11 tests: atomic write, bullets + tail cap, handoff,
                                      #   next-step read/write, session scoping
node --test test/integration.test.ts  # 8 tests: per-session commands, banner gate + once,
                                      #   banner never crosses projects, one continuation per event,
                                      #   no continuation for a non-away session, idle sentinel pauses
                                      #   without spending a turn, question blocked while away, /resume
```

## Known limits

- `shortcut: drain does not capture mid-task intent; run /drain --note (one capped
  turn) or keep progress notes in away mode. Upgrade: hook session.compaction and
  write its summary into handoff.md.
- `shortcut: the handoff mailbox key uses ctx.location.project.id, which changes
  when a directory becomes a git repo (path hash -> repo-root hash); that project
  starts from a fresh mailbox. Upgrade: migrate on id change.
- `shortcut: the away rules forbid nothing about dispatch, so two away sessions in
  one project both continue independently — that is intended, the state is
  per-session. Upgrade: none needed unless a project wants one driver session.