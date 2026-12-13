# tele-task

The long-task protocol. When a task is long enough that the owner would otherwise be guessing
what an agent is doing, the agent opens a **tele-task**: it acks, reviews, writes a PRD and an
estimate, and turns the work into `checklist.json`. From then on every completed checklist item,
and every interval the agent itself chose, **owes the owner an ack** — and while that ack is
owed, the agent's tools are locked the same way the owner-message tele lock locks them.

## The loop

1. **Ack.** The agent tells the owner the task was received and how long it thinks it will take.
2. **Review, PRD, estimate.** `tele_task_start` writes them, plus the checklist.
3. **Checklist.** Every item starts `completed: false`. The agent finishes one by writing
   `completed: true` in `checklist.json` (or by calling `tele_task_item`).
4. **Ack on completion.** The moment an item is completed, the protocol arms an ack: `ack-due.json`
   becomes non-empty, `tele-task-gate` blocks the agent's tools, and wake-condom wakes it with the
   item, the count and the two calls that clear it.
5. **Interval acks.** The agent picks the interval when it starts the task (`ack_every_minutes`);
   nothing in this tool hardcodes a cadence. When the interval elapses, another ack is owed.
6. **Edit as it goes.** The plan is not frozen. `tele_task_edit` changes the PRD, the title, the
   estimate, the ack interval, or the checklist itself (add / remove / retitle items) — **every edit
   needs a reason** and lands in `edits.json` with before/after and a timestamp. An edit never
   clears an ack that is already owed, so it can't be used to dodge one.
7. **Finish.** `tele_task_finish` archives the checklist, the edits and the timings and returns the
   final ack line.

## The lock

[`plugins/tele-task-gate.ts`](plugins/tele-task-gate.ts) — installed as
`~/.config/opencode/plugins/tele-task-gate.ts` — runs on `execute.before` for every session. If
`<session>/tele-task/ack-due.json` is non-empty, everything is refused except:

- tele reads and sends (`tele_send`, `tele_report`, `tele-send-<agent>`),
- `tele_task_ack` and `tele_task_status`,
- plain file reads (`read`, `cat`, `rg`, `head`, `tail`).

`tele_task_ack` empties the file. Nothing else does — sending the ack *and* recording it are two
separate obligations, which is what makes the completion ack real instead of a promise.

The lock is **un-forgeable**, which is the only reason it is worth having. Two shortcuts are shut:

- **Ticking an item straight in `checklist.json`** still arms the ack, on the very next tool call.
  The gate compares the file against the ack ledger instead of trusting the door an agent used.
- **Writing the lock itself** is refused: a write, edit or shell command that targets
  `ack-due.json` (truncating it, redirecting into it, `rm`/`mv`/sed/jq against it) is rejected,
  and so is raising `acked_items`/`acks` in `checklist.json` by hand. Only `tele_task_ack`
  maintains the ledger, so an ack cannot be manufactured by editing a file.

`TELE-TASK_GUARD` is the refusal for those, and it names the call to use instead.

Refusal text (different from the owner-message `TELE_LOCK`, same teeth):

```
TELE-TASK_LOCK: item 3/9 "wire the gate" is done and the owner has not been acked (since ...).
Send him one line with tele_send, then call tele_task_ack - that empties
~/.local/state/opencode/sessions/<sid>/tele-task/ack-due.json and unlocks your tools.
```

## State

Session scoped, never machine scoped (every agent on this box shares one HOME and one server):

```
~/.local/state/opencode/sessions/<sid>/tele-task/
  checklist.json     the task: PRD, estimate, ack_every_minutes, items[completed]
  edits.json         every change to the plan: kind, target, before, after, reason, at
  ack-due.json       non-empty == an ack is owed; the gate reads exactly this
  tele-task.log      every start, completion, edit, ack, nudge, archive
  <stamp>-<id>-*.md  archived checklists
```

## File naming (owner rule)

Every file an agent writes is named with a **timestamp and a 20-digit id as the prefix**:

