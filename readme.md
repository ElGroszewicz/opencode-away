# opencode-away

Thin lifecycle plugin for OpenCode v2 (`@opencode/plugin`): unattended work (`/away`),
clean re-engagement (`/back`), zero-token maintenance shutdown (`/drain`), and lossless
pickup (`/resume` + startup banner).

It is glue only. It does **not** implement a continuation engine (use
`opencode-loop` / `opencode2-autocontinue` — it will stop them via their stop command
when draining) and it does **not** re-summarize sessions (use `opencode-handoff`).
What it adds is the away/back/drain state machine, blocker deferral, verbose
plan capsules, and a deterministic drain snapshot — all host-side, no model
calls.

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
(default `loop-stop`), and `portability` (default disabled). There is no scope
option: every command applies only to the session it was run in.

The default `/drain` never commits and never pushes: it writes `handoff.md` and
stops. That is what keeps the plugin usable in any repository. A project that
wants drain to preserve WIP and refs on a remote opts in:

```jsonc
"options": {
  "portability": {
    "enabled": true,
    "commitWip": true,
    "remote": "origin",
    "pushRefs": ["refs/heads/wip/*"],
    "stateBranch": "state"
  }
}
```

`commitWip` stages the whole worktree with `git add -A` and commits it on its
current branch (a detached HEAD is reported and skipped); untracked files that
are not ignored are included. `pushRefs` expands each glob with
`git for-each-ref`, skips refs that do not exist, and pushes the rest under the
same name with a plain `git push` (never force). A configured `stateBranch` that
does not exist is reported, not created. These options are repository policy,
not requirements: without them `/drain` behaves exactly as before.

## Commands

| Command | Effect |
|---|---|
| `/away` | Away mode on **for this session**: rules injected (`AWAY MODE active…`), blockers go to `away_defer_question`, turn ends only with the literal reply `AWAY: idle`. |
| `/back` | Interactive mode: clears this session's away flag, queues a ≤8-line debrief with the deferred bullets inlined (last 10 per file, newest last, total in the header). |
| `/sideback` | Re-engagement from a **parallel** session while another session of this project stays away: this session asks the deferred items with the question tool and relays each answer with `away_answer`. Touches no away state — the away session keeps working, and is never interrupted. |
| `/drain [--note]` | Freezes this session first (`mode: draining`), then calls the foreign stop command **only if registered** (unknown names make the server start a turn and hang drain), then writes `handoff.md` from `ctx.vcs` + `ctx.worktree` — 0 model turns. Snapshot only by default; the opt-in `portability` block may then commit WIP and push refs. `--note` queues one terse turn that calls `away_next_step`. |
| `/resume` | Queues the handoff content into the session it ran in, followed by the inlined deferred bullets, and clears the pending flag. |

## Tools

- `away_defer_question(question, context?, complexity: simple|manual_task)` → appends to
  `questions.md` or `manual-tasks.md` (atomic append, timestamped bullet).
- `away_next_step(next)` → rewrites the `## Next` bullet of `handoff.md`.
- `away_plan_save(id?, title, stream, body, status?, base?, scope?, overwrite?)` →
  writes a plan capsule under `plans/`. Refuses to replace an existing capsule
  unless `overwrite: true`.
- `away_plan_load(id)` → returns the capsule verbatim.
- `away_plan_list(stream?, status?)` → newest first; `status=ready` is the
  dispatchable queue.
- `away_plan_append(id, section?, text)` → appends one timestamped line under a
  section, default `## Execution log`.
- `away_plan_status(id, status)` → moves `draft|ready|active|blocked|done` and
  refreshes `updated`; body untouched.

## Plan capsules

A plan capsule is the verbose handoff between a planning session and an
executing one. It is deliberately not a summary: the planner writes goal,
non-goals, constraints, decisions, rejected alternatives, file map, ordered
steps, verification and open questions, and the executor reads the whole file
before touching code. Compressing that into a prompt is what loses context.

Capsules live at
`~/.config/opencode/away-state/<project-id>/plans/<id>.md`, beside `handoff.md`,
never inside the workspace. Frontmatter is `id`, `title`, `stream`, `status`,
`base`, `scope`, `updated`; the body is free markdown. `status=ready` is the
dispatchable queue, `active` is being executed, `blocked` carries its reason in
the execution log, and `done` leaves the queue.

The planner owns the body. A worker appends only to the execution log, then
moves the status. A respawned session lists ready capsules, loads one in full,
executes it, appends the commit and gate line, and marks it done — no need to
carry the plan in a conversation.

