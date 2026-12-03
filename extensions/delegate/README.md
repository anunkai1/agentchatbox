# ACB delegation

Pi owns the delegation workflow; ACB only transports ordinary worker chats and
reports. `/delegate [model] <task>` and `/d` request delegation. `/d status` lists
the last ten delegations across chats, newest-created first, with their recorded
status, full folder path, last update and parent/worker links.

## Dispatching and retaining context

- First use `delegate_status` to look for the same topic. Compare the title,
  original task and parent chat; sharing a repository does not make two tasks
  related. Continue a relevant worker with `delegate_message` instead of losing
  its context in a new chat. Follow-ups still report to its **original parent**.
- When delegating independent tasks, dispatch them independently/concurrently
  where appropriate. Keep tightly dependent work together. Give the owner all
  session links and end the turn **after all dispatches**, without waiting or
  polling for completion.
- Workers use ACB's configured default model (falling back to the current chat's
  model and thinking level when unset), unless the owner specifies a model or
  thinking level (or `/cc on` is active). When an explicit model is named
  without a thinking level, its saved per-model thinking level is used if set.
  No additional worker limit, repository lock or one-worker-per-repo rule is
  introduced; ACB's existing live-session capacity still applies.

## Brief template

Workers cannot see the parent conversation. The `delegate` tool and `/d` request
prompt guide the orchestrator to supply a self-contained `task`, for example:

```text
Goal and why:
Restore the journal page so the owner can read historical entries.

Known facts:
- Relevant repository and paths, exact observed errors, owner's words.
- Only facts already supplied or verified; label unknowns rather than inventing.

Done when:
- Required behaviour and scope.
- Checks to run and evidence to return (changed paths, test results, limitations).
```

Investigate missing details where possible; ask the owner only when genuinely
blocked. The extension adds this instruction to **every initial worker brief**:

> You are not alone. Other workers may be editing this repository; preserve their
> changes and do not undo them.

This is collaboration guidance, not an editing lock or a new permission rule.
Existing server instructions for commits, pushes and deployment still apply.

## Reports

Workers keep their full report at the bottom of their own chat (`/s/<worker id>`)
and send only a quiet one-line note (outcome + any critical/medium/low issues +
link back to the worker session) to the main chat, without waking the main chat
AI (except Relay voice chats, which still wake to speak the outcome aloud).

Call `delegation_report` with a short `oneLiner` for the main chat and the full
report in `summary` (normally under 300 words, in this order), then end the turn:

1. **Result** — what was achieved, or the blocker/decision needed.
2. **Evidence** — changes and checks actually run; distinguish unperformed checks.
3. **Open questions** — remaining issues or none. For `needs_input`, give the exact
   question and useful findings/options/recommendation. For `failed`, include
   partial work and a useful next step.

Pi workers are reminded to report on every turn, including resumed turns.
Both Pi and Claude Code accept an optional closing `One-liner: ...` line and a
closing `Status: done`, `Status: needs_input`, `Status: stopped` or
`Status: failed` line. This also works when a worker is switched from Claude
Code to Pi. A structured `delegation_report` takes precedence; provider errors
keep their existing handling.
Without either explicit report format, the conservative fallback remains
`needs_input`; completion is never inferred from ordinary prose.

`stopped` means the owner cancelled or dropped the work: it is not a failure and
never shows as one. Like a transport stop, it is recorded, published and kept quiet
(no Telegram, no main chat note). `failed` is reserved for work that broke.
Statuses (`done`, `needs_input`, `stopped`, `failed`), sequence-based
deduplication and Telegram notification behaviour are otherwise unchanged.

## Factual status and topic search

`delegate_status` reads the same JSON records in `~/.config/acb/delegations/` as
`/d status` (or `ACB_DELEGATIONS_DIR` when set). It does not query or control running
processes, wake workers, send notifications or change records.

Optional filters are applied **before** paging:

- `worker`: exact worker session id, including older/completed workers.
- `query`: case-insensitive words, all matched against the title/original task.
- `cwd`: exact folder path.
- `parentSessionId`: exact delegating session id.
- `limit`: page size, default 10, up to 50; not a limit on workers.
- `offset`: default 0. Use `nextOffset` to retrieve another page.

Results include the original task/title, full folder path, parent id and links,
worker link, recorded status, creation/update timestamps and the last summary.
Task/report excerpts are limited to 1,000 characters each, with a truncation
marker and `recordPath` to read for complete context. Searches still match the
full original task. `total` is the number of matching records; no matches return
an empty list, not a conclusion that work succeeded or failed.

