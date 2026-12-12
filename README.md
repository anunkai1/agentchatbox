# agentchatbox

<p align="center">
	<img src="assets/brand/logo-square.png" alt="agentchatbox — ACB" width="160" />
</p>

A web chat interface for the [pi coding agent](https://pi.dev). The browser is a thin renderer — the server is a thin transport layer that owns one detachable `pi --mode rpc` subprocess per live session, forwards its events to the attached browser, and translates validated client messages into pi RPC commands. The actual agent logic (tools, model routing, system prompt, streaming) lives entirely inside the `pi` subprocess.

- Streaming responses, model picker, thinking levels. With the bundled Claude Code extension loaded, choose Fable, Opus, Sonnet or Haiku under **Claude Code** in the same picker. Choosing a Pi model switches that chat back; `/cc` remains available as a shortcut. Claude Code still needs its own sign-in.
- Use the crossed-out eye in the model picker to hide a model from choices, pinned shortcuts and quick search in this browser. Use **Undo** or restore it later under **Hidden models**. Hiding never changes chats, pins or defaults.
- Per-session display toggles for thinking blocks and tool calls/results (hidden by default)
- **Steering** — type while the agent is working and your message is queued for the next turn (mirrors the CLI; delivered after the current turn's tool calls finish)
- File / image / voice attachments (images upload once over HTTP, then a small private reference is resolved into multimodal input server-side)
- **Agent → you file delivery** — every tool call that touches a `path` (write / edit / read) gets a `⬇ download` link on its card, served from the project dir via `GET /api/file`
- Persistent sessions on disk (`pi` manages JSONL files — survive page reloads and server restarts)
- **Automatic session titles** — the bundled pi extension replaces the temporary first-message title with a concise model-generated name after the first successful answer; manual renames always win
- **Pi-owned workflows** — welcome shortcuts plus `/research`, `/fetch`, and `/codesearch` are pi extension commands available across clients; ACB’s legacy `/websearch` is a transport-only alias for `/research`
- **OpenAI Fast control** — a header button and Settings row open the pi extension’s Fast/Standard picker for supported OpenAI models, including ChatGPT subscription sign-in and legacy Codex sign-in. Settings mirrors the saved preference; persistence and the `service_tier: "priority"` request remain extension-owned. OpenAI may process a request on the standard tier instead; Fast is a request preference, not a speed guarantee.
- **Keyboard, screen-reader, and touch friendly** — labelled controls, trapped/restored modal focus, keyboard-operable pickers and project folders, and 44px mobile action targets
- **Shareable session links** — every chat lives at `/s/<session-id>`. Bookmark it, copy it (`/link` or the Settings menu), or open it on another device to resume the same conversation
- Local TTS (ZONOS3-Mini, 1.25× default playback) and STT (pi-stt-server: Fluid Speech Pro) — no paid cloud APIs
- Slash commands, model switching mid-conversation, session history / resume / rename
- Session list / transcript replay via `/api/sessions`

## Architecture

Browser → Node transport → `pi --mode rpc` → model provider. The browser renders and handles input; Node owns authentication, transport, uploads and speech proxies. Tools, prompts, model routing and workflows belong in Pi extensions, not ACB. The subprocess boundary keeps an agent crash from taking down the server or other chats.

Extension configuration uses Pi's existing dialog relay (`ctx.ui.select`, `confirm`, `input`); don't add a separate ACB API or settings store. The [browser relay](src/client/extension-ui.ts) renders it, and the [WebSocket bridge](src/server/chat.ts) forwards answers. [Transport tests](tests/chat.test.ts) exercise the round trip.

Start with [`src/client/`](src/client/) for UI, [`src/server/index.ts`](src/server/index.ts) for HTTP routes, [`src/shared/protocol.ts`](src/shared/protocol.ts) for wire types, and [`extensions/`](extensions/) for Pi commands and tools. See the [delegation](extensions/delegate/README.md) and [restart recovery](extensions/session-recovery/README.md) guides for operator controls and safety limits.

## Run locally

Requires Node.js and the [`pi` CLI](https://pi.dev) on your `$PATH`.

```bash
git clone https://github.com/anunkai1/agentchatbox
cd agentchatbox
npm install
npm run setup              # creates .env and enables bundled Pi extensions
pi auth login <provider>   # authenticate any LLM provider via pi
npm run dev
```

`npm run dev` runs the server and the client bundler in watch mode — changes to `src/` reload automatically. By default the server listens on `http://127.0.0.1:3000`; set `HOST`/`PORT` in `.env` to change it. The client is served by the server itself (no separate Vite dev server).

> **Security note:** AgentChatBox gives your `pi` sessions shell and filesystem access as the OS user running the server. Bind to `127.0.0.1` (the default) for local use, or place an authenticated reverse proxy (e.g. Authelia / OAuth2 / Tailscale) in front before exposing it over a network.

## Production build

```bash
npm run build   # bundles client to public/, compiles server to dist/
npm start       # node dist/server/index.js
```

## Environment

Non-secret server settings go through `.env`; chat-provider availability comes from pi's auth store.

| Variable                       | Default                       | Purpose                                        |
|--------------------------------|-------------------------------|------------------------------------------------|
| `PORT`                         | `3000`                        | HTTP port                                      |
| `HOST`                         | `127.0.0.1`                   | Bind address                                   |
| `UPLOADS_DIR`                  | `<root>/uploads`              | Where multipart uploads land                   |
| `MAX_UPLOAD_BYTES`             | `2147483648`                  | Per-file upload cap (2 GiB)                    |
| `AGENTCHATBOX_MAX_UPLOAD_STORAGE_BYTES` | `21474836480`       | Aggregate completed-upload quota (20 GiB)      |
| `AGENTCHATBOX_ALLOWED_ORIGINS` | local HTTP origins            | Exact comma-separated WebSocket origins        |
| `AGENTCHATBOX_MAX_WS_CONNECTIONS` | `16`                       | Browser connection ceiling                     |
| `AGENTCHATBOX_MAX_LIVE_SESSIONS` | `8`                         | Live pi child ceiling                          |
| `AGENTCHATBOX_WS_MAX_PAYLOAD_BYTES` | `41943040`                 | Maximum inbound WS frame (40 MiB)               |
| `AGENTCHATBOX_PI_READY_TIMEOUT_MS` | `30000`                    | Cold/resumed pi readiness ceiling               |
| `PI_BIN`                       | `pi`                          | Path to the `pi` CLI binary (overridable for tests) |
| `PI_CWD`                       | `process.cwd()`               | Working directory passed to `pi` as project root |
| `AGENTCHATBOX_TRUSTED_EXTERNAL_PROJECTS` | (unset)             | Exact `id:/canonical/path` external repos; non-deletable by ACB |
| `ACB_PUBLIC_URL`               | local server URL              | Base URL used in `/delegate` notifications      |
| `STT_PRIMARY_URL`              | `http://127.0.0.1:8182`       | Optional `pi-stt-server` speech-to-text daemon  |
| `STT_FALLBACK_URL`             | (unset)                       | Optional second STT daemon; unset or empty disables |
| `STT_CLIENT_TIMEOUT_MS`        | `300000`                      | Per-daemon processing budget (5 min) |
| `KOKORO_TTS_URL`               | `http://127.0.0.1:8181`       | Optional `pi-voice-server` (Kokoro) TTS daemon  |
| `PI_CODING_AGENT_SESSION_DIR`  | `~/.pi/agent/sessions`        | Where pi stores JSONL session files             |
| `AUTO_TITLE_MODEL`             | active session model          | Optional `provider/modelId` used for automatic first-turn session titles |
| `*_API_KEY`                    | (unset)                       | Optional: env keys for non-chat tools (e.g. `VENICE_API_KEY` for pi-venice-image, `GEMINI_API_KEY` for YouTube transcripts). Chat auth itself is NOT configured here — see below. |

Text typed in the composer is saved best-effort in the browser and restored on the same browser. Once a chat has a session ID its draft is in local storage; before that it is in tab-scoped session storage, surviving reloads but normally not closing the tab. Tabs editing the same established chat can still overwrite each other's drafts. An older shared, unassigned draft is offered for explicit recovery into an empty composer and is not deleted. Drafts are not encrypted by ACB or synced to other devices; clearing browser storage removes them. Restoring a draft never sends it, although voice auto-submit modes can send the composer after transcription. Attachments are not restored after a page reload.

When opening another chat, ACB keeps the previous chat and draft visible and temporarily disables the composer until the new session is ready. If the switch fails, the previous chat remains available. Finish an upload or voice note before switching; completed, unsent attachments are cleared after a successful switch.

Attachment batches share a two-transfer queue across picker, paste, drop and retry actions. Every selected file gets an immediate queued/progress/cancel card; queued images count towards the image limit, and network completion order does not change prompt image order. JPEG/PNG/WebP composer thumbnails are generated locally at 160 px wide instead of downloading full originals again; originals are uploaded unchanged, and other/unsupported formats retain URL previews. Same-page composer rebuilds retain active progress cards. A transfer with no progress or server response for two visible minutes fails with an explicit retry action; background time does not trigger the watchdog, and returning to the tab gives it a fresh grace period. Uploads are **not resumable or persisted across page reloads**, and Android/browser tab suspension can pause or interrupt them: keep ACB open until the attachments are ready. This is separate from server-side agent work, which survives a browser disconnect.

Prompt images have per-image, count and combined limits ([shared limits](src/shared/limits.ts)). Uploaded-file references keep image bytes off the browser WebSocket.

Chat-model providers are authenticated via `pi` itself: run `pi auth login <provider>` once and the key is stored in `~/.pi/agent/auth.json`. agentchatbox reads that file live (`getServerApiKey` in `src/server/config.ts`) both to gate the picker and to decide which providers it may spawn a `pi` child for — so logging a provider in or out of `pi` adds or removes it in the UI on the next request, with no ACB restart and no second key store to keep in sync. The spawned `pi` child reads the same `auth.json` directly; ACB does **not** re-inject the key (verified: `pi --mode rpc` authenticates from `auth.json` alone). The `*_API_KEY` env vars above are therefore only for extensions/tools that need a key ACB doesn't pass on, not for chat auth. Only providers present in `auth.json` are exposed via `/api/models`.

## WebSocket protocol (`/api/chat`)

Send `init` first and wait for `ready` before sending a prompt. Use the [shared wire types](src/shared/protocol.ts) and [input validation](src/server/protocol-validation.ts) for the message contract.

**Disconnect detaches the browser; it does not stop the agent.** On reconnect the browser can reattach to a live chat and restore its transcript and pending steering display without resending instructions. The [session registry](src/server/session-registry.ts) manages when idle, detached processes are reaped.

## Run as a system service

Example `/etc/systemd/system/agentchatbox.service`:

```ini
[Unit]
Description=agentchatbox
After=network.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/opt/agentchatbox
EnvironmentFile=/opt/agentchatbox/.env
ExecStart=/usr/bin/node /opt/agentchatbox/dist/server/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now agentchatbox
```

## Testing

```bash
npm test          # vitest run (server-side unit + integration, plus a headless-Chromium UI smoke test)
npm run typecheck # tsc, both server and client configs
npm run build     # full production build
```

See [CI](.github/workflows/ci.yml) for the full gates. Enable the pre-commit lint hook with `git config core.hooksPath .githooks`. Browser tests need `npx playwright-core install chromium-headless-shell` once per machine. Vitest uses temporary uploads, not production files.

## Conversation history

The sidebar keeps pinned chats first, then sorts each project's chats by the latest
recorded message time (including Claude Code `/cc` prompts and replies). Empty chats
and forks use their creation time until new activity arrives. File modification
times only invalidate the summary cache: copying, redacting, renaming or moving an
old conversation does not make it look recent. When a chat has branched, replay
labels earlier branches separately from the current one; fork actions still use
the original message positions. If the entry tree cannot be verified, replay
shows a warning rather than implying that every visible message is in Pi's context.
Sidebar renames go through the live Pi when a chat is open. Clearing a custom name
requires the chat to be inactive because Pi's live rename command rejects empty names.

Delegated chats (`/delegate` or `/d`) appear as indented workers underneath their
parent chat, even when they work in another project. Each worker shows its actual
working-folder name (hover for the full path), and the parent shows worker and
needs-input counts. The parent and workers form one collapsible family; pagination
keeps them together and worker activity brings the family forward. Pinning a worker
keeps it first within its family rather than separating it from its parent.
Opening a worker reveals its ancestors and scrolls it into view. If its parent is
deleted, the worker remains accessible in its own project.

This is display ancestry only: worker cwd, project membership, transcript storage
and `AGENTS.md` loading are unchanged. The server reads parent links from the
extension's existing `~/.config/acb/delegations/` records (or `ACB_DELEGATIONS_DIR`),
so existing workers are included without rewriting transcripts. Status badges show
the extension's recorded task status, not live-process liveness.

## Semantic session search (optional)

The sidebar can optionally show a **search-by-meaning** box. Type a memory in
your own words ("I moved MavalETH from server 3 to server 2") and it returns
the sessions/messages whose meaning is closest — even if no words overlap.

This is an **opt-in feature**. When disabled, no index is opened and no model is loaded.

The model downloads on first use; no API key is needed. User and assistant text is indexed locally, excluding tool output. The index is derived data: indexing or rebuilding it does not modify Pi transcripts.

### Enabling

It needs two optional packages (declared in `optionalDependencies`, so
a build failure on some platform can't break the core server — and the
search module degrades to `off` if either is missing). Install/reinstall them
explicitly to enable:

```bash
npm install better-sqlite3 @huggingface/transformers
```

then in `.env`:

```
AGENTCHATBOX_SEARCH_ENABLED=1
```

Restart the server. `/api/health` now reports `search: true`, the sidebar
shows a search box, and `GET /api/sessions/search?q=<your memory>` returns
ranked hits.

### Disabling

Unset `AGENTCHATBOX_SEARCH_ENABLED` and restart. The box disappears and the
search endpoint returns 404. The derived index stays on disk.

Implementation: `src/server/search/`.

## Related

### Runtime dependencies

agentchatbox separates spoken-summary generation (`pi-voice-reply`) from local
speech synthesis (ZONOS3-Mini across playback, Relay, trials and voice tests):

- **ZONOS3-Mini** — ordinary read-aloud (`/api/tts`, `/api/tts/stream`) uses the existing CPU streaming service on loopback `8184`, with neutral **Savannah** and synthesis speed control (quantised speaking-rate conditioning, not an exact playback multiplier). The transport wraps progressive 44.1 kHz PCM16 in WAVs; the browser preserves fragment boundaries without silence trimming and retains play/pause/stop/seek. Previously saved Kokoro voices reset to the Zonos default. Whole-WAV fallback uses the same Zonos service, not Kokoro.
- [pi-voice-server](https://github.com/anunkai1/pi-voice-server) — **Kokoro-82M** is no longer selectable from ACB voice modes or tests; ACB keeps `/api/tts/kokoro-stream` and `/api/tts/relay-stream` only for backend verification (`verify_consumers.mjs`) and external compatibility.
- [pi-voice-reply](https://github.com/anunkai1/pi-voice-reply) — Pi extension producing long, medium and short spoken rewrites. Speak buttons and Voice mode call `/voice-last` with the reply's stable Pi entry ID, so the rewrite stays on the same answer after reload. Deploy the browser and Pi extension together.
- **Notifications:** routine informational updates (image/vision progress, local-model startup, settings changes and copy/send confirmations) temporarily use the second line of the existing bottom status bar rather than covering the conversation or adding a separate block. Voice preparation has an independent entry until playback starts or is cancelled; simultaneous voice and info entries share that line. The bar keeps its original fixed two-line height in every state, with no extra idle space. Normal metadata uses both lines again when activity clears. Longer text is ellipsised; tap an activity entry for full details, including the voice preview. Warnings and errors remain above the message box until dismissed, without covering the conversation; repeated failures share one card. Blocked-send notices clear when their condition resolves. Reconnect, retry-upload and view-tool-result actions appear where supported; arbitrary agent/tool work is never automatically replayed. Automatic retry/reconnection progress stays in the footer. Notices survive a same-session reconnect but are not retained after a page reload or a session switch.
- **Voice-note recovery:** failed transcriptions retain the audio in a session-scoped retry notice. Press **Retry transcription** to retry without re-recording. Dismissing the notice, switching chats or reloading releases it; audio is not persisted in browser storage. Notes over five minutes are rejected clearly.
- **Relay voice agent:** **R** or `/relay` opens the saved or current chat in a collapsible voice drawer. It uses synthesis-aligned Server2 ZONOS3-Mini only. Retired device preferences migrate without changing the saved chat. [Relay guide](extensions/voice-test/RELAY.md).
- **Streaming Pi voice trial:** `/relaytrial` uses synthesis-aligned ZONOS3-Mini in an independent Pi session, with speech interruption separate from work stops. [Trial guide](extensions/voice-test/RELAY.md#isolated-streaming-trial).
- **Browser conversation test:** `/voicetest` opens an isolated voice session using local STT, Venice DeepSeek V4.1 Flash 1017 and ZONOS3-Mini, with local Silero VAD, interruptions, stage timings and a saved transcript/summary. No phone calls or action tools yet; the current chat's model/tools remain unchanged. Use headphones. [Controls, architecture, privacy and tests](extensions/voice-test/README.md); operational setup/recovery is in `infra/docs/acb-voice-calling.md`.
- **Voice mode** (header pill, or Settings → Media → Voice mode; device-wide): click to cycle **Off → V → V+ → Off**. **Off** leaves transcribed recordings in the composer for review; **V** auto-submits them without speaking replies; **V+** auto-submits and speaks each finished reply (the Long variant, via `/voice-last long`) in the visible tab only. Recordings end after 4 s of silence after speech (7 s if none was heard). The choice survives refreshes and chat changes, and changes made in one tab are picked up by the others. Existing enabled voice-mode preferences become V+ to preserve their behaviour.
- **Image and video generation:** `/imagemodel` (header image button or Settings → Media → Image model) selects across [`pi-image-core`](https://github.com/anunkai1/pi-image-core) providers (`pi-local-image`, `pi-venice-image`, `pi-openrouter-image`, `pi-openai-codex-image`). `/videomodel` (Settings → Media → Video model) and `/videogen` generate inline `<video>` clips with poster thumbnails via [`pi-venice-video`](https://github.com/anunkai1/pi-venice-video).

### Upstream

- [pi](https://pi.dev) — the coding agent
- [`@earendil-works/pi-ai`](https://github.com/earendil-works/pi) — unified LLM API
- [`@earendil-works/pi-agent-core`](https://github.com/earendil-works/pi) — agent loop

## License

MIT