When DCP (`opencode-dynamic-context-pruning`) is loaded, a blocked multi-step
task can also be pruned from the live context: save the capsule first, keep its
status `blocked`, then compress the task's message range with a one-line
summary that only points at the plan id. The capsule is the authoritative
record; the compressed block is just the pointer.

To survive a lost machine, point `XDG_CONFIG_HOME` at a synced directory: the
whole `away-state` tree moves with it. The plugin itself never pushes plans.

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
- Side-answer mailbox (`Answer[]`): `ctx.storage` key `away:<project-id>:answers`
  — project-level, like the handoff mailbox, because the answering session is a
  different one. `away_answer` queues; the away session's next continuation,
  `/back` or `/resume` takes the queue, delivers it inline and clears it. The
  record itself is `answers.md`, append-only.
- Files: `~/.config/opencode/away-state/<project-id>/` only — one fixed home,
  nothing is written inside the workspace. All writes are temp-file + `rename`.
  The files stay the full record; `/back` and `/resume` inline the last 10 bullets
  of each (`tailBullets`) so the agent summarizes content instead of being handed
  a path, and reads the file only for detail beyond the cap.
- `handoff.md` is YAML frontmatter + bullets (< 600 chars), never prose.
  Long-lived plans are `plans/<id>.md` capsules, read and written only through
  the `away_plan_*` tools.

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

Two races this design survived, both measured on a live session:

- `session.text.ended` lands a few ms **after** `session.execution.succeeded`
  (0.11s and 0.26s), so reading the tail immediately injected on a guess and one
  idle turn in two burned its budget. The continuation is therefore deferred 300ms
  when no text is recorded yet, and the retry falls through — a turn that emits no
  text at all still continues, as it always did.
- The event bus is not location-scoped and `ctx.storage` is one global kv, so a
  plugin instance booted in another project heard the same event and injected a
  second CONTINUE. The away row now carries `owner: {projectID, directory}` and a
  location that does not own the row stays silent, so one event still produces
  exactly one continuation. Rows written before the field carry no owner and are
  allowed through.

While a session is away — or has an away ancestor — `ctx.tool.hook("execute.before")`
rejects any `question` call: it blocks the session until answered, and no event fires
to continue it. The hook walks the parent chain (bounded at 16, via `ctx.session.get`)
so a subagent cannot stall the away parent waiting on it, while an unrelated session
in the same project stays free. The rejection tells the model to use
`away_defer_question` instead.

## Side re-engagement (`/sideback`)

The away session cannot ask, so a **parallel** session asks for it: run `/sideback`
there, ask the deferred items with the `question` tool (allowed — that session is not
away), and call `away_answer(question, answer)` per decision. The away session is
never interrupted: the answer waits in the project mailbox and rides the away
session's own next continuation, inlined under "User answered while you were away",
consumed once. An answer outranks the `AWAY: idle` sentinel — an idle session that
receives one is woken by its next turn, because an answer is new work. `/back` and
`/resume` inline and clear the same mailbox, so answers never outlive the away
session that they were meant for. `/sideback` touches no state: it cannot move
another session's mode, and the away session keeps its loop.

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
npm test                              # 31 tests
node --test test/away.test.ts         # 11: atomic write, bullets + tail cap, handoff,
                                      #   next-step read/write, session scoping
node --test test/integration.test.ts  # 13: per-session commands, banner gate + once,
                                      #   banner never crosses projects, one continuation per event,
                                      #   no continuation for a non-away session, idle sentinel pauses
                                      #   without spending a turn, question blocked while away,
                                      #   a second location never continues a foreign away session,
                                      #   a late AWAY: idle still pauses, /sideback relays answers
                                      #   without moving the away session, an answer wakes an idle
                                      #   session, /back + /resume inline pending answers, /resume
node --test test/plans.test.ts        # 3: capsule id/path, save/load/list/append, overwrite guard
node --test test/portability.test.ts  # 4: default no-op, WIP commit, push existing refs, missing state branch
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
- `shortcut: opt-in commitWip runs git add -A, so an untracked file that is not
  gitignored is committed too. Keep secrets in ignored paths before enabling it.
  Upgrade: an explicit pathspec option.
- `shortcut: plan capsules live outside the workspace and are never pushed by the
  plugin, so they survive sessions but not a lost machine. Set XDG_CONFIG_HOME to
  a synced directory, or export them yourself. Upgrade: a portability export.