**These are recorded statuses, not live progress.** `working` is saved at worker
creation or turn start. It does not prove the process is still running;
interruptions can leave stale records. A summary is the last recorded
report and may predate the current turn. Do not infer detailed activity or results
from a timestamp, status or absence of a new report.

## Restart recovery (new workers only)

The Server2 deployment starts `agentchatbox-recovery.service` after ACB becomes
available. This bounded, Pi-owned startup pass uses ACB's authenticated transport;
it does not run a model itself, and its failure cannot stop ACB. The existing
health checker alerts if the recovery unit fails.

New workers created with `ACB_BOOT_ID` and `ACB_INTERNAL_URL` are enrolled by
default (`ACB_DELEGATION_RECOVERY=0` disables enrolment). Legacy records are never
enrolled retroactively, and opening an old worker does not enrol it. A worker is
eligible for restart recovery only after its first actual execution starts, while
its saved status is `working`, on a different ACB boot, and when no live session
owns it. When a live `working` worker exits unexpectedly during the same boot
(for example OOM/SIGKILL), ACB invokes `recovery.mjs --worker <id>` so the
extension applies the same bounded one-attempt recovery or settles the worker
honestly (`needs_input` with parent report + Telegram, or `stopped` if cancelled)
instead of leaving it stuck `working` or masking it as `stopped`. Never-started
queued work is still not auto-dispatched.

Recovery restores the **same session ID, transcript, folder and model**, sending
`/delegate recover <worker id>`. Claude workers restore their Claude Code mode.
The continuation requires checking the latest instructions, working tree and
external state before repeating anything. Ambiguous irreversible actions require
owner input. No saved terminal status, pending approval/input dialog or explicit
Stop is automatically bypassed. UI Stop, retry cancellation, user-driven active
session teardown and `/cc stop [all]` are recorded before forwarding cancellation.
Service shutdown is not treated as an owner cancellation.

Each worker has **one automatic recovery submission over its lifetime**, including
later manual follow-ups to that same worker. A deterministic request ID and
durable transport receipt prevent duplicate submission across concurrent startup
passes, lost HTTP responses and further restarts. A second interruption, missing
transcript or uncertain submission becomes `needs_input`, with a parent report
and owner notification, rather than another automatic command. Capacity and
startup failures are retried in six bounded passes; the independent unit also has
a five-minute timeout. An unavailable transport is never evidence that a worker
is dead.

State remains in the existing private delegation records and Pi transcripts;
generic cancellation/at-most-once submission receipts live in
`~/.config/acb/transport/<port>/`. Writes use atomic rename and fsync. Do not delete
these receipts to retry a worker: inspect it and continue manually instead. This
is **at-most-once command submission**, not exactly-once shell execution or proof
that Pi accepted or completed the command. Crashes in an uncertain window fail
closed. Normal chats use the separate [session-recovery](../session-recovery/README.md)
policy in the same startup service: one attempt per owner request, not per worker
lifetime. Ordinary prompt delivery is unchanged. Durable report outbox/retry and
semantic progress monitoring are not part of this version.

## Claude Code mode

A main chat in Claude Code mode (`/cc on`) gets Claude Code workers on the same Claude model, unless the owner names another. The worker chat switches itself on with `/delegate start <id>`, so the owner's messages in it also go to Claude Code.

- Claude Code cannot call pi tools, so the worker writes its full report in its final reply and ends with `One-liner: ...` and `Status: done`, `Status: needs_input`, `Status: stopped` or `Status: failed`. Without that `Status:` line the worker counts as needing the owner.
- claude-delegate announces each run on `pi.events` (`claude-delegate:run-start`, `claude-delegate:run-end`), and the worker reports through the same path as a pi worker: status icon, Telegram, and a quiet one-line note in the main chat.
- Even when the main chat is in Claude Code mode, worker reports post only the quiet one-line note + worker link without starting a Claude Code review turn.
- Claude Code in the main chat delegates, messages workers and lists them with `node /absolute/path/to/agentchatbox/extensions/delegate/cli.mjs` (`help` explains). The launcher uses this checkout's `tsx`, so it works outside the checkout and on Node builds without native TypeScript support. claude-delegate gives it the chat's ids in `ACB_CHAT_ID`, `ACB_CHAT_MODEL`, `ACB_CHAT_THINKING` and `ACB_CLAUDE_MODE`.
- Claude Code starts in the browser-harness workspace, so the brief tells it to work in the task's folder and read that folder's `AGENTS.md` first.
