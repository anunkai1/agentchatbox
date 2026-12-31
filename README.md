# agentchatbox

<p align="center">
	<img src="assets/brand/logo-square.png" alt="agentchatbox — ACB" width="160" />
</p>

AgentChatBox (ACB) is a web interface for the [Pi coding agent](https://pi.dev). Start a chat in a project, choose a model, attach files and follow the agent's work. **Closing the tab disconnects the browser, not the agent.** Reopen the chat from the sidebar or its `/s/<session-id>` link to continue.

> **Trust boundary:** Pi can run commands and access files as the server's OS user. A project folder is not a sandbox. The bundled Claude Code integration runs with `--dangerously-skip-permissions` when used, so do not expect approval prompts. Untrusted files and websites can influence a full-access agent. Only grant access to someone you trust with that account.

## Run locally

Install Node.js 22.19 or later (CI uses 24), npm and the `pi` CLI on your `PATH`. Use the same account for Pi and ACB. Replace `openai` below with your provider.

```bash
git clone https://github.com/anunkai1/agentchatbox
cd agentchatbox
npm install
npm run setup
pi auth login openai
npm run dev
```

Open <http://127.0.0.1:3000>. The server serves the client; both rebuild in watch mode. `setup` creates `.env` if absent and registers the [portable extensions](extensions/manifest.json) in your **user-wide** Pi settings. It doesn't install external services or enable the Server2-only packages.

## Environment

See [`.env.example`](.env.example) for server settings, limits and optional services. Keep `.env` private. For a different local port, change `PORT` and leave `AGENTCHATBOX_ALLOWED_ORIGINS` unset. If an older `.env` pins port 3000, remove that override or update it too.

Pi manages chat credentials in `~/.pi/agent/auth.json`. ACB checks sign-in on each model-list request and before spawning a chat. The catalogue itself comes from Pi at startup and refreshes every six hours. Signing out removes access on the next check; a newly available model may need a successful refresh followed by a page reload. Tool API keys in `.env` don't enable chat providers.

## Production build

```bash
npm run build
npm start
```

`npm start` runs the compiled server. **It does not set production mode or authenticate users.** Before exposing it over a network:

1. Keep ACB on loopback behind a TLS reverse proxy that authenticates users, preferably with MFA. Protect all routes, including uploads and the `/api/chat` WebSocket upgrade. Don't expose `/api/internal/`.
2. Set `NODE_ENV=production`, `AGENTCHATBOX_PROXY_TOKEN_FILE` and the exact browser origin in `AGENTCHATBOX_ALLOWED_ORIGINS` as described in [`.env.example`](.env.example). Production startup fails without a proxy token by default.
3. Have the proxy **overwrite** `X-ACB-Proxy-Token` on HTTP and WebSocket requests with the same private token. This authenticates the proxy, not the user. Never send the token to the browser.
4. Verify that anonymous visitors can't reach chat, then sign in and test a streaming reply, an upload and a reconnect. Direct loopback `GET`/`HEAD` probes of `/api/health` and `/api/agent-status` intentionally don't require the token.

## Using ACB

- **Chats:** type during a turn to steer after the current tool calls. Copy a chat link with `/link`. It doesn't grant access. On reconnect, the client restores the transcript and pending steering without resending instructions.
- **Models:** switch models and thinking levels mid-chat. Hiding a model only changes this browser's picker. OpenAI Fast requests priority processing, not a guaranteed speed. Claude Code requires its own sign-in; choose it in the picker or use `/cc`. Choosing a Pi model switches back.
- **Workflows:** `/research` (alias `/websearch`) and `/codesearch` need Pi's `web_search` tool; `/fetch` needs `fetch_content`. Setup registers the commands, not the tools. Install and configure a provider such as `pi-web-access` separately. Optional media extensions provide `/imagemodel`, `/videomodel` and `/videogen`.

### Drafts and attachments

Draft text stays in this browser: per tab before a chat has an ID, then in local storage per chat. It's not encrypted by ACB or synced across devices. Tabs can overwrite each other's drafts. Restoring text doesn't send it, but voice auto-submit can send the composer after transcription.

Wait for file transfers and voice notes before switching chats. Failed switches keep the previous chat; successful switches clear unsent attachments. Uploads can be cancelled or retried, but **don't resume after a reload**. Keep the tab open until they're ready. Images retain their original files and selection order, subject to [prompt limits](src/shared/limits.ts). Use `npm run uploads:report` before storage maintenance.

## Conversation history

Pi saves conversations as JSONL. Pinned chats come first, then recent message activity, not file modification time. Replay distinguishes earlier branches from the current one and warns when it can't verify the branch. Manual titles override automatic ones. Close the live session before clearing a custom name.

[Delegated workers](extensions/delegate/README.md) appear under their parent, even across projects. The displayed folder is where the worker runs and loads instructions. Pinning a worker keeps it first within its family. Deleting the parent leaves the worker in its own project. Recorded status isn't proof of live activity.

When a chat's compaction summary passes 48,000 characters, a card above the composer offers a fresh chat with a checked handover, a shorter summary, or carrying on. Type `/summary` to open it any time. Shortening never changes the saved chat.

A saved transcript doesn't guarantee interrupted work will run again. See [normal-chat restart recovery](extensions/session-recovery/README.md) for eligible requests and controls on deployments with recovery enabled.

## Semantic session search (optional)

Set `AGENTCHATBOX_SEARCH_ENABLED=1` and restart. The sidebar can then find chats by meaning. The local model downloads on first use. The index contains user and assistant text, not tool output; protect it like the transcripts. Rebuilding it doesn't modify Pi sessions.

Check `/api/health` for `search: true`. If the optional packages were omitted or failed to install, check `npm ls better-sqlite3 @huggingface/transformers` and reinstall with `npm install --include=optional`. Disabling search hides the box and returns 404 from the search endpoint, but leaves the index on disk.

## Voice

Chat works without speech services. With local transcription and ZONOS3-Mini configured, the header voice button cycles through **Off** (review transcribed text), **V** (auto-submit) and **V+** (auto-submit and speak completed replies in the visible tab). This setting applies across chats and tabs. Spoken rewrites use [pi-voice-reply](https://github.com/anunkai1/pi-voice-reply); deploy compatible versions together.

Retry a failed transcription before dismissing the notice, switching chats or reloading. Audio isn't saved in browser storage. Voice notes over five minutes are rejected.

With the optional voice-test package:

- [Relay](extensions/voice-test/RELAY.md) (`R` or `/relay`) has normal owner-level tools. Interrupting speech **doesn't stop work**. [Streaming trial](extensions/voice-test/RELAY.md#isolated-streaming-trial) uses an independent session.
- [Omni Assistant](extensions/voice-test/OMNI.md) (**+ → Omni Assistant**, experimental) pairs local MiniCPM-o 5.5 voice (and optional live vision) with an isolated Pi work chat for real tools and workers.
- [Voice test](extensions/voice-test/README.md) (`/voicetest`) is a separate, tool-free conversation. Use headphones.

## Architecture

The [browser](src/client/) handles interaction. [Node](src/server/index.ts) handles transport, proxy authentication, uploads and speech proxies. The [session registry](src/server/session-registry.ts) owns a detachable `pi --mode rpc` process per live chat. Tools, prompts, routing and workflows belong in [Pi extensions](extensions/). Use the existing [dialog relay](src/client/extension-ui.ts) for extension settings, not a second settings API.

On `/api/chat`, send `init` and wait for `ready` before prompting. See the [wire types](src/shared/protocol.ts), [input validation](src/server/protocol-validation.ts) and [bridge tests](tests/chat.test.ts).

## Testing

```bash
npx playwright-core install chromium-headless-shell  # once per machine
npm run lint
npm run typecheck
npm test
npm run build
```

See [CI](.github/workflows/ci.yml) for the full checks. Enable the pre-commit lint hook with `git config core.hooksPath .githooks`.

## License

MIT
