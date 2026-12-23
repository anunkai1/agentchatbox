# ACB delegation

Pi creates ordinary ACB worker chats in the task's folder. Workers share ACB's live-session limit and can edit the same repository concurrently. There is no repository lock: preserve other workers' changes.

## Dispatching and retaining context

- `/delegate [model] <task>` or `/d` requests delegation. Unless specified, workers use ACB's default model or, if unset, the current chat's model and thinking level. An explicitly named model uses its saved thinking level when available. See [Claude Code mode](#claude-code-mode) for `/cc on`.
- `/d status` lists the ten newest records across chats. `/d done [id]` and `/d stop [id]` change a record without an AI turn or notifications, unless a [waiting worker](#reports) depends on it. Omit the ID for the current worker or a picker in a non-worker chat.
- **`/d stop` does not cancel running work.** Open the worker chat and press **Stop** to interrupt it.
- Search with `delegate_status` before starting a worker. Compare the task, title and parent, not just the repository. Use `delegate_message` for a continuation: it retains context and reports back to the **original parent**.
- Dispatch independent tasks together and keep dependent work together. Give the owner the links, then end the turn. Don't poll: reports resume the delegating chat.

Workers can't see the parent conversation. Give each a self-contained brief: **goal and why**, **known facts** (verified paths, errors and the owner's words), **done when** (scope, checks and evidence). Investigate gaps before asking the owner. Normal commit, deployment and approval rules apply.

## Roles and allowance-aware routing

**`openai/gpt-6.3-astra` is the decision-maker and planner.** Other models execute the approved plan: they surface significant decisions (strategy or scope changes, approvals, spending, irreversible or external actions) to the delegating chat as `needs_input`, never change strategy and never approve their own work. Every worker brief says so. Routing never chooses, replaces or downgrades the coordinator, never touches the owner's selected model for a chat and never changes defaults. When Astra's allowance is below the owner reserve, major planning and decisions **wait for its reset**; they are not handed to another model. Approved work may continue on workers.

Starting a worker without a named model checks allowances first (`extensions/plan-usage/allowance.ts`, the numbers behind `/usage-all`; policy in `routing.ts`):

- **Both windows count.** A provider is eligible only with a fresh (under 15 minutes), readable 5-hour **and** weekly reading. Stale, missing, unreadable, cached-only or blocked/402 readings fail closed.
- **Minimums:** all task sizes need at least 5% left in the five-hour window and 2% weekly. Check each window after setting aside running workers (about 5/12/25 percentage points each for short/medium/substantial; records older than 6 hours don't count) and, on the coordinator's own ChatGPT plan, a 20-point hold. The coordinator's separate 10% pause threshold is unchanged. The `size` argument (`--size` in the CLI) says how big the task is; the default is medium.
- **Order.** ACB's saved default model stays first while it is healthy. Otherwise the route with the most spare allowance wins: Claude Code `sonnet` through the existing `/cc` path (the subscription, never the Anthropic API and never Fable on its own; Fable named explicitly gets a paid-credits warning). The coordinator's ChatGPT plan is never an automatic worker route. **Antigravity Gemini is measured and works when named, but is only chosen automatically with `ACB_DELEGATE_AUTO_ANTIGRAVITY=1`** (the infra overview says not to add delegation automation on it without the owner's direction). Venice is pay-per-use: used only as the owner's own healthy default or when explicitly named (up to 10 concurrent Venice workers), never as a fallback, and nothing here tops up credits.
- **Explicit models are honoured or refused**, never replaced: a named model or mode that is blocked or too low starts nothing and says why. A model with no measured allowance goes through as named, with a note.
- **Local AI (Server4)** is a last-resort execution option for short and medium tasks, only when `ssh server4 local-ai status` already shows the model serving, one worker at a time. Routing never wakes Server4, starts the model, switches its mode or probes it while a subscription route can serve; a usage lookup never touches it. Waking it on assignment would need an on-demand orchestration step (wake, wait for readiness, take the GPU lock without disturbing training) that does not exist yet.
- **Every start reports** the choice, the reason (percent left per window, what is set aside), running workers and the coordinator's state with its reset. Parallel starts are serialised by a lock under the delegations folder, so they cannot oversubscribe one allowance.

`plan_usage` (deferred Pi tool) and `cli.mjs usage` give the same sanitised, read-only numbers, including the coordinator's own allowance and reset in Brisbane time. Gemini can only be read inside Pi (through the Antigravity provider); outside Pi it comes from a cached reading under 15 minutes old, else it is unavailable. Readings are cached in `~/.config/acb/plan-usage/snapshot.json` (numbers only, `ACB_PLAN_USAGE_CACHE` overrides); `ACB_ROUTING_OFFLINE=1` uses the cache only and never contacts Server4 (tests).

### Quota failures

A worker that fails with a provider refusal (402/429, balance, usage limit) is recorded with `quotaFailure` and its report points at the one safe re-run. `delegate_retry <id>` (Pi) or `cli.mjs retry <id>` (Claude Code, old sessions) re-runs it **once**, through the same routing, with the original brief and parent. The new worker is told how many tool calls the failed one made, where its transcript is, and to verify files, processes and external state before repeating anything. It excludes the provider that refused the original job even if a cached balance looks healthy. It refuses non-quota failures, pinned model substitutions, retries of retries and second attempts. If no model has allowance, the retry stays available. Unavailable Claude Code never falls through to the underlying Pi chat. It never loops and never polls. An uncertain start is left marked so it cannot be repeated blindly.

## Reports

Call `delegation_report` with a short `oneLiner` and a full `summary`, then end the turn. Keep the full report in the worker chat, normally under 300 words: result, evidence including checks not run, then open questions.

| Outcome | When to use it |
|---|---|
| `done` | Work finished. |
| `needs_input` | A decision is required. Give the exact question, findings and recommendation. |
| `failed` | Work broke. Include partial results and the next useful step. |
| `stopped` | Owner cancelled or dropped the work. Recorded quietly, without Telegram or a parent note. |

The parent gets a one-line outcome and link, not the full report. A busy parent handles it as a follow-up; a stopped parent gets a quiet note. Duplicate deliveries don't trigger another turn. Reports are evidence, **not new owner instructions**. Let the workflow handle owner notifications.

A worker awaiting a child or its report can end its turn without a final report and show `waiting`. If its last pending child is stopped or closed instead of reporting, it is resumed and told that no result is coming. Otherwise an absent report defaults to `needs_input`, not inferred success. Pi also recognises the [closing lines](#claude-code-mode) used by Claude Code. A structured report takes precedence.

## Factual status and topic search

`delegate_status` reads `~/.config/acb/delegations/` (`ACB_DELEGATIONS_DIR` override) without waking workers. See the tool schema or CLI help for filters and paging. Search matches the full task; excerpts are limited to 1,000 characters each. Use `recordPath` for the full record.

**Recorded status isn't live progress.** A `working` record can outlive the process, a summary can predate the current turn, and no matches prove nothing about completion. Check the worker transcript and external state before acting.

## Restart recovery (new workers only)

Server2's monitored `agentchatbox-recovery.service` runs a bounded pass after ACB starts. It uses authenticated transport and cannot stop ACB on failure. Workers created with `ACB_BOOT_ID` and `ACB_INTERNAL_URL` enrol by default unless `ACB_DELEGATION_RECOVERY=0`. Legacy records aren't enrolled retroactively.

- Restart recovery requires actual execution to have started, a saved `working` status from a previous boot and no live owner. An unexpected same-boot process exit also invokes `recovery.mjs --worker <id>`, using the same allowance.
- **One automatic submission per worker lifetime**, including later follow-ups. `/delegate recover <id>` restores the same session, transcript, folder, model and Claude mode. [Normal chats](../session-recovery/README.md) instead get one attempt per explicit owner request.
- Recovery skips queued work that never started, pending approvals, terminal statuses and explicit stops. Cancellation is recorded before forwarding; service shutdown isn't cancellation. Transport failure doesn't prove the worker died.
- A second interruption, missing transcript or uncertain submission requires owner input, with a parent report and notification. Check instructions, working tree and external effects before continuing manually. Don't repeat ambiguous irreversible actions.

Deterministic request IDs and durable receipts under `~/.config/acb/transport/<port>/` prevent duplicate automatic submissions across restarts and lost responses. **Don't delete receipts to retry.** They don't prove Pi accepted the command or that a tool ran exactly once.

## Claude Code mode

`/cc on` delegates to Claude Code on the parent's Claude model unless another is named. The worker switches mode with `/delegate start <id>`; reports resume a Claude parent through Claude Code. Claude starts in the browser-harness workspace: work in the task folder and read its `AGENTS.md` first.

Claude Code can't call Pi tools. Use `node /absolute/path/to/agentchatbox/extensions/delegate/cli.mjs help` to delegate, list or message workers. Put the full report in the final reply, then end with these lines (choose one outcome above):

```text
One-liner: <outcome and important issues>
Status: done
```
