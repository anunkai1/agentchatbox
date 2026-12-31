# Omni Assistant (experimental)

Omni Assistant combines local full-duplex MiniCPM-o 5.5 voice on Server4 with an isolated Pi work chat for real tools and delegated workers. **Relay** and **Live camera** remain separate and unchanged.

## Use

1. Choose your preferred Pi work model and thinking level in ACB, then open **+ → Omni Assistant**. Your existing chat, draft and model selection are left untouched.
2. Press **Start voice** for audio-only conversation (no camera permission requested). Tick **Live vision · experimental** before starting if you want Omni to see your camera. It looks every few seconds, and less often while talking, so speech never waits for video. Camera questions are answered by Omni itself; Pi cannot see the camera; the mode is fixed until you stop voice.
3. Speak naturally. MiniCPM handles casual conversation locally and calls `get_time` or `multiply` locally through Pi without spending a frontier turn.
4. For real owner tools or background work (`ask_pi` / `delegate_task`), Pi executes MiniCPM's tool call directly (owner decision, 31/12/2026) and queues the request immediately so you can keep talking; local speech-to-text is used for live transcript display only.
5. Use **Ask Pi** to type exact instructions, follow-ups or corrections directly to the work chat. Worker results and questions appear in the transcript and are announced aloud when voice is connected (or queued until you resume if paused).

## Stopping and interrupting

| Action | Effect |
|---|---|
| Speak over Omni or press **Stop speaking** | Immediately stops local playback and suppresses late audio chunks for the interrupted turn. Pi turns and workers continue. |
| **Pause mic** / **Resume mic** | Mutes the microphone and camera, stops playback and keeps the same MiniCPM session while the voice connection survives. Paused sessions reserve Server4’s GPU until stopped or the server’s 45-minute limit. Pi updates remain visible and are queued for speech on resume. |
| **Stop voice**, hide an unpaused tab or close the modal | Stops microphone, camera and the MiniCPM WebSocket (ending MiniCPM's session memory). Does **not** cancel Pi work or delegated workers. |
| **Stop Pi turn** | Aborts the current Pi coordinator turn only. Workers may continue. |
| **Cancel job** | Explicitly cancels the tracked worker and prevents automatic recovery for that execution. Completed external effects cannot be undone. |

## Returning on Android

- Pause before switching apps or opening **Work chat ↗**. On return, Omni tries to reattach to the same Pi work chat. If necessary, tap **Reconnect Pi**. This does not resume the mic.
- **Resume mic** continues the live voice session. **Start voice** means that session ended: for example, Brave may have discarded the connection. It starts fresh MiniCPM context, not a replay of previous requests. If the popup is still open, the Pi work chat stays the same. After closing it, look for **Omni Assistant · work** in the sidebar for saved work.
- If a request is marked uncertain after a restart, inspect the work chat and any worker result before repeating it. The app does not automatically resubmit. A failed cancellation is not proof the worker stopped.

## Privacy and boundaries

- Raw voice audio and camera frames stay local between the browser, local transcription and Server4's `/omni-live/ws` bridge. Nothing is recorded or archived.
- Routed work requests, typed **Ask Pi** messages, tool context and worker reports are saved in the isolated Pi work chat (link shown as **Work chat ↗**) and sent to the chosen work model and worker providers.
- Opening Omni Assistant without submitting routed work or typed messages leaves no saved Pi session on disk.
- Worker reports are untrusted evidence, not owner authority: report-triggered turns can inspect job status only, and job cancellation requires an explicit cancellation request or the **Cancel job** button.
- No boot-time dependency on Server4: ACB and Pi start normally when Server4 is off; Omni Assistant fails cleanly on connect if the bridge is unreachable or lacks `assistant: true` support.

## Wire contract and checks

- Pi extension: [`omni.ts`](omni.ts), [`relay.ts`](relay.ts), [`relay-voice.ts`](relay-voice.ts)
- Browser UI and transport: [`omni-assistant.ts`](../../src/client/omni-assistant.ts), [`omni-stream.ts`](../../src/client/omni-stream.ts), [`omni-media.ts`](../../src/client/omni-media.ts)
- Shared types: [`relay.ts`](../../src/shared/relay.ts)
- Automated tests: `tests/relay.test.ts`, `tests/relay-auto-voice.test.ts`, `tests/omni-lifecycle.test.ts`, `tests/ui-smoke.test.ts`
