# Active-chat restart recovery

Pi-owned, default-on recovery for **normal ACB chats actively executing an owner request** when ACB restarts or the host reboots. It complements delegated-worker recovery rather than changing the worker policy.

## Owner controls

- `/recovery status`: show this chat's setting, request state and whether its automatic attempt has been used.
- `/recovery off`: durably disable recovery for this chat, including its current request.
- `/recovery on`: enable recovery for **subsequent explicit owner requests**. It does not resurrect old work.
- `ACB_SESSION_RECOVERY=0`: disable normal-chat recovery globally (set on both the Pi child environment and startup service).

A normal owner message starts a new allowance. The request may have **one automatic continuation** in its existing session. Another restart during that request requires owner input; restarting the service does not reset the allowance. Synthetic continuations, worker reports and automatic Claude runs do not count as new owner requests. An explicit owner follow-up does. If owner and synthetic inputs are mixed in Pi's reorderable queues, provenance is ambiguous: the extension conservatively retains the existing allowance rather than guessing. A fresh owner request after the run settles rearms normally.

Idle/saved chats, completed requests, explicit stops and pending approval/input dialogs are never automatically executed. A browser reconnect that merely restores an idle Pi process does not prevent safe recovery; an actual native/Claude/compaction execution does. An owner message arriving during recovery takes precedence. Requests must have a saved entry on the session's active branch. Overlapping native/Claude execution with an unsaved prompt is not eligible.

## Implementation and boundaries

- Private metadata lives in `~/.config/acb/session-recovery/` (`ACB_SESSION_RECOVERY_DIR` override), without credentials or prompt copies. Corrupt records aren't recovered; old sessions aren't enrolled until the extension sees a new owner request.
- `agentchatbox-recovery.service` handles a bounded startup pass; its failure cannot stop ACB. Normal chats have no same-boot crash/stall watchdog. See [`recovery.ts`](recovery.ts) and [`internal-sessions.ts`](../../src/server/internal-sessions.ts) for submission checks.
- Continuation instructions require inspecting the transcript, working tree, running processes and external state before repeating actions. Uncertain command/deployment/message outcomes require owner input, not blind replay. Recovery restores no extra permissions and never bypasses approvals.
- Ambiguous submission or repeat interruption is recorded as `needs_input`, with a visible non-executing chat notice and owner notification. This is **at-most-once automatic submission**, not exactly-once execution of tools or external actions. Receipts are not deleted to retry work.

Delegated sessions are excluded even when they have old normal-session metadata. They retain their existing **one attempt per worker lifetime** policy; normal chats use **one attempt per explicit owner request**. Neither policy replays never-started queued requests.

Tests: `tests/session-recovery.test.ts`, idle-only transport coverage in `tests/internal-sessions.test.ts`, and existing receipt/delegation/Claude tests.
