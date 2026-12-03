# agentchatbox

<p align="center">
	<img src="assets/brand/logo-square.png" alt="agentchatbox — ACB" width="160" />
</p>

A web chat interface for the [pi coding agent](https://pi.dev). The browser is a thin renderer — the server is a thin transport layer that owns one detachable `pi --mode rpc` subprocess per live session, forwards its events to the attached browser, and translates validated client messages into pi RPC commands. The actual agent logic (tools, model routing, system prompt, streaming) lives entirely inside the `pi` subprocess.

- Streaming responses, model picker, thinking levels. With the bundled Claude Code extension loaded, choose Fable, Opus, Sonnet or Haiku under **Claude Code** in the same picker. Choosing a Pi model switches that chat back; `/cc` remains available as a shortcut. Claude Code still needs its own sign-in.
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

```
Browser (vanilla DOM, no framework)
  │  WS /api/chat       — bidirectional: init handshake, prompts ↔ pi events
  │  POST /api/upload   — multipart file upload
  │  GET  /api/file    — download a regular file the owner-level agent can read
  │  POST /api/transcribe — audio → text (Fluid Speech Pro via pi-stt-server)
  │  POST /api/tts      — text → audio (ZONOS3-Mini)
  │  GET  /api/models   — list of models with configured API keys
  │  GET  /api/sessions — list pi sessions for the server's cwd
  │  GET  /api/health   — liveness + provider list
  │  GET  /api/changelog — last N commits
  ▼
Node server (this repo) — TRANSPORT LAYER
  │  one `pi --mode rpc` subprocess per session, owned by a session registry
  │  forwards pi stdout NDJSON → browser as {type:"event", event:<line>}
  │  translates client WS messages → pi RPC commands on stdin
  │  session resume: kill child, respawn with --session <id>, replay transcript
  │  detach-on-disconnect: dropping the WS parks the child (does NOT kill it);
  │     a reconnect reattaches to the still-live session, so backgrounding the
  │     tab on Android no longer interrupts in-flight work
  ▼
pi --mode rpc subprocess (the actual coding agent)
  │  tools: bash, read, write, edit, ls, web_search, fetch_content, …
  │  writes session JSONL to ~/.pi/agent/sessions/
  │  model routing, system prompt, streaming — all inside pi
  ▼
LLM providers (Anthropic, OpenAI, Google, DeepSeek, MiniMax, …)
```

The server is just a pipe. It owns bounded WebSocket framing, subprocess lifecycle, session listing/resume (reading pi's JSONL files), and the upload/transcribe/tts HTTP endpoints. The browser never touches provider APIs. Chat credentials are owned by pi's protected `~/.pi/agent/auth.json` and are never placed in child command lines; optional tool-extension credentials may be inherited from the protected service environment.

## Source layout

```
src/
  client/                 # browser-side renderer (bundled to public/app.js)
    main.ts               # boot, send, history, event dispatcher, init handshake
    render.ts             # renderShell + message renderers + status bar
    slashes.ts            # /model, /think, /clear, /sessions, /export, ...
    voice.ts              # TTS playback (1.25× default) + MediaRecorder + file attach
    state.ts              # AppState, PromptImage map (no IndexedDB — sessions on disk)
    dom.ts                # $ / el / text helpers, uuid fallback
    ws.ts                 # WebSocket client (init, listSessions, resumeSession, ...)
    api.ts                # REST helpers (upload, transcribe, tts, models, health)
    styles.css
  server/
    index.ts              # Express bootstrap + route mounting
    chat.ts               # WS /api/chat: thin pipe to pi --mode rpc subprocess
    session-registry.ts   # detachable session registry: parks children across
                          #   WS disconnects, reattaches on reconnect, reaps idle
    pi-process.ts         # PiProcess: spawns pi, strict \n NDJSON splitter, kill with SIGTERM→SIGKILL
    session-list.ts       # listPiSessions / readPiSessionMessages (reads pi JSONL files)
    config.ts             # validated environment → ServerConfig
    paths.ts              # projectRoot (cwd-independent)
    protocol-validation.ts # runtime validation/bounds for browser WS messages
    prompt-images.ts      # bounded no-follow upload reference → pi image block
    upload-store.ts       # aggregate quota, reservations, private staging/publish
    uploads.ts            # /api/upload
    uploads-serving.ts    # safe raster preview / forced attachment delivery
    files.ts              # /api/file (no-follow regular-file download)
    transcribe.ts         # /api/transcribe (proxies to pi-stt-server daemons)
    tts.ts                # /api/tts (ZONOS3-Mini; explicit Relay engines)
    search/               # Optional semantic session search
                          #   (see "Semantic session search" below; disabled
                          #   unless explicitly enabled)
  shared/
    protocol.ts           # types shared by client and server
extensions/
  auto-title/              # pi-owned first-turn session naming
  auto-continue/           # pi-owned automatic continuation on max-token cutoff
  acb-workflows/           # pi-owned environment/orientation & web workflow commands
  codex-fast/              # pi-owned OpenAI/Codex fast-tier (/fast) toggle
  colab/                   # pi-owned Google Colab GPU runner and /colab command
  delegate/                # pi-owned background worker chats (/delegate)
  claude-delegate/         # optional Claude Code CLI passthrough (/cc)
  plan-usage/              # /usage-gpt, /usage-gemini, /usage-claude, /usage-venice and /usage-all allowance checks
  session-recovery/        # bounded post-restart continuation for active owner chats
  venice-key-pool/         # Venice API key pool rotation and /venice-keys
  venice-no-system-prompt/ # disables Venice's injected persona prompt
  voice-test/              # Relay (/relay), streaming trial (/relaytrial) & /voicetest
  antigravity-thinking/    # injects thinkingLevel for Antigravity OAuth requests
  antigravity-account-pool/ # pools Antigravity Google accounts with /gemini-accounts & failover
  openai-models/           # optional filter keeping GPT-6+ only in OpenAI picker
tests/                    # vitest, server-side + pure extension helpers + UI smoke
scripts/                  # build + setup + dev helpers
  setup.mjs               # one-time .env + ~/.pi/agent/settings.json setup
  build-client.mjs        # esbuild bundler for the client
```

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

Prompt-image input is bounded to 25 MiB per image, 20 images per prompt, and 300 MiB combined. Oversized images are rejected before upload with a reason, and oversized sets are rejected before send. The pi RPC line limit is 448 MiB: enough for about 400 MiB of base64 plus JSON overhead, while remaining below Node's maximum string length. Binary image blocks are removed from browser replay traffic. Legacy inline images also remain subject to the separate WebSocket payload limit; uploaded-file references avoid sending the image bytes through the browser WebSocket.

Chat-model providers are authenticated via `pi` itself: run `pi auth login <provider>` once and the key is stored in `~/.pi/agent/auth.json`. agentchatbox reads that file live (`getServerApiKey` in `src/server/config.ts`) both to gate the picker and to decide which providers it may spawn a `pi` child for — so logging a provider in or out of `pi` adds or removes it in the UI on the next request, with no ACB restart and no second key store to keep in sync. The spawned `pi` child reads the same `auth.json` directly; ACB does **not** re-inject the key (verified: `pi --mode rpc` authenticates from `auth.json` alone). The `*_API_KEY` env vars above are therefore only for extensions/tools that need a key ACB doesn't pass on, not for chat auth. Only providers present in `auth.json` are exposed via `/api/models`.

## Endpoints

| Method | Path                  | Purpose                                                |
|--------|-----------------------|--------------------------------------------------------|
| POST   | `/api/upload`         | Multipart file upload                                  |
| GET    | `/uploads/:filename`  | Download a previously uploaded file                    |
| POST   | `/api/transcribe`     | Audio → text (pi-stt-server daemon chain)              |
| POST   | `/api/tts`            | Text → audio (ZONOS3-Mini)                             |
| GET    | `/api/health`         | `{ status, commit, providers, whisper, tts, ttsVoice }` |
| GET    | `/api/models`         | List of available models (only configured providers)   |
| GET    | `/api/sessions`       | List pi sessions for the server's cwd (`?cwd=<path>`)  |
| GET    | `/api/sessions/:id`   | Full message transcript for a session                  |
| GET    | `/api/changelog?limit=N` | Last N git commits, for `/changelog` slash command  |
| WS     | `/api/chat`           | The main channel — see below                           |
| GET    | `/`                   | Built web UI                                           |

### WebSocket protocol (`/api/chat`)

One connection per session. The client must send `init` as its first message; the server spawns a `pi --mode rpc` child, waits for its session id via `get_state` polling, then sends `ready`. From then on, every pi event is forwarded as a JSON frame.

```ts
// client → server
{ type: "init", provider, modelId, thinkingLevel, sessionId? }  // FIRST message — spawns pi child
{ type: "prompt", text: string, images?: Array<{ url: "/uploads/<name>" }> }
{ type: "abort" }
{ type: "setModel", modelId: string, provider: string }
{ type: "setThinking", level: ThinkingLevel }
{ type: "listSessions" }
{ type: "newSession" }          // kill child, spawn fresh
{ type: "resumeSession", sessionId: string }  // kill child, respawn with --session <id>
{ type: "renameSession", name: string }

// server → client
{ type: "ready", modelId, provider, thinkingLevel, sessionId }  // child spawned, ready for prompts
{ type: "event", event: <piRpcLine> }      // every NDJSON line from pi stdout, verbatim
{ type: "sessions", sessions: SessionSummary[] }  // response to listSessions
{ type: "transcript", sessionId, messages: Message[] }  // prior transcript on resume
{ type: "error", message: string }
```

The `event` frames are whatever `pi --mode rpc` emits on stdout — the same event stream the TUI would see (`message_update` for streaming tokens, `tool_execution_start`/`end`, `agent_end`, etc.). The client's renderer handles the full `pi` event surface; unknown types are ignored.

**Session lifecycle:** `newSession` kills the current child and spawns a fresh one (no `--session`). `resumeSession` kills the current child, spawns with `--session <id>`, and replays the prior transcript (read from disk) as a `transcript` message before live events flow. The WS is NOT closed during respawn — the client gets a new `ready` when the new child comes up.

**Disconnect = detach, not kill.** When the WS drops (Android backgrounding the tab, locking the phone, a network blip), the server does **not** kill the `pi` child. The session registry parks it and keeps it running, so in-flight work is not interrupted. When the browser reconnects and sends `init` with the same `sessionId`, the server reattaches to the still-live child, replays the on-disk transcript, and — if the agent is mid-turn — replays the buffered current-turn events. Pending steering instructions are restored from pi's latest queue snapshot, including between turns and during compaction; restoring the display does not resubmit the instructions. A parked session is only reaped after it has gone idle (its turn ended) **and** stayed unattached past a grace period (`AGENTCHATBOX_IDLE_GRACE_MS`, default 5 minutes); a session mid-turn is never reaped. This is the mobile-robustness fix — it makes the agent survive a phone lock the way a `tmux` session survives closing a terminal.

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

CI runs all three, plus `npm run lint` (biome), on push to `main` and on PRs. To catch lint failures before they reach CI, enable the tracked pre-commit hook once per clone: `git config core.hooksPath .githooks`. Tests live in `tests/`. The UI smoke test (`tests/ui-smoke.test.ts`) needs a browser once per machine: `npx playwright-core install chromium-headless-shell`. The vitest config pins `UPLOADS_DIR` to a per-run temp directory and removes it afterwards, so tests never read or delete production uploads — even tests that intentionally import the upload-store singleton.

## Why a subprocess architecture?

The original prototype ran the agent in-process (Node-side Agent factory with local tools). That worked, but coupling the agent lifecycle to the web server meant:

1. **Tool dependencies leaked into the server.** Every tool (bash, web access, file ops) was server code that had to be maintained, tested, and kept compatible with the agent SDK — duplicating what `pi` already does natively.
2. **Agent crashes took down the server.** An unhandled error in the agent loop killed the whole process, including unrelated connections.

The current model is simpler: the server owns `pi --mode rpc` per live session, forwards its stdout to an attached browser, and translates validated client messages into pi RPC commands on stdin. The server is just a pipe — the actual agent logic (tools, model routing, streaming, system prompt) lives inside `pi`, where it belongs. If a child crashes, only that WS connection sees it; the server and other connections are unaffected.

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

### How it works

- User and assistant text is split into overlapping passages (128 words with
  32-word overlap), embedded locally with `all-MiniLM-L6-v2`. Tool output is
  excluded. The model downloads on first use; no API key is needed.
- SQLite (`data/search.db`) persists vectors; an in-memory cosine scan returns
  one hit per conversation, ranked by its best passage.
- Startup, completed agent runs and searches reconcile all discovered projects
  and orphaned sessions. Only changed transcripts are re-embedded; missing
  transcripts are removed. Changes during embedding are discarded rather than
  committed as current. A later reconciliation retries them.
- Results include indexing/error status. The sidebar refreshes incomplete results
  until indexing finishes. `cwd` optionally filters before ranking; omitted means
  all projects. `refresh=0` reads results without requesting another sweep.
- The first start after the passage-index upgrade rebuilds the derived index
  automatically. Original Pi transcripts are never modified.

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
