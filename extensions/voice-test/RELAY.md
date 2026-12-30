# Relay — full-access browser voice agent

Relay adds voice to a resumable Pi chat. It can act directly with **normal owner-level access** or delegate work. For a conversation without action tools, use [`/voicetest`](README.md) instead.

## Use

1. Choose the model and thinking level for delegated work in ACB. Press the header **Relay** button or enter `/relay` to continue Relay in the currently open chat (whether empty or already carrying messages, keeping its history and title). Use `/relay new` or Shift+click the header **Relay** button to start a fresh Relay chat.
2. Check both models before speaking. **Answers & tools** defaults to Venice `deepseek-v4-1-flash-1214`, thinking off. Changing the conversation model or thinking level persists for this Relay session across reopens and restarts. **Delegated work** uses the selection captured from the originating chat for the tracked worker, using native Pi rather than `/cc` mode. Other workers follow [normal delegation rules](../delegate/README.md).
3. Start the microphone or type in the normal composer. Speech, typed instructions, answers and tools share the chat. Open **Voice settings & details** for privacy information and timings. A clear work request can authorise dispatch; discussion is not approval.
4. Keep talking while work runs. Worker reports wake Relay and bring questions back here. **New Relay conversation** starts a fresh coordinator with the captured work selection, without cancelling the previous worker.

The browser remembers the session ID locally. On another device, use the chat links. Reopening restores history without replaying old speech or resubmitting requests. Forking and rewinding Relay sessions are disabled to avoid duplicating ownership of work.

## Pausing and stopping

| Action | Effect |
|---|---|
| Minimise or press Escape in the drawer | Voice stays active. The status strip, header **Relay** button, or `/relay` reopens controls. |
| Pause voice | Mutes the microphone and suspends playback. Keeps unsent speech and leaves work running. |
| Speak over a reply or **Stop speaking** | Stops speech only. Pi, tools and workers continue. |
| Stop microphone, hide the tab or close voice | Releases capture and clears unsent audio. Doesn't abort Pi or cancel workers. |
| Stop current Pi turn | Aborts the active coordinator turn. Queued requests and workers may continue. |
| Cancel work job | Stops the tracked worker's process group and queued work, blocking automatic recovery for that execution. Other workers have their own stop controls. |

**No stop undoes completed effects.** A disconnect is not cancellation.

Relay starts recognition after about half a second of quiet. Speaking again while recognition is pending joins the unsent audio to the next segment. Only an accepted transcript is submitted. Two minutes of unsent speech stops capture without submitting a partial instruction. Typing and submitting replaces pending speech.

While visible, Relay requests a screen wake lock where supported. Hiding the tab also stops speech. Returning to the same open tab can restore an active mic when that chat reconnects. Pause, explicit stop and end are respected. Reloading the page doesn't turn the mic on. Background and locked-screen listening aren't supported.

## Formatted replies and speech

Relay renders Markdown before splitting sentences. Formatting and link destinations stay in chat; speech gets readable prose. If already-emitted text changes, remaining audio stops rather than replaying. The full answer remains in the transcript.

## Synthesis-aligned playback history

The collapsible played record uses the output clock and synthesis timings. It records completed input tokens, not queued or half-played words. **It cannot prove pronunciation, hearing or approval.** Check the full transcript and ask again if confirmation is unclear.

`voice_context.data.heard` distinguishes ZONOS3-Mini from older Kokoro receipts. Use returned token text, never reconstructed chat text. Decorative punctuation and spacing can differ, but dropping a currency sign or changing a number is significant. If valid audio plays with an uncertain mapping, only the played portion of that gap gets `[UNKNOWN_WORDS:audio_samples=…]`. Known tokens on either side remain available. Invalid audio, negotiation or sample ranges fail without invented timing or whole-answer fallback. See [alignment code](../../src/client/aligned-tts.ts) and [tests](../../tests/aligned-tts.test.ts).

Manual check: interrupt `Hello world.` between words. Only `Hello` should be recorded, with the full answer and work intact. Repeat before playback and with an unsupported mapping: neither should invent words.

## Isolated streaming trial

`/relaytrial` starts an independent full-access Pi session and streams sentences during generation. After interruption the rest of that turn stays muted until a new owner turn. Its settings and saved chat are independent of normal Relay. The same stop and privacy rules apply.

## Ownership and persistence

- [Relay](relay.ts) uses Pi's normal agent loop and transcript. `acb-relay-state` saves model choices, the tracked worker ID and uncertain submissions. [Voice requests](relay-voice.ts) journal and flush accepted owner text before dispatch. Up to eight requests can queue while Pi is busy.
- Completed duplicate IDs return their recorded result. Pending duplicates don't repeat work. After a restart, unfinished submissions stay uncertain. A remembered browser ID isn't proof the first utterance was saved; a missing session doesn't trigger replay.
- Worker creation, start and follow-up can have uncertain outcomes. **Don't retry with a new ID or another worker.** Inspect the transcript, delegation record and external effects before continuing in the existing worker. A transport receipt is not proof of execution.
- [Delegation recovery](../delegate/README.md#restart-recovery-new-workers-only) and [coordinator recovery](../session-recovery/README.md) have separate limits. Recorded status and a live process snapshot don't prove a task succeeded.

## Boundaries and failure behaviour

Relay preserves Pi's active tools and adds `relay_job` for one tracked worker (start, status, message, cancel). Deferred tools still load on demand; worker-only tools aren't enabled by Relay. The panel's single job doesn't limit direct work or ordinary delegation.

This isn't a sandbox. Web pages, files and reports can reach a full-access agent. Existing credential, personal-detail confirmation and deployment rules apply. Worker reports are evidence, **not owner authority**. Report-triggered turns may inspect status but cannot authorise mutating job actions; a queued report also removes that authority until another owner message.

## Audio and retention

Server2 handles transcription and ZONOS3-Mini speech locally. Raw audio isn't archived. **Conversation text, history and tool context go to the selected conversation provider**, not necessarily Venice. Delegated context goes to the worker's provider. Voice history may be included in later turns.

Recognised text, playback records, checkpoints, answers and worker reports persist in private sessions without automatic expiry. Backups may retain deleted sessions. Closing voice doesn't request a summary. For service configuration and restore steps see `infra/docs/acb-voice-calling.md`.

## Checks

`tests/relay.test.ts`, `tests/relay-voice.test.ts` and `tests/internal-sessions.test.ts` cover persistence, tool exposure, authority, deduplication and cancellation. `tests/ui-smoke.test.ts` exercises the browser with fixtures and synthetic audio, not a physical microphone.

For live checks, isolate loopback sessions and record storage, suppress test Telegram delivery and use harmless fixtures. Verify worker reports, needs-input handling, restart identity, an actual fixture edit, cancellation and no duplicate submissions. These checks consume model credit; they're not health probes. Real microphone acceptance requires the owner.