```
<YYYYMMDDTHHMMSS>-<20 digits>-<slug>.<ext>
e.g. 20261213T154012-48192037462519304826-tele-task-wire-gate.md
```

`tele_task_start` returns the convention, and archives already follow it. Agents apply it to
everything else they write.

## Dead sessions and stalled tasks

A session can crash or be replaced by a new `<sid>` mid-task, and its checklist then belongs to
nobody. `tele_task_list` resolves every agent's pinned session (`state/session_id`,
`state/attach_session`, plus the primary pin) and flags a task whose session no longer exists as
`orphaned: true`, with `idle_minutes` since its last activity and `stalled: true` once it passes
`TELE_TASK_STALE_MINUTES` (default 90). Stalled tasks sort first and the reply carries a hint: resume
the work in the live session, `tele_task_finish` it, or start a fresh task there.

## Attached to wake-condom

The checklist alone cannot demand an ack. Delivery is wake-condom's job:

```
wake-condom send --message "<wake text>" --session <sid>
```

wake-condom budget-checks the text, resolves the session, honours quiet hours (02:30–10:30 queues
instead of waking) and logs the delivery. `tele-task tick` is the scheduler: run it from a timer
(two minutes is enough) and it arms every due ack and fires the wake. If wake-condom is missing,
the tool says so in its reply and in the log — it never pretends the ack was delivered.

## Tools

| Tool | What it does |
|------|--------------|
| `tele_task_start` | title, PRD, estimate, `ack_every_minutes`, checklist items (all `completed:false`) |
| `tele_task_item` | set an item's `completed` flag; a completion arms the ack |
| `tele_task_status` | progress, elapsed, ETA, drift, whether an ack is owed, checklist path |
| `tele_task_edit` | change the PRD / estimate / cadence / checklist; `reason` required, logged to `edits.json` |
| `tele_task_ack` | record the ack; clears the lock |
| `tele_task_finish` | close, archive, return the final ack line |
| `tele_task_list` | every active task on the machine: progress, ack state, `idle_minutes`, and `orphaned`/`stalled` when the owning session is gone |

## Requirements — run it behind tcc and wake-condom

tele-task is **recommended to run with the tool-call compactor (tcc) and wake-condom**, and that is
how it is deployed here. Neither is vendored into this repo; both are separate condoms:

- **tool-call compactor** (`tool-call-compactor`, group `tele_task`). It is how the tools reach an
  agent: the agent's `opencode.json` declares only the compactor, and the compactor spawns
  `bin/tele-task.js serve` as the `tele-task` MCP server. Without tcc the tools simply do not exist
  in the session - wire it with `mcp.tele-task` + `groups.tele_task` as shown under Install.
- **wake-condom** (`~/.local/bin/wake-condom`). It delivers every ack demand and nudge
  (`wake-condom send --message <text> --session <sid>`): it budget-checks the text (200 tokens /
  800 chars), resolves the agent's pinned session, honours quiet hours and logs the delivery.
  Without it the checklist still works but no ack can be demanded, and the tool says so instead of
  pretending it was sent.

Both are expected to be present on the machine:
`/home/roni/Roni_workspace/infra/condoms/tool-call-compactor` and
`/home/roni/Roni_workspace/infra/condoms/wake-condom`.

## Agents

The protocol is used by **frank, gideon and felicity**. Locked or paused agents are not asked to
start tasks; `tele_task_list` reports `protocol_agents`.

## Install

```
cd /home/roni/Roni_workspace/infra/condoms/tele-task-mcp
npm install && npm run build          # dist/tele-task.js
```

Registered in the tool-call compactor as `mcp.tele-task` (group `tele_task`); the agent's
`opencode.json` still declares only the compactor. The gate plugin lives in
`~/.config/opencode/plugins/tele-task-gate.ts` (shipped here as `plugins/tele-task-gate.ts`) and
applies to every session on the box.

Scheduler:

```
systemctl --user enable --now tele-task-tick.timer
```

## CLI

```
tele-task serve      # MCP over stdio
tele-task tick       # one scheduler pass (--verbose to see the count)
tele-task status     # this session's task as JSON
```