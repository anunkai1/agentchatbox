/**
 * Browser smoke test: the real client bundle in headless Chromium against the
 * real server, with a fake `pi` (jq-driven bash, like chat.test.ts).
 *
 * Covers the flows that server-only tests cannot see: send and render a reply,
 * keep sending after the WebSocket drops (the "Reconnect leaves the tab unable
 * to send" class of bug), and open a stored session from its /s/<id> link.
 *
 * The client is bundled in memory and served through Playwright routes, so the
 * test never rewrites the live public/ directory. Needs a browser once per
 * machine: `npx playwright-core install chromium-headless-shell`.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import {
	type Browser,
	chromium,
	type Page,
	type Route,
	type WebSocketRoute,
} from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { longSummaryCard } from "../extensions/fast-compaction/long-summary.js";

const root = resolve(import.meta.dirname, "..");
const SEEDED_ID = "seeded-session-001";
const SEEDED_IMAGE = "0f8e2a6c-1b3d-4e5f-8a9b-0c1d2e3f4a5b.png";
const MODELS = Array.from({ length: 12 }, (_, i) => ({
	id: i === 0 ? "glm-5.2" : `model-${i + 1}`,
	provider: "zai",
	name: `Model ${i + 1}`,
	reasoning: true,
}));
// A 1x1 PNG, so the served upload passes the server's magic-byte check.
const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

// Answers each prompt with "reply N"; resumes whatever --session it is given.
const FAKE_PI = `#!/usr/bin/env bash
session="live-session-001"
while [ $# -gt 0 ]; do
  if [ "$1" = "--session" ]; then session="$2"; shift; fi
  shift
done
n=0
streaming=0
while IFS= read -r line; do
  type="$(echo "$line" | jq -r '.type // ""')"
  if [[ "$type" == "prompt" ]]; then
    printf '%s\\n' "$line" >> "$ACB_TEST_PROMPT_LOG"
  fi
  case "$type" in
    "get_state")
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"get_state\\",\\"success\\":true,\\"data\\":{\\"sessionId\\":\\"$session\\",\\"messageCount\\":0}}"
      ;;
    "get_available_models")
      echo '${JSON.stringify({ type: "response", command: "get_available_models", success: true, data: { models: MODELS } })}'
      ;;
    "prompt")
      raw_text="$(echo "$line" | jq -r '.message // ""')"
      if [[ "$raw_text" == '/voice-last '* ]]; then
        echo "$line" | jq -c '{type:"response",command:"prompt",success:true,id:.id,data:{disposition:"handled"}}'
        continue
      fi
      behavior="$(echo "$line" | jq -r '.streamingBehavior // ""')"
      if [ "$raw_text" = "__stream__" ]; then
        streaming=1
        echo "$line" | jq -c '{type:"response",command:"prompt",success:true,id:.id,data:{disposition:"started"}}'
        echo '{"type":"agent_start"}'
        continue
      fi
      if [ "$streaming" = "1" ] && [ "$behavior" = "steer" ]; then
        echo "$line" | jq -c '{type:"response",command:"prompt",success:true,id:.id,data:{disposition:"queued"}}'
        continue
      fi
      n=$((n + 1))
      text="$(echo "$line" | jq -c '.message // ""')"
      user="{\\"role\\":\\"user\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":$text}],\\"timestamp\\":1}"
      reply="{\\"role\\":\\"assistant\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"reply $n\\"}],\\"api\\":\\"anthropic-messages\\",\\"provider\\":\\"zai\\",\\"model\\":\\"test\\",\\"stopReason\\":\\"stop\\",\\"timestamp\\":2}"
      echo "$line" | jq -c '{type:"response",command:"prompt",success:true,id:.id,data:{disposition:"started"}}'
      echo '{"type":"agent_start"}'
      echo '{"type":"turn_start"}'
      echo "{\\"type\\":\\"message_start\\",\\"message\\":$user}"
      echo "{\\"type\\":\\"message_end\\",\\"message\\":$user}"
      echo "{\\"type\\":\\"message_start\\",\\"message\\":$reply}"
      echo "{\\"type\\":\\"message_update\\",\\"message\\":$reply}"
      echo "{\\"type\\":\\"message_end\\",\\"message\\":$reply}"
      echo "{\\"type\\":\\"extension_ui_request\\",\\"method\\":\\"setStatus\\",\\"statusKey\\":\\"assistant-entry\\",\\"statusText\\":\\"reply-$n\\"}"
      echo "{\\"type\\":\\"turn_end\\",\\"message\\":$reply,\\"toolResults\\":[]}"
      echo "{\\"type\\":\\"agent_end\\",\\"messages\\":[$reply],\\"willRetry\\":false}"
      ;;
    "abort")
      streaming=0
      echo '{"type":"agent_end","messages":[],"willRetry":false}'
      echo '{"type":"response","command":"abort","success":true}'
      ;;
    "set_model")
      echo "$line" | jq -c '{type:"response",command:"set_model",success:true,data:{provider:.provider,id:.modelId}}'
      ;;
    "") ;;
    *)
      echo "{\\"type\\":\\"response\\",\\"command\\":\\"$type\\",\\"success\\":true}"
      ;;
  esac
done
`;

let tmp: string;
let server: ChildProcess | null = null;
let serverLog = "";
let browser: Browser | null = null;
let base: string;
let client: { html: string; js: string; css: string };

function zonosSpeechFixture(text: string, samples = 8820) {
	const frame = (type: number, payload: Buffer) => {
		const header = Buffer.alloc(5);
		header[0] = type;
		header.writeUInt32LE(payload.length, 1);
		return Buffer.concat([header, payload]);
	};
	const tokens = text.split(" ");
	const step = Math.floor(samples / tokens.length);
	const words = tokens.map((word, i) => ({
		text: word,
		whitespace: i < tokens.length - 1 ? " " : "",
		startSample: i * step,
		endSample: (i + 1) * step,
	}));
	const meta = {
		alignment: "zonos3-probe-v1",
		sampleRate: 44100,
		submittedText: text,
		text,
		startSample: 0,
		endSample: samples,
		alignmentComplete: true,
		unalignedTokens: [],
		words,
	};
	return {
		headers: { "X-Zonos-Alignment": "zonos3-probe-v1" },
		body: Buffer.concat([
			frame(2, Buffer.from(JSON.stringify(meta))),
			frame(1, Buffer.alloc(samples * 2)),
			frame(0, Buffer.alloc(0)),
		]),
	};
}

// Keep the existing speech fixtures while exercising the new single-socket
// view-open protocol. The initial socket belongs to the source chat; subsequent
// view changes are asserted non-destructive and handed to each fixture's setup.
async function relayChatFixture(
	page: Page,
	configure: (ws: Pick<WebSocketRoute, "send" | "onMessage">) => void,
	allowReconnect = false,
	initial?: { sessionId?: string; messages?: Array<{ role: string; content: string | unknown[] }> },
): Promise<void> {
	let connections = 0;
	const initialSessionId = initial?.sessionId ?? "relay-source-chat";
	await page.routeWebSocket(/\/api\/chat$/, (socket) => {
		connections++;
		if (!allowReconnect) expect(connections).toBe(1); // Reopening the drawer reuses one socket.
		let userStarted = false;
		let sessionId = initialSessionId;
		let freshViews = 0;
		let freshView = false;
		configure({
			send(data) {
				const wire = JSON.parse(String(data));
				if (wire.type === "ready") {
					if (freshView && freshViews > 1) wire.sessionId += `-fresh-${freshViews}`;
					sessionId = wire.sessionId;
				}
				if (wire.type === "transcript") wire.sessionId ??= sessionId;
				if (wire.type === "ready")
					Object.assign(wire, {
						provider: "venice",
						modelId: "deepseek-v4-1-flash-1017",
						thinkingLevel: "off",
					});
				for (const saved of wire.messages ?? []) {
					if (typeof saved.content === "string" && ["user", "assistant"].includes(saved.role))
						saved.content = [{ type: "text", text: saved.content }];
				}
				const message = wire.event?.message;
				if (message && ["user", "assistant"].includes(message.role)) {
					if (typeof message.content === "string")
						message.content = [{ type: "text", text: message.content }];
					else message.content ??= [];
					if (wire.event.type === "message_start" && message.role === "user") userStarted = true;
					if (wire.event.type === "message_end" && message.role === "user") {
						if (!userStarted)
							socket.send(
								JSON.stringify({ type: "event", event: { type: "message_start", message } }),
							);
						userStarted = false;
					}
				}
				socket.send(JSON.stringify(wire));
			},
			onMessage(listener) {
				socket.onMessage((raw) => {
					const message = JSON.parse(String(raw));
					if (message.type === "prompt" && message.requestId) {
						socket.send(
							JSON.stringify({ type: "sendResult", requestId: message.requestId, accepted: true }),
						);
					}
					if (message.type === "init") {
						socket.send(
							JSON.stringify({
								type: "ready",
								sessionId: initialSessionId,
								provider: "zai",
								modelId: "glm-5.2",
								thinkingLevel: "off",
							}),
						);
						if (initial?.messages) {
							socket.send(
								JSON.stringify({
									type: "transcript",
									sessionId: initialSessionId,
									messages: initial.messages.map((saved) =>
										typeof saved.content === "string" && ["user", "assistant"].includes(saved.role)
											? { ...saved, content: [{ type: "text", text: saved.content }] }
											: saved,
									),
								}),
							);
						}
					} else if (message.type === "newSession" || message.type === "resumeSession") {
						expect(message.preservePrevious).toBe(true);
						freshView = message.type === "newSession";
						if (freshView) freshViews++;
						listener(
							JSON.stringify({
								type: "init",
								...(message.sessionId ? { sessionId: message.sessionId } : {}),
							}),
						);
					} else listener(raw);
				});
			},
		});
	});
	await page.reload();
	await expect.poll(() => new URL(page.url()).pathname).toBe(`/s/${initialSessionId}`);
}

async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
	const { port } = probe.address() as { port: number };
	await new Promise((done) => probe.close(done));
	return port;
}

async function bundleClient(vadAlias?: string): Promise<{ html: string; js: string; css: string }> {
	const out = await build({
		entryPoints: [join(root, "src/client/main.ts")],
		bundle: true,
		format: "esm",
		target: ["es2022"],
		platform: "browser",
		write: false,
		define: { "process.env.NODE_ENV": '"production"' },
		alias: vadAlias ? { "@ricky0123/vad-web": vadAlias } : undefined,
		logLevel: "silent",
	});
	return {
		html: readFileSync(join(root, "index.html"), "utf8"),
		js: out.outputFiles[0].text,
		css: readFileSync(join(root, "src/client/styles.css"), "utf8"),
	};
}

/** Serve the in-memory client for page loads; API and WS go to the server. */
async function openPage(
	path: string,
	script = client.js,
): Promise<{ page: Page; sockets: WebSocketRoute[] }> {
	if (!browser) throw new Error("browser not started");
	const page = await browser.newPage();
	const sockets: WebSocketRoute[] = [];
	page.on("console", (msg) => {
		serverLog += `[browser ${msg.type()}] ${msg.text()}\n`;
	});
	page.on("pageerror", (error) => {
		serverLog += `[browser error] ${error.message}\n`;
	});
	await page.routeWebSocket(/\/api\/chat$/, (ws) => {
		ws.connectToServer();
		sockets.push(ws);
	});
	await page.route(
		(url) =>
			url.origin === base &&
			!url.pathname.startsWith("/api/") &&
			!url.pathname.startsWith("/uploads/"),
		(route) => {
			const { pathname } = new URL(route.request().url());
			if (pathname === "/app.js") {
				return route.fulfill({ body: script, contentType: "text/javascript" });
			}
			if (pathname === "/styles.css") {
				return route.fulfill({ body: client.css, contentType: "text/css" });
			}
			if (pathname.startsWith("/voice-vad/")) {
				const name = pathname.split("/").at(-1)!;
				const allowed = [
					"silero_vad_v5.onnx",
					"vad.worklet.bundle.min.js",
					"ort-wasm-simd-threaded.mjs",
					"ort-wasm-simd-threaded.wasm",
				];
				if (!allowed.includes(name)) return route.fulfill({ status: 404, body: "" });
				const pkg = name.startsWith("ort-") ? "onnxruntime-web" : "@ricky0123/vad-web";
				return route.fulfill({
					body: readFileSync(join(root, "node_modules", pkg, "dist", name)),
					contentType: name.endsWith(".wasm")
						? "application/wasm"
						: name.endsWith(".onnx")
							? "application/octet-stream"
							: "text/javascript",
				});
			}
			if (pathname === "/" || pathname.startsWith("/s/")) {
				return route.fulfill({
					body: client.html,
					contentType: "text/html",
					headers: { "Content-Security-Policy": "script-src 'self' 'wasm-unsafe-eval'" },
				});
			}
			return route.fulfill({ status: 404, body: "" });
		},
	);
	await page.goto(`${base}${path}`);
	return { page, sockets };
}

async function mockMicrophone(page: Page): Promise<void> {
	await page.evaluate(() => {
		Object.defineProperty(navigator, "mediaDevices", {
			configurable: true,
			value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
		});
		Object.defineProperty(window, "AudioContext", {
			configurable: true,
			value: class {
				constructor() {
					throw new Error("no audio monitor in test");
				}
			},
		});
		Object.defineProperty(window, "MediaRecorder", {
			configurable: true,
			value: class {
				state = "inactive";
				ondataavailable?: (event: { data: Blob }) => void;
				onstop?: () => void;
				start() {
					this.state = "recording";
				}
				stop() {
					this.state = "inactive";
					this.ondataavailable?.({ data: new Blob(["saved-audio-marker"]) });
					this.onstop?.();
				}
			},
		});
	});
}

async function send(page: Page, text: string): Promise<void> {
	await page.locator("#input").fill(text);
	await page.locator("#send-btn").click();
}

async function openRelayMenu(page: Page, clickOptions?: { modifiers?: ["Shift"] }): Promise<void> {
	await page.locator("#attach-btn").click();
	await page.locator("#plus-menu-relay").click(clickOptions);
}

const messages = (page: Page) => page.locator(".messages");

function lastPrompt(): {
	type: string;
	message: string;
	images?: unknown[];
	streamingBehavior?: string;
} {
	return JSON.parse(readFileSync(join(tmp, "prompts.jsonl"), "utf8").trim().split("\n").at(-1)!);
}

beforeAll(async () => {
	tmp = mkdtempSync(join(tmpdir(), "acb-ui-"));
	const piCwd = join(tmp, "cwd");
	const sessions = join(tmp, "sessions");
	mkdirSync(piCwd);
	const sessionDir = join(sessions, `--${piCwd.slice(1).replace(/\//g, "-")}--`);
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, `2026-01-01T00-00-00-000Z_${SEEDED_ID}.jsonl`),
		[
			{
				type: "session",
				version: 3,
				id: SEEDED_ID,
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: piCwd,
			},
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "user",
					content: [
						{
							type: "text",
							text: `![image: photo.png](upload:${SEEDED_IMAGE})\nstored question`,
						},
					],
					timestamp: 1,
				},
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "stored answer" }],
					provider: "zai",
					model: "test",
					stopReason: "stop",
					timestamp: 2,
				},
			},
		]
			.map((line) => JSON.stringify(line))
			.join("\n")
			.concat("\n"),
	);
	mkdirSync(join(tmp, "uploads"));
	writeFileSync(join(tmp, "uploads", SEEDED_IMAGE), PNG_1X1);
	const fakePi = join(tmp, "pi");
	writeFileSync(fakePi, FAKE_PI, { mode: 0o755 });
	const authFile = join(tmp, "auth.json");
	writeFileSync(authFile, JSON.stringify({ zai: { key: "test-dummy" } }));

	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	const [bundled] = await Promise.all([bundleClient()]);
	client = bundled;
	server = spawn(join(root, "node_modules/.bin/tsx"), [join(root, "src/server/index.ts")], {
		cwd: tmp,
		env: {
			PATH: process.env.PATH,
			HOME: tmp,
			NODE_ENV: "test",
			HOST: "127.0.0.1",
			PORT: String(port),
			PI_BIN: fakePi,
			ACB_TEST_PROMPT_LOG: join(tmp, "prompts.jsonl"),
			PI_CWD: piCwd,
			PI_CODING_AGENT_SESSION_DIR: sessions,
			UPLOADS_DIR: join(tmp, "uploads"),
			AGENTCHATBOX_PI_AUTH_FILE: authFile,
			AGENTCHATBOX_PROJECTS_FILE: join(tmp, "projects.json"),
			AGENTCHATBOX_PINS_FILE: join(tmp, "pins.json"),
			AGENTCHATBOX_PI_SETTINGS_FILE: join(tmp, "settings.json"),
			AGENTCHATBOX_SESSION_CACHE_FILE: join(tmp, "session-cache.json"),
			// Tests intercept speech requests on the browser side. Never let the
			// fixture server fall through to this machine's running voice services.
			STT_PRIMARY_URL: "http://127.0.0.1:1",
			ZONOS_RELAY_TTS_URL: "http://127.0.0.1:1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	server.stdout?.on("data", (chunk) => {
		serverLog += chunk;
	});
	server.stderr?.on("data", (chunk) => {
		serverLog += chunk;
	});
	const deadline = Date.now() + 15_000;
	for (;;) {
		try {
			if ((await fetch(`${base}/api/health`)).ok) break;
		} catch {
			/* not listening yet */
		}
		if (server.exitCode !== null || Date.now() > deadline) {
			throw new Error(`test server did not start:\n${serverLog}`);
		}
		await new Promise((done) => setTimeout(done, 100));
	}
	// Route-fulfilled pages have no address space, so Chromium's Local Network
	// Access checks would treat them as public and block the loopback socket.
	browser = await chromium.launch({
		args: [
			"--disable-features=LocalNetworkAccessChecks",
			// Keep Chromium's implicit loopback bypass for the fixture server.
			"--proxy-server=http://127.0.0.1:1",
		],
	});
}, 60_000);

afterAll(async () => {
	await browser?.close();
	if (server && server.exitCode === null) {
		const exited = new Promise((done) => server?.once("exit", done));
		server.kill("SIGTERM");
		await exited;
	}
	if (tmp) rmSync(tmp, { recursive: true, force: true });
});

beforeEach((ctx) => {
	ctx.onTestFailed(() => {
		console.error(`server log:\n${serverLog.slice(-4000)}`);
	});
});

describe("browser smoke", { timeout: 30_000 }, () => {
	it("renders the header without Claude Code or GPT buttons", async () => {
		const { page } = await openPage("/");
		try {
			await page.locator("#header-voice").waitFor();
			expect(await page.locator("#cc-toggle, .header-cc, #fast-mode, .header-fast").count()).toBe(
				0,
			);
			expect(await page.locator("#model-picker").isVisible()).toBe(true);
			expect(
				await page.getByRole("button", { name: "Open settings", exact: true }).isVisible(),
			).toBe(true);
		} finally {
			await page.close();
		}
	});

	it("sends a prompt when crypto.randomUUID is unavailable as on plain HTTP", async () => {
		const { page } = await openPage(
			"/",
			`Object.defineProperty(crypto, "randomUUID", { value: undefined });\n${client.js}`,
		);
		try {
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/live-session-001");
			await send(page, "plain HTTP fallback");
			await expect.poll(() => messages(page).innerText()).toContain("reply 1");
			expect(lastPrompt()).toMatchObject({ message: "plain HTTP fallback" });
		} finally {
			await page.close();
		}
	});

	it.each([
		["normally", null],
		["when another tab replaces the unbound key", "Another tab's draft"],
	])("binds a draft typed while a new session connects %s", async (_case, replacement) => {
		const { page } = await openPage("/");
		let socket: WebSocketRoute | undefined;
		const prompts: string[] = [];
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "prompt") {
					prompts.push(message.text);
					ws.send(
						JSON.stringify({ type: "sendResult", requestId: message.requestId, accepted: true }),
					);
				}
			});
		});
		try {
			await page.goto(`${base}/`);
			await expect.poll(() => Boolean(socket)).toBe(true);
			await page.locator("#input").fill("Written before ready");
			expect(await page.evaluate(() => sessionStorage.getItem("acb-draft-v1:new"))).toBe(
				"Written before ready",
			);
			if (replacement) {
				await page.evaluate((text) => localStorage.setItem("acb-draft-v1:new", text), replacement);
			}
			socket!.send(
				JSON.stringify({
					type: "ready",
					sessionId: "new-draft-session",
					provider: "zai",
					modelId: "glm-5.2",
					thinkingLevel: "off",
				}),
			);
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/new-draft-session");
			expect(await page.locator("#input").inputValue()).toBe("Written before ready");
			expect(
				await page.evaluate(() => localStorage.getItem("acb-draft-v1:new-draft-session")),
			).toBe("Written before ready");
			expect(await page.evaluate(() => localStorage.getItem("acb-draft-v1:new"))).toBe(replacement);
			expect(await page.evaluate(() => sessionStorage.getItem("acb-draft-v1:new"))).toBeNull();
			// Transcript replay rebuilds the composer; the bound draft must survive it.
			socket!.send(
				JSON.stringify({
					type: "transcript",
					sessionId: "new-draft-session",
					messages: [
						{ role: "user", content: [{ type: "text", text: "Earlier message" }], timestamp: 1 },
					],
				}),
			);
			await expect.poll(() => messages(page).innerText()).toContain("Earlier message");
			expect(await page.locator("#input").inputValue()).toBe("Written before ready");
			await page.locator("#send-btn").click();
			await expect.poll(() => prompts).toEqual(["Written before ready"]);
			await expect
				.poll(() => page.evaluate(() => localStorage.getItem("acb-draft-v1:new-draft-session")))
				.toBeNull();
			expect(await page.evaluate(() => localStorage.getItem("acb-draft-v1:new"))).toBe(replacement);
		} finally {
			await page.close();
		}
	});

	it("keeps the text and attachment when a move rejects an unconfirmed send", async () => {
		const { page } = await openPage("/");
		let socket: WebSocketRoute | undefined;
		const sent: Array<{ requestId: string; text: string }> = [];
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init")
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: "ack-draft-session",
							provider: "zai",
							modelId: "glm-5.2",
							thinkingLevel: "off",
						}),
					);
				if (message.type === "prompt") sent.push(message);
			});
		});
		try {
			await page.goto(`${base}/`);
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/ack-draft-session");
			await page.locator("#input").fill("Keep this draft");
			await page.locator("#file-input").setInputFiles({
				name: "keep.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("content"),
			});
			await page.getByRole("button", { name: "Remove keep.txt", exact: true }).waitFor();
			await page.locator("#send-btn").click();
			await expect.poll(() => sent.length).toBe(1);
			expect(await page.locator("#input").inputValue()).toBe("Keep this draft");
			expect(await page.locator("#input").isDisabled()).toBe(true);
			expect(
				await page.evaluate(() => localStorage.getItem("acb-draft-v1:ack-draft-session")),
			).toBe("Keep this draft");
			socket!.send(
				JSON.stringify({
					type: "sendResult",
					requestId: sent[0].requestId,
					accepted: false,
					message: "session is switching",
				}),
			);
			await expect.poll(() => page.locator("#input").isDisabled()).toBe(false);
			expect(await page.locator("#input").inputValue()).toBe("Keep this draft");
			expect(await page.getByRole("button", { name: "Remove keep.txt", exact: true }).count()).toBe(
				1,
			);
			socket!.send(JSON.stringify({ type: "sessionMoving", sessionId: "ack-draft-session" }));
			await expect.poll(() => page.locator("#input").isDisabled()).toBe(true);
			expect(await page.locator("#input").inputValue()).toBe("Keep this draft");
			socket!.send(
				JSON.stringify({
					type: "ready",
					sessionId: "ack-draft-session",
					provider: "zai",
					modelId: "glm-5.2",
					thinkingLevel: "off",
				}),
			);
			await expect.poll(() => page.locator("#input").isDisabled()).toBe(false);
			expect(await page.getByRole("button", { name: "Remove keep.txt", exact: true }).count()).toBe(
				1,
			);
			await page.locator("#send-btn").click();
			await expect.poll(() => sent.length).toBe(2);
			expect(sent[1].text).toContain("[file: keep.txt]");
			socket!.send(
				JSON.stringify({ type: "sendResult", requestId: sent[1].requestId, accepted: true }),
			);
			await expect.poll(() => page.locator("#input").inputValue()).toBe("");
			expect(await page.locator("#attachment-previews .attachment-preview").count()).toBe(0);
			socket!.send(JSON.stringify({ type: "event", event: { type: "agent_start" } }));
			await expect
				.poll(() => page.locator("#send-btn").getAttribute("aria-label"))
				.toBe("Queue instruction");
			await page.locator("#input").fill("Change direction");
			await page.locator("#send-btn").click();
			await expect.poll(() => sent.length).toBe(3);
			socket!.send(
				JSON.stringify({
					type: "event",
					event: { type: "queue_update", steering: ["Change direction"] },
				}),
			);
			socket!.send(
				JSON.stringify({ type: "sendResult", requestId: sent[2].requestId, accepted: true }),
			);
			await expect.poll(() => page.locator(".row-steer").count()).toBe(1);
			expect(await page.locator("#status-dynamic").innerText()).toContain("1 queued");
			await page.locator("#input").fill("Possibly delivered");
			await page.locator("#send-btn").click();
			await expect.poll(() => sent.length).toBe(4);
			await socket!.close({ code: 1001, reason: "lost acknowledgement" });
			await expect.poll(() => page.locator("#input").isDisabled()).toBe(false);
			expect(await page.locator("#input").inputValue()).toBe("Possibly delivered");
			await expect
				.poll(() => page.locator("body").innerText())
				.toContain("check the chat before retrying");
			expect(sent).toHaveLength(4);
		} finally {
			await page.close();
		}
	});

	it("does not move an unbound new-chat draft into an existing conversation", async () => {
		const { page } = await openPage("/");
		try {
			await page.evaluate(() => {
				localStorage.setItem("acb-draft-v1:new", "Unbound draft");
				sessionStorage.setItem("acb-draft-v1:new", "This tab's unbound draft");
			});
			await page.goto(`${base}/s/${SEEDED_ID}`);
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			expect(await page.locator("#input").inputValue()).toBe("");
			expect(await page.evaluate(() => localStorage.getItem("acb-draft-v1:new"))).toBe(
				"Unbound draft",
			);
			expect(
				await page.evaluate((id) => localStorage.getItem(`acb-draft-v1:${id}`), SEEDED_ID),
			).toBeNull();
			await page.locator("#input").fill("This session's own draft");
			await page.reload();
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			expect(await page.locator("#input").inputValue()).toBe("This session's own draft");
			expect(await page.evaluate(() => localStorage.getItem("acb-draft-v1:new"))).toBe(
				"Unbound draft",
			);
			expect(await page.evaluate(() => sessionStorage.getItem("acb-draft-v1:new"))).toBe(
				"This tab's unbound draft",
			);
			await page.locator(".new-chat-btn").click();
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/live-session-001");
			expect(await page.locator("#input").inputValue()).toBe("This tab's unbound draft");
			expect(
				await page.evaluate((id) => localStorage.getItem(`acb-draft-v1:${id}`), SEEDED_ID),
			).toBe("This session's own draft");
			expect(await page.evaluate(() => sessionStorage.getItem("acb-draft-v1:new"))).toBeNull();
		} finally {
			await page.close();
		}
	});

	it("does not let another chat's replay change the session selected on reconnect", async () => {
		const { page } = await openPage("/");
		const inits: string[] = [];
		let socket: WebSocketRoute | undefined;
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type !== "init") return;
				inits.push(message.sessionId);
				socket = ws;
				ws.send(
					JSON.stringify({
						type: "ready",
						sessionId: SEEDED_ID,
						provider: "zai",
						modelId: "glm-5.2",
						thinkingLevel: "off",
					}),
				);
			});
		});
		try {
			await page.goto(`${base}/s/${SEEDED_ID}`);
			await expect.poll(() => inits).toEqual([SEEDED_ID]);
			const replay = (sessionId: string, text: string) =>
				socket!.send(
					JSON.stringify({
						type: "transcript",
						sessionId,
						messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }],
					}),
				);
			replay(SEEDED_ID, "Correct chat history");
			await expect.poll(() => messages(page).innerText()).toContain("Correct chat history");
			await page.locator("#input").fill("Keep this draft in this chat");
			replay("unrelated-session", "Wrong chat history");
			await socket!.close({ code: 1001 });
			await expect.poll(() => inits).toEqual([SEEDED_ID, SEEDED_ID]);
			expect(await messages(page).innerText()).toContain("Correct chat history");
			expect(await messages(page).innerText()).not.toContain("Wrong chat history");
			expect(await page.locator("#input").inputValue()).toBe("Keep this draft in this chat");
			expect(new URL(page.url()).pathname).toBe(`/s/${SEEDED_ID}`);
		} finally {
			await page.close();
		}
	});

	it("reconnects once to recover a streamed reply whose start it never saw", async () => {
		const { page } = await openPage("/");
		const inits: string[] = [];
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type !== "init") return;
				inits.push(message.sessionId);
				const send = (frame: unknown) => ws.send(JSON.stringify(frame));
				send({
					type: "ready",
					sessionId: SEEDED_ID,
					provider: "zai",
					modelId: "glm-5.2",
					thinkingLevel: "off",
					isStreaming: true,
				});
				const reply =
					inits.length === 1
						? []
						: [
								{
									role: "assistant",
									content: [{ type: "text", text: "Recovered full reply" }],
									timestamp: 9,
								},
							];
				send({
					type: "transcript",
					sessionId: SEEDED_ID,
					messages: [
						{ role: "user", content: [{ type: "text", text: "stored question" }], timestamp: 1 },
						...reply,
					],
				});
				// A fragment with no message_start before it, as a lossy replay would send.
				send({
					type: "event",
					event: {
						type: "message_update",
						assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "orphan" },
					},
				});
			});
		});
		try {
			await page.goto(`${base}/s/${SEEDED_ID}`);
			await expect.poll(() => inits).toEqual([SEEDED_ID, SEEDED_ID]);
			await expect.poll(() => messages(page).innerText()).toContain("Recovered full reply");
			// The second socket's orphan fragment must not start a reconnect loop.
			await page.waitForTimeout(1500);
			expect(inits).toHaveLength(2);
			expect(await messages(page).innerText()).not.toContain("orphan");
		} finally {
			await page.close();
		}
	});

	it("opens an ask link as a new-session draft without submitting it", async () => {
		const question = "Tell me more about this";
		const { page } = await openPage(`/?ask=${encodeURIComponent(question)}`);
		try {
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/live-session-001");
			expect(await page.locator("#input").inputValue()).toBe(question);
			expect(await page.locator(".row-user").count()).toBe(0);
			expect(await page.evaluate(() => localStorage.getItem("acb-draft-v1:new"))).toBeNull();
			expect(await page.evaluate(() => localStorage.getItem("acb-draft-v1:live-session-001"))).toBe(
				question,
			);
		} finally {
			await page.close();
		}
	});

	it("keeps new-tab drafts private to each tab and restores an unbound draft after reload", async () => {
		const context = await browser!.newContext();
		const first = await context.newPage();
		const second = await context.newPage();
		let firstSocket: WebSocketRoute | undefined;
		let secondSocket: WebSocketRoute | undefined;
		await context.route(
			(url) => url.origin === base && !url.pathname.startsWith("/api/"),
			(route) => {
				const pathname = new URL(route.request().url()).pathname;
				if (pathname === "/app.js")
					return route.fulfill({ body: client.js, contentType: "text/javascript" });
				if (pathname === "/styles.css")
					return route.fulfill({ body: client.css, contentType: "text/css" });
				if (pathname === "/" || pathname.startsWith("/s/"))
					return route.fulfill({ body: client.html, contentType: "text/html" });
				return route.fulfill({ status: 404, body: "" });
			},
		);
		await first.routeWebSocket(/\/api\/chat$/, (ws) => {
			firstSocket = ws;
			ws.onMessage(() => {});
		});
		await second.routeWebSocket(/\/api\/chat$/, (ws) => {
			secondSocket = ws;
			ws.onMessage(() => {});
		});
		try {
			await first.goto(`${base}/`);
			await second.goto(`${base}/`);
			await expect.poll(() => Boolean(firstSocket && secondSocket)).toBe(true);
			await second.locator("#input").fill("Second tab only");
			firstSocket!.send(
				JSON.stringify({
					type: "ready",
					sessionId: "first-tab-session",
					modelId: "glm-5.2",
					provider: "zai",
					thinkingLevel: "off",
				}),
			);
			await expect.poll(() => new URL(first.url()).pathname).toBe("/s/first-tab-session");
			expect(await first.locator("#input").inputValue()).toBe("");
			expect(
				await first.evaluate(() => localStorage.getItem("acb-draft-v1:first-tab-session")),
			).toBeNull();
			await second.reload();
			await expect.poll(() => second.locator("#input").inputValue()).toBe("Second tab only");
			secondSocket!.send(
				JSON.stringify({
					type: "ready",
					sessionId: "second-tab-session",
					modelId: "glm-5.2",
					provider: "zai",
					thinkingLevel: "off",
				}),
			);
			await expect.poll(() => new URL(second.url()).pathname).toBe("/s/second-tab-session");
			expect(
				await second.evaluate(() => localStorage.getItem("acb-draft-v1:second-tab-session")),
			).toBe("Second tab only");
		} finally {
			await context.close();
		}
	});

	it("offers a legacy unbound draft without moving it or overwriting a current draft", async () => {
		const { page } = await openPage("/");
		let socket: WebSocketRoute | undefined;
		const prompts: string[] = [];
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "prompt") prompts.push(message.text);
			});
		});
		try {
			await page.evaluate(() => localStorage.setItem("acb-draft-v1:new", "Old recoverable draft"));
			await page.goto(`${base}/`);
			await expect.poll(() => Boolean(socket)).toBe(true);
			socket!.send(
				JSON.stringify({
					type: "ready",
					sessionId: "legacy-recovery-session",
					modelId: "glm-5.2",
					provider: "zai",
					thinkingLevel: "off",
				}),
			);
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/legacy-recovery-session");
			expect(await page.locator("#input").inputValue()).toBe("");
			const recover = page.getByRole("button", { name: "Recover old draft", exact: true });
			await recover.waitFor();
			await page.locator("#input").fill("Current draft");
			await recover.click();
			expect(await page.locator("#input").inputValue()).toBe("Current draft");
			await page.locator("#input").fill("");
			await recover.click();
			expect(await page.locator("#input").inputValue()).toBe("Old recoverable draft");
			expect(await page.evaluate(() => localStorage.getItem("acb-draft-v1:new"))).toBe(
				"Old recoverable draft",
			);
			expect(
				await page.evaluate(() => localStorage.getItem("acb-draft-v1:legacy-recovery-session")),
			).toBe("Old recoverable draft");
			expect(prompts).toEqual([]);
		} finally {
			await page.close();
		}
	});

	it.each([
		"success",
		"failure",
	])("keeps the old draft and blocks submission while a new chat opens (%s)", async (outcome) => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let socket: WebSocketRoute | undefined;
		const prompts: string[] = [];
		let newRequests = 0;
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init") {
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: SEEDED_ID,
							modelId: "glm-5.2",
							provider: "zai",
							thinkingLevel: "off",
						}),
					);
					ws.send(
						JSON.stringify({
							type: "transcript",
							sessionId: SEEDED_ID,
							messages: [
								{
									role: "user",
									content: [{ type: "text", text: "Previous conversation" }],
									timestamp: 1,
								},
							],
						}),
					);
				} else if (message.type === "newSession") newRequests++;
				else if (message.type === "prompt") prompts.push(message.text);
			});
		});
		try {
			await page.reload();
			await expect.poll(() => messages(page).innerText()).toContain("Previous conversation");
			await page.locator("#input").fill("Old unsent draft");
			await page.locator(".new-chat-btn").click();
			await expect.poll(() => newRequests).toBe(1);
			expect(await page.locator("#input").isDisabled()).toBe(true);
			expect(await page.locator("#input").inputValue()).toBe("Old unsent draft");
			await page.locator("#send-btn").dispatchEvent("click");
			expect(prompts).toEqual([]);
			const dropped = await page.evaluate(() => {
				const data = new DataTransfer();
				data.items.add(new File(["fixture"], "during-switch.txt", { type: "text/plain" }));
				const event = new DragEvent("drop", {
					bubbles: true,
					cancelable: true,
					dataTransfer: data,
				});
				document.querySelector("#input")!.dispatchEvent(event);
				return {
					prevented: event.defaultPrevented,
					previews: document.querySelectorAll("#attachment-previews .attachment-preview").length,
				};
			});
			expect(dropped).toEqual({ prevented: true, previews: 0 });
			expect(
				await page.evaluate((id) => localStorage.getItem(`acb-draft-v1:${id}`), SEEDED_ID),
			).toBe("Old unsent draft");
			// An unrelated error from the old child must not unlock the composer.
			for (const message of [
				"unrelated old-session error",
				"a session switch is already in progress",
			]) {
				socket!.send(JSON.stringify({ type: "error", message }));
				await expect.poll(() => messages(page).innerText()).toContain(message);
				expect(await page.locator("#input").isDisabled()).toBe(true);
			}
			if (outcome === "failure") {
				socket!.send(
					JSON.stringify({
						type: "error",
						message: "could not switch session; current session is still active: test failure",
					}),
				);
				await expect.poll(() => page.locator("#input").isEnabled()).toBe(true);
				expect(await page.locator("#input").inputValue()).toBe("Old unsent draft");
				expect(await messages(page).innerText()).toContain("Previous conversation");
				await page.locator("#send-btn").click();
				await expect.poll(() => prompts).toEqual(["Old unsent draft"]);
			} else {
				socket!.send(
					JSON.stringify({
						type: "ready",
						sessionId: "next-session",
						modelId: "glm-5.2",
						provider: "zai",
						thinkingLevel: "off",
					}),
				);
				await expect.poll(() => new URL(page.url()).pathname).toBe("/s/next-session");
				expect(await page.locator("#input").isEnabled()).toBe(true);
				expect(await page.locator("#input").inputValue()).toBe("");
				expect(
					await page.evaluate((id) => localStorage.getItem(`acb-draft-v1:${id}`), SEEDED_ID),
				).toBe("Old unsent draft");
				await page.locator("#input").fill("New session draft");
				socket!.send(
					JSON.stringify({
						type: "transcript",
						sessionId: "next-session",
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "New fixture transcript" }],
								timestamp: 1,
							},
						],
					}),
				);
				await expect.poll(() => messages(page).innerText()).toContain("New fixture transcript");
				expect(await page.locator("#input").inputValue()).toBe("New session draft");
			}
		} finally {
			await page.close();
		}
	});

	it("keeps the old view and draft while resuming an empty conversation", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let socket: WebSocketRoute | undefined;
		const prompts: string[] = [];
		let resumeRequest = "";
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init") {
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: SEEDED_ID,
							modelId: "glm-5.2",
							provider: "zai",
							thinkingLevel: "off",
						}),
					);
					ws.send(
						JSON.stringify({
							type: "transcript",
							sessionId: SEEDED_ID,
							messages: [
								{
									role: "user",
									content: [{ type: "text", text: "Previous conversation" }],
									timestamp: 1,
								},
							],
						}),
					);
				} else if (message.type === "listSessions") {
					ws.send(
						JSON.stringify({
							type: "sessions",
							sessions: [
								{
									id: "empty-target",
									cwd: join(tmp, "cwd"),
									title: "Empty target",
									createdAt: "2026-01-01T00:00:00Z",
									modifiedAt: "2026-01-01T00:00:00Z",
									messageCount: 0,
								},
							],
						}),
					);
				} else if (message.type === "resumeSession") resumeRequest = message.sessionId;
				else if (message.type === "prompt") prompts.push(message.text);
			});
		});
		try {
			await page.reload();
			await expect.poll(() => messages(page).innerText()).toContain("Previous conversation");
			await page.locator("#input").fill("Old draft during resume");
			await page.locator('a[href="/s/empty-target"]').click();
			await expect.poll(() => resumeRequest).toBe("empty-target");
			expect(await page.locator("#input").isDisabled()).toBe(true);
			expect(await messages(page).innerText()).toContain("Previous conversation");
			await page.locator("#send-btn").dispatchEvent("click");
			expect(prompts).toEqual([]);
			socket!.send(
				JSON.stringify({
					type: "ready",
					sessionId: "empty-target",
					modelId: "glm-5.2",
					provider: "zai",
					thinkingLevel: "off",
				}),
			);
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/empty-target");
			expect(await page.locator("#input").inputValue()).toBe("");
			expect(await messages(page).innerText()).not.toContain("Previous conversation");
			expect(
				await page.evaluate((id) => localStorage.getItem(`acb-draft-v1:${id}`), SEEDED_ID),
			).toBe("Old draft during resume");
		} finally {
			await page.close();
		}
	});

	it.each([
		"failure",
		"success",
	])("deletes the active chat only after the replacement is ready: %s", async (result) => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let socket: WebSocketRoute | undefined;
		const sent: Array<{ type: string; sessionId?: string; preservePrevious?: boolean }> = [];
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				sent.push(message);
				if (message.type === "init")
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: SEEDED_ID,
							modelId: "glm-5.2",
							provider: "zai",
							thinkingLevel: "off",
						}),
					);
				else if (message.type === "listSessions")
					ws.send(
						JSON.stringify({
							type: "sessions",
							sessions: [
								{
									id: SEEDED_ID,
									cwd: join(tmp, "cwd"),
									title: "Delete source",
									createdAt: "2026-01-01T00:00:00Z",
									modifiedAt: "2026-01-01T00:00:00Z",
									messageCount: 1,
								},
							],
						}),
					);
			});
		});
		try {
			await page.reload();
			await page.locator('[aria-label="Delete Delete source"]').dispatchEvent("click");
			await page.getByRole("button", { name: "Delete permanently", exact: true }).click();
			await expect
				.poll(() => sent.find((entry) => entry.type === "newSession")?.preservePrevious)
				.toBe(true);
			expect(sent.filter((entry) => entry.type === "deleteSession")).toEqual([]);
			if (result === "failure") {
				socket!.send(
					JSON.stringify({
						type: "error",
						message: "could not switch session; current session is still active: fixture failed",
					}),
				);
				await expect.poll(() => page.locator("#input").isEnabled()).toBe(true);
				expect(new URL(page.url()).pathname).toBe(`/s/${SEEDED_ID}`);
				expect(sent.filter((entry) => entry.type === "deleteSession")).toEqual([]);
			} else {
				socket!.send(
					JSON.stringify({
						type: "ready",
						sessionId: "deletion-replacement",
						modelId: "glm-5.2",
						provider: "zai",
						thinkingLevel: "off",
					}),
				);
				await expect
					.poll(() => sent.find((entry) => entry.type === "deleteSession")?.sessionId)
					.toBe(SEEDED_ID);
			}
		} finally {
			await page.close();
		}
	});

	it("cycles voice mode in the header and Settings and preserves it on refresh", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			const toggle = page.locator("#header-voice");
			expect(await toggle.getAttribute("data-voice-mode")).toBe("off");
			expect(await toggle.locator("svg").count()).toBe(1);
			expect(await toggle.evaluate((el) => el.classList.contains("voice-send"))).toBe(false);
			expect(await toggle.evaluate((el) => el.classList.contains("on"))).toBe(false);

			await toggle.click();
			expect(await toggle.getAttribute("data-voice-mode")).toBe("send");
			expect(await toggle.evaluate((el) => el.classList.contains("voice-send"))).toBe(true);
			expect(await toggle.evaluate((el) => el.classList.contains("on"))).toBe(false);

			await page.reload();
			await expect.poll(() => toggle.getAttribute("data-voice-mode")).toBe("send");
			expect(await toggle.locator("svg").count()).toBe(1);

			await page.getByRole("button", { name: "Open settings", exact: true }).click();
			const settingsVoice = page.locator(".settings-row").filter({ hasText: "Voice mode" });
			await settingsVoice.click();
			expect(await settingsVoice.locator(".overflow-value").innerText()).toBe("V+");
			expect(await toggle.getAttribute("data-voice-mode")).toBe("reply");
			expect(await toggle.evaluate((el) => el.classList.contains("on"))).toBe(true);
			expect(await toggle.evaluate((el) => el.classList.contains("voice-send"))).toBe(false);

			await settingsVoice.click();
			expect(await toggle.getAttribute("data-voice-mode")).toBe("off");
			expect(await toggle.evaluate((el) => el.classList.contains("on"))).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("hides the single-voice picker and labels TTS speech speed for ZONOS3-Mini", async () => {
		const { page } = await openPage("/");
		try {
			await page.route("**/api/health", (route) =>
				route.fulfill({
					contentType: "application/json",
					body: JSON.stringify({
						status: "ok",
						providers: ["zai"],
						whisper: false,
						tts: true,
						ttsEngine: "zonos3",
						ttsVoice: "Savannah",
					}),
				}),
			);
			await page.reload({ waitUntil: "domcontentloaded" });
			await page.getByRole("button", { name: "Open settings", exact: true }).click();
			await expect
				.poll(() => page.locator(".settings-row .overflow-label").allInnerTexts())
				.toContain("Speech speed");
			expect(await page.locator(".settings-row .overflow-label").allInnerTexts()).not.toContain(
				"Voice",
			);
			await page.locator(".settings-row").filter({ hasText: "Speech speed" }).click();
			const speedDialog = page.getByRole("dialog", { name: "TTS speech speed" });
			expect(await speedDialog.isVisible()).toBe(true);
			expect(await speedDialog.locator(".model-name").allInnerTexts()).toEqual([
				"1×",
				"1.25×",
				"1.4×",
			]);
			await page.getByRole("button", { name: "Close", exact: true }).click();
			await page.getByRole("button", { name: "Open settings", exact: true }).click();
			await page.locator(".settings-advanced-summary").click();
			await page.locator(".settings-row").filter({ hasText: "Models & services" }).click();
			const ttsRow = page.locator(".svc-row").filter({ hasText: "Text-to-speech" });
			expect(await ttsRow.innerText()).toContain("ZONOS3-Mini");
			expect(await ttsRow.innerText()).toContain("voice Savannah");
			expect(await ttsRow.evaluate((el) => el.classList.contains("svc-clickable"))).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("surfaces Venice video model selection in Settings and Models & services via /videomodel", async () => {
		const { page } = await openPage("/");
		const sentPrompts: string[] = [];
		const selectResponses: Array<{ id: string; value?: string }> = [];
		try {
			await page.route("**/api/health", (route) =>
				route.fulfill({
					contentType: "application/json",
					body: JSON.stringify({
						status: "ok",
						providers: ["venice"],
						whisper: false,
						tts: false,
					}),
				}),
			);
			await page.routeWebSocket(/\/api\/chat$/, (ws) => {
				ws.onMessage((raw) => {
					const message = JSON.parse(String(raw));
					if (message.type === "init") {
						ws.send(
							JSON.stringify({
								type: "ready",
								sessionId: "video-session-001",
								provider: "zai",
								modelId: "glm-5.2",
								thinkingLevel: "off",
							}),
						);
						ws.send(
							JSON.stringify({
								type: "event",
								event: {
									type: "extension_ui_request",
									id: "vid-status-0",
									method: "setStatus",
									statusKey: "video-model",
									statusText: JSON.stringify({
										model: "minimax-h3-chili-text-to-video",
										source: "override",
									}),
								},
							}),
						);
					} else if (message.type === "getCapabilities") {
						ws.send(
							JSON.stringify({
								type: "capabilities",
								commands: [
									{ name: "videomodel", source: "extension" },
									{ name: "videogen", source: "extension" },
								],
							}),
						);
					} else if (message.type === "prompt") {
						sentPrompts.push(message.text);
						if (message.requestId) {
							ws.send(
								JSON.stringify({
									type: "sendResult",
									requestId: message.requestId,
									accepted: true,
								}),
							);
						}
						if (message.text === "/videomodel") {
							ws.send(
								JSON.stringify({
									type: "event",
									event: {
										type: "extension_ui_request",
										id: "vid-select-1",
										method: "select",
										title: "Venice video model (current: minimax-h3-chili-text-to-video)",
										options: [
											"── Venice (API, paid) ──",
											"MiniMax H3 Chili (minimax-h3-chili-text-to-video) — default · uncensored · 768P · 4s–15s — Venice",
											"Wan 2.6 (wan-2-6-text-to-video) — 720p/1080p · 5s–15s — Venice",
										],
									},
								}),
							);
						}
					} else if (message.type === "extensionUiResponse") {
						selectResponses.push({ id: message.id, value: message.value });
						ws.send(
							JSON.stringify({
								type: "event",
								event: {
									type: "extension_ui_request",
									id: "vid-status-1",
									method: "setStatus",
									statusKey: "video-model",
									statusText: JSON.stringify({
										model: "wan-2-6-text-to-video",
										source: "override",
									}),
								},
							}),
						);
						ws.send(
							JSON.stringify({
								type: "event",
								event: {
									type: "extension_ui_request",
									id: "vid-notify-1",
									method: "notify",
									message: "video model set to wan-2-6-text-to-video (Venice)",
									notifyType: "info",
								},
							}),
						);
					}
				});
			});
			await page.setViewportSize({ width: 360, height: 800 });
			await page.reload({ waitUntil: "domcontentloaded" });
			await page.getByRole("button", { name: "Open settings", exact: true }).click();
			const videoRow = page.locator(".settings-row").filter({ hasText: "Video model" });
			await expect
				.poll(() => videoRow.locator(".overflow-value").innerText())
				.toBe("minimax-h3-chili-text-to-video");
			await videoRow.click();
			await expect.poll(() => sentPrompts).toEqual(["/videomodel"]);
			const picker = page.getByRole("dialog", {
				name: "Venice video model (current: minimax-h3-chili-text-to-video)",
			});
			await expect.poll(() => picker.isVisible()).toBe(true);
			expect(await picker.locator(".ext-ui-separator").innerText()).toMatch(
				/VENICE \(API, PAID\)/i,
			);
			const firstModel = picker.locator(".model-row").first();
			expect(await firstModel.locator(".ext-ui-row-title").innerText()).toBe(
				"MiniMax H3 Chili (minimax-h3-chili-text-to-video)",
			);
			expect(await firstModel.locator(".ext-ui-row-meta").innerText()).toBe(
				"default · uncensored · 768P · 4s–15s",
			);
			expect(await firstModel.locator(".ext-ui-provider--venice").innerText()).toBe("Venice");
			const titleClipped = await firstModel
				.locator(".ext-ui-row-title")
				.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
			expect(titleClipped).toBe(false);
			await picker.locator(".model-row").filter({ hasText: "wan-2-6-text-to-video" }).click();
			await expect
				.poll(() => selectResponses)
				.toEqual([
					{
						id: "vid-select-1",
						value: "Wan 2.6 (wan-2-6-text-to-video) — 720p/1080p · 5s–15s — Venice",
					},
				]);

			await page.getByRole("button", { name: "Open settings", exact: true }).click();
			await expect
				.poll(() =>
					page
						.locator(".settings-row")
						.filter({ hasText: "Video model" })
						.locator(".overflow-value")
						.innerText(),
				)
				.toBe("wan-2-6-text-to-video");
			await page.locator(".settings-advanced-summary").click();
			await page.locator(".settings-row").filter({ hasText: "Models & services" }).click();
			const svcRow = page.locator(".svc-row").filter({ hasText: "Video generation" });
			expect(await svcRow.innerText()).toContain("wan-2-6-text-to-video");
			expect(await svcRow.evaluate((el) => el.classList.contains("svc-clickable"))).toBe(true);
		} finally {
			await page.close();
		}
	});

	it.each([
		["Off", 0],
		["V", 1],
		["V+", 2],
	] as const)("%s recording has the correct auto-submit and read-back behaviour", async (mode, clicks) => {
		const { page } = await openPage("/");
		try {
			await page.waitForFunction(
				() => !document.querySelector("#send-btn")?.hasAttribute("disabled"),
			);
			await mockMicrophone(page);
			await page.route("**/api/transcribe", (route) =>
				route.fulfill({
					contentType: "application/json",
					body: JSON.stringify({ text: `recorded in ${mode}` }),
				}),
			);
			for (let i = 0; i < clicks; i++) await page.locator("#header-voice").click();
			await page.locator("#voice-btn").click();
			await page.locator("#voice-btn").click();
			if (mode === "Off") {
				await expect.poll(() => page.locator("#input").inputValue()).toBe("recorded in Off");
				expect(await page.locator(".row-user").count()).toBe(0);
			} else {
				await expect.poll(() => messages(page).innerText()).toContain("reply 1");
				expect(await page.locator("#input").inputValue()).toBe("");
				await expect
					.poll(() => lastPrompt().message)
					.toBe(mode === "V+" ? "/voice-last long --entry reply-1" : "recorded in V");
				expect(await messages(page).innerText()).not.toContain("reply 2");
			}
		} finally {
			await page.close();
		}
	});

	it("waits for recording and transcription before switching, keeping the voice draft", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let release = () => {};
		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});
		let transcriptions = 0;
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await mockMicrophone(page);
			await page.route("**/api/transcribe", async (route) => {
				transcriptions++;
				await ready;
				await route.fulfill({ json: { text: "Voice draft for the old chat" } });
			});
			await page.locator("#voice-btn").click();
			await page.locator(".new-chat-btn").dispatchEvent("click");
			await expect
				.poll(() => page.locator(".composer-notice-warning").innerText())
				.toContain("Finish the recording");
			expect(new URL(page.url()).pathname).toBe(`/s/${SEEDED_ID}`);
			await page.locator("#voice-btn").click();
			await expect.poll(() => transcriptions).toBe(1);
			await page.locator(".new-chat-btn").dispatchEvent("click");
			expect(new URL(page.url()).pathname).toBe(`/s/${SEEDED_ID}`);
			release();
			await expect
				.poll(() => page.locator("#input").inputValue())
				.toBe("Voice draft for the old chat");
			await expect.poll(() => page.locator(".composer-notice-warning").count()).toBe(0);
			await page.locator(".new-chat-btn").dispatchEvent("click");
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/live-session-001");
			expect(
				await page.evaluate((id) => localStorage.getItem(`acb-draft-v1:${id}`), SEEDED_ID),
			).toBe("Voice draft for the old chat");
		} finally {
			release();
			await page.close();
		}
	});

	it("retains a failed voice recording and retries the same audio on request", async () => {
		const { page } = await openPage("/");
		try {
			const bodies: Buffer[] = [];
			await page.route("**/api/transcribe", async (route) => {
				bodies.push(route.request().postDataBuffer()!);
				await route.fulfill({
					status: bodies.length === 1 ? 502 : 200,
					contentType: "application/json",
					body: JSON.stringify(
						bodies.length === 1 ? { error: "temporary failure" } : { text: "recovered voice note" },
					),
				});
			});
			await mockMicrophone(page);
			await page.locator("#input").fill("draft");
			await page.locator("#voice-btn").click();
			await page.locator("#voice-btn").click();
			const retry = page.getByRole("button", { name: "Retry transcription" });
			await retry.waitFor();
			expect(bodies).toHaveLength(1);
			await retry.click();
			await expect
				.poll(() => page.locator("#input").inputValue())
				.toBe("draft recovered voice note");
			expect(bodies).toHaveLength(2);
			for (const body of bodies) expect(body.toString()).toContain("saved-audio-marker");
			expect(await retry.count()).toBe(0);
		} finally {
			await page.close();
		}
	});
	for (const viewport of [
		{ width: 1280, height: 900 },
		{ width: 390, height: 844 },
		{ width: 320, height: 700 },
	]) {
		it(`puts routine notices and voice preparation in the footer at ${viewport.width}px`, async () => {
			const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
			try {
				await page.setViewportSize(viewport);
				await expect.poll(() => messages(page).innerText()).toContain("stored answer");
				await page.clock.install();
				const layout = () =>
					page.evaluate(() => {
						const bar = document.querySelector("#status-bar")!.getBoundingClientRect();
						return {
							height: bar.height,
							y: bar.y,
							composerY: document.querySelector("#input")!.getBoundingClientRect().y,
						};
					});
				const idleLayout = await layout();
				expect(idleLayout.height).toBe(viewport.width > 700 ? 44 : 36);
				expect(await page.locator("#status-bar > #status-activity").count()).toBe(1);
				expect(await page.locator("#status-activity").evaluate((entry) => entry.offsetHeight)).toBe(
					0,
				);
				const core = await page.locator("#status-core").innerText();
				const notify = (message: string, notifyType = "info") =>
					sockets.at(-1)!.send(
						JSON.stringify({
							type: "event",
							event: {
								type: "extension_ui_request",
								id: "notice",
								method: "notify",
								message,
								notifyType,
							},
						}),
					);
				const notice = page.locator("#status-notice");
				notify("imggen: still working (20s elapsed)…");
				await expect.poll(() => notice.innerText()).toContain("20s elapsed");
				expect(await layout()).toEqual(idleLayout);
				expect(await page.locator(".toast").count()).toBe(0);
				expect(await page.locator("#status-core").innerText()).toBe(core);
				const bounds = await page.locator("#status-activity").boundingBox();
				const bar = await page.locator("#status-bar").boundingBox();
				const composer = await page.locator("#input").boundingBox();
				expect(bar!.y).toBeGreaterThanOrEqual(composer!.y + composer!.height);
				expect(bounds!.y).toBeGreaterThanOrEqual(bar!.y);
				expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(bar!.y + bar!.height);
				expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
				const styles = await notice.evaluate((entry) => {
					const activity = getComputedStyle(entry);
					const core = getComputedStyle(document.querySelector("#status-core")!);
					const keys = ["fontSize", "fontFamily", "lineHeight", "color", "letterSpacing"] as const;
					return keys.map((key) => [key, activity[key], core[key]]);
				});
				for (const [name, activityStyle, coreStyle] of styles) {
					expect(activityStyle, name).toBe(coreStyle);
				}
				const longStatus =
					"imggen: preparing image generation on the local GPU, still working. ".repeat(4);
				notify(longStatus);
				await expect.poll(() => notice.textContent()).toBe(longStatus);
				const wrapping = await notice.evaluate((entry) => ({
					whiteSpace: getComputedStyle(entry).whiteSpace,
					textOverflow: getComputedStyle(entry).textOverflow,
					height: entry.getBoundingClientRect().height,
					lineHeight: Number.parseFloat(getComputedStyle(entry).lineHeight),
				}));
				expect(wrapping.whiteSpace).toBe("nowrap");
				expect(wrapping.textOverflow).toBe("ellipsis");
				expect(wrapping.height).toBeLessThanOrEqual(wrapping.lineHeight + 1);
				expect(await layout()).toEqual(idleLayout);

				const detail =
					"Vision processing complete.\n<b>This stays literal</b>\n" + "Full details. ".repeat(40);
				notify(detail);
				await expect.poll(() => notice.textContent()).toBe(detail);
				expect(await page.locator("#status-notice").count()).toBe(1);
				await notice.click();
				const dialog = page.getByRole("dialog", { name: "Status details" });
				expect(await dialog.locator(".status-detail-text").textContent()).toBe(detail);
				expect(await dialog.locator("b").count()).toBe(0);
				await page.getByRole("button", { name: "Close Status details", exact: true }).click();
				expect(await layout()).toEqual(idleLayout);
				await page.clock.fastForward(8000);
				expect(await page.locator("#status-activity").isVisible()).toBe(false);
				expect(await page.locator("#status-activity").evaluate((entry) => entry.offsetHeight)).toBe(
					0,
				);
				expect(
					await page.locator("#status-bar").evaluate((entry) => getComputedStyle(entry).display),
				).toBe("block");
				expect(await layout()).toEqual(idleLayout);

				// A warning cannot be hidden by info or by cancelling voice preparation.
				notify("A warning needs attention.", "warning");
				await expect.poll(() => page.locator(".composer-notice-warning").isVisible()).toBe(true);
				await page.locator('[data-voice-variant="long"]').last().click();
				await expect
					.poll(() => page.locator("#status-voice-detail").innerText())
					.toContain("generating spoken text");
				notify("Image model changed.");
				await expect.poll(() => notice.innerText()).toBe("Image model changed.");
				expect(await page.locator("#status-voice-detail").isVisible()).toBe(true);
				const withVoice = await layout();
				expect(withVoice.height).toBe(idleLayout.height);
				for (const id of ["#status-voice-detail", "#status-notice"]) {
					const entryBounds = await page.locator(id).boundingBox();
					expect(entryBounds!.width).toBeGreaterThan(0);
					expect(entryBounds!.y).toBeGreaterThanOrEqual(withVoice.y);
					expect(entryBounds!.y + entryBounds!.height).toBeLessThanOrEqual(
						withVoice.y + withVoice.height,
					);
				}
				const stopBounds = await page.locator("#status-bar [data-stop-voice]").boundingBox();
				expect(stopBounds!.x + stopBounds!.width).toBeLessThanOrEqual(viewport.width);
				expect(stopBounds!.y + stopBounds!.height).toBeLessThanOrEqual(
					withVoice.y + withVoice.height,
				);
				await page.locator("#status-bar [data-stop-voice]").click();
				expect(await layout()).toEqual(withVoice);
				await expect.poll(() => page.locator("#status-voice-detail").isVisible()).toBe(false);
				expect(await notice.isVisible()).toBe(true);
				expect(await page.locator(".composer-notice-warning").isVisible()).toBe(true);
				notify("Image generation failed.", "error");
				const error = page.locator(".composer-notice-error");
				await expect.poll(() => error.innerText()).toContain("Image generation failed.");
				notify("Image generation failed.", "error");
				await expect.poll(() => error.innerText()).toContain("2 occurrences");
				expect(await error.count()).toBe(1);
				await page.clock.fastForward(30_000);
				expect(await error.isVisible()).toBe(true);
				expect(await page.locator(".composer-notice-warning").isVisible()).toBe(true);
				const errorBounds = await error.boundingBox();
				const inputBounds = await page.locator("#input").boundingBox();
				expect(errorBounds!.y).toBeLessThan(inputBounds!.y);
				expect(errorBounds!.x + errorBounds!.width).toBeLessThanOrEqual(viewport.width);
				await error.getByRole("button", { name: "Dismiss error", exact: true }).click();
				expect(await error.count()).toBe(0);
				await page.getByRole("button", { name: "Dismiss warning", exact: true }).click();
				expect(await page.locator("#composer-notices").isVisible()).toBe(false);
			} finally {
				await page.close();
			}
		});
	}

	it("keeps file and photo links out of the draft and sends both attachments once", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.locator("#input").fill("Please check these");
			await page.locator("#file-input").setInputFiles([
				{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("attached notes") },
				{ name: "photo.png", mimeType: "image/png", buffer: PNG_1X1 },
			]);
			const file = page.locator("#attachment-previews .attachment-uploaded");
			await expect.poll(() => file.count()).toBe(1);
			await expect.poll(() => page.locator("#attachment-previews img").count()).toBe(1);
			expect(await page.locator("#input").inputValue()).toBe("Please check these");
			const fileUrl = await file.getAttribute("data-url");
			await page.locator("#send-btn").click();
			await expect.poll(() => page.locator(".row-assistant").count()).toBe(2);
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(false);
			expect(await page.locator("#attachment-previews .attachment-preview").count()).toBe(0);
			expect(await page.locator("#input").inputValue()).toBe("");
			const prompt = lastPrompt();
			expect(prompt.type).toBe("prompt");
			expect(prompt.message).toContain(`[file: notes.txt](${join(tmp, fileUrl!)})`);
			expect(prompt.message.match(/\[file: notes.txt\]/g)).toHaveLength(1);
			expect(prompt.message).toContain("Please check these");
			expect(prompt.images).toEqual([
				{ type: "image", mimeType: "image/png", data: PNG_1X1.toString("base64") },
			]);
			expect(await messages(page).locator(".row-user").last().innerText()).toContain(
				"file: notes.txt",
			);
			await page.locator("#input").press("ArrowUp");
			expect(await page.locator("#input").inputValue()).toBe("Please check these");
			await send(page, "No attachments this time");
			await expect.poll(() => page.locator(".row-assistant").count()).toBe(3);
			expect(lastPrompt().message).toBe("No attachments this time");
			expect(lastPrompt().images).toBeUndefined();
		} finally {
			await page.close();
		}
	});

	it("removes file attachments without changing the draft and accepts a file-only prompt", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.locator("#input").fill("Leave this draft alone");
			await page.locator("#file-input").setInputFiles({
				name: "remove.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("remove me"),
			});
			await page.getByRole("button", { name: "Remove remove.txt", exact: true }).click();
			expect(await page.locator("#input").inputValue()).toBe("Leave this draft alone");
			await send(page, "No file attached");
			await expect.poll(() => page.locator(".row-assistant").count()).toBe(2);
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(false);
			expect(lastPrompt().message).toBe("No file attached");
			await page.locator("#file-input").setInputFiles({
				name: "only.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("file-only message"),
			});
			await page.getByRole("button", { name: "Remove only.txt", exact: true }).waitFor();
			expect(await page.locator("#input").inputValue()).toBe("");
			await page.locator("#send-btn").click();
			await expect.poll(() => page.locator(".row-assistant").count()).toBe(3);
			expect(lastPrompt().message).toMatch(/^\[file: only\.txt\]\([^)]+\.txt\)$/);
			expect(lastPrompt().images).toBeUndefined();
			expect(await page.locator("#attachment-previews .attachment-preview").count()).toBe(0);
		} finally {
			await page.close();
		}
	});

	it("queues a file-only attachment while the agent is running", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			const socket = sockets.at(-1)!;
			await send(page, "__stream__");
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(true);
			await page.locator("#file-input").setInputFiles({
				name: "steer.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("queued file"),
			});
			await page.getByRole("button", { name: "Remove steer.txt", exact: true }).waitFor();
			await page.locator("#send-btn").click();
			await expect.poll(() => lastPrompt().message).toContain("[file: steer.txt]");
			expect(lastPrompt().type).toBe("prompt");
			expect(lastPrompt().streamingBehavior).toBe("steer");
			expect(lastPrompt().images).toBeUndefined();
			await expect.poll(() => page.locator(".row-steer").count()).toBe(1);
			expect(await page.locator(".row-steer").innerText()).toContain("file: steer.txt");
			expect(await page.locator("#attachment-previews .attachment-preview").count()).toBe(0);
			// Pi echoes the server-rewritten attachment path in queue_update. Add a
			// second sentinel entry so polling for 2 rows proves the browser processed
			// the update: with the bug, the rewritten attachment would mark the first
			// row delivered early and append a duplicate (3 rows, 1 delivered).
			socket.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "queue_update",
						steering: [lastPrompt().message, "second queued steer"],
						followUp: [],
					},
				}),
			);
			await expect.poll(() => page.locator(".row-steer").count()).toBe(2);
			expect(await page.locator(".steer-badge.delivered").count()).toBe(0);
			expect(await page.locator("#status-dynamic").innerText()).toContain("2 queued");
			socket.send(
				JSON.stringify({
					type: "event",
					event: { type: "queue_update", steering: ["second queued steer"], followUp: [] },
				}),
			);
			await expect.poll(() => page.locator(".steer-badge.delivered").count()).toBe(1);
			expect(await page.locator(".row-steer").count()).toBe(2);
			expect(await page.locator("#status-dynamic").innerText()).toContain("1 queued");
			await page.locator("#stop-btn").click();
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("commits a normal user turn when Pi already finished before a steer-intent message arrived", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			// Browser believes the agent is still streaming, while FAKE_PI is already idle.
			sockets.at(-1)!.send(JSON.stringify({ type: "event", event: { type: "agent_start" } }));
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(true);
			await send(page, "arrived right as agent went idle");
			await expect.poll(() => lastPrompt().message).toBe("arrived right as agent went idle");
			expect(lastPrompt().type).toBe("prompt");
			expect(lastPrompt().streamingBehavior).toBe("steer");
			// Pi replied disposition="started", so it commits as a normal user bubble (not a stranded steer)
			// and produces a reply without duplicate resend.
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(false);
			expect(await page.locator(".row-steer").count()).toBe(0);
			expect(await page.locator(".row-user").last().innerText()).toContain(
				"arrived right as agent went idle",
			);
		} finally {
			await page.close();
		}
	});

	it("restores queued steering after a transcript rebuild without duplicating or resending it", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			const socket = sockets.at(-1)!;
			await send(page, "__stream__");
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(true);
			await send(page, "queued course correction");
			await expect.poll(() => lastPrompt().message).toBe("queued course correction");
			await expect.poll(() => page.locator(".row-steer").count()).toBe(1);
			const submitted = readFileSync(join(tmp, "prompts.jsonl"), "utf8");

			// A reconnect replaces the local optimistic steering bubble with the
			// on-disk transcript, which cannot contain an undelivered instruction.
			socket.send(JSON.stringify({ type: "transcript", sessionId: SEEDED_ID, messages: [] }));
			await expect.poll(() => page.locator(".row-steer").count()).toBe(0);
			const queue = (steering: string[]) =>
				socket.send(
					JSON.stringify({
						type: "event",
						event: { type: "queue_update", steering, followUp: [] },
					}),
				);
			queue(["queued course correction", "second instruction", "second instruction"]);
			await expect.poll(() => page.locator(".row-steer").count()).toBe(3);
			expect(await page.locator(".row-steer").allTextContents()).toEqual([
				expect.stringContaining("queued course correction"),
				expect.stringContaining("second instruction"),
				expect.stringContaining("second instruction"),
			]);
			queue(["queued course correction", "second instruction", "second instruction"]);
			queue(["second instruction"]);
			await expect.poll(() => page.locator(".steer-badge.delivered").count()).toBe(2);
			expect(await page.locator(".row-steer").count()).toBe(3);
			expect(await page.locator("#status-dynamic").innerText()).toContain("1 queued");
			queue([]);
			await expect.poll(() => page.locator(".steer-badge.delivered").count()).toBe(3);
			expect(readFileSync(join(tmp, "prompts.jsonl"), "utf8")).toBe(submitted);
			await page.locator("#stop-btn").click();
			await expect.poll(() => page.locator("#stop-btn").isVisible()).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("retains file attachments after a blocked send and restores their cards on reconnect", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.locator("#input").fill("Draft with a file");
			await page.locator("#file-input").setInputFiles({
				name: "reconnect.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("retained file"),
			});
			await page.getByRole("button", { name: "Remove reconnect.txt", exact: true }).waitFor();
			await page.clock.install();
			await page.clock.pauseAt(new Date(Date.now() + 1000));
			const before = sockets.length;
			await sockets.at(-1)!.close({ code: 1001, reason: "test drop" });
			await expect.poll(() => page.locator("#status-dynamic").innerText()).toContain("closed");
			await page.locator("#send-btn").click();
			await page.getByRole("button", { name: "Reconnect", exact: true }).click();
			await expect.poll(() => sockets.length).toBeGreaterThan(before);
			await expect.poll(() => page.locator(".composer-notice-warning").count()).toBe(0);
			// Force the transcript-refresh path that replaces the composer DOM.
			sockets
				.at(-1)!
				.send(JSON.stringify({ type: "transcript", sessionId: SEEDED_ID, messages: [] }));
			await expect.poll(() => messages(page).innerText()).not.toContain("stored answer");
			expect(await page.locator("#input").inputValue()).toBe("Draft with a file");
			expect(await page.locator("#attachment-previews .attachment-uploaded").count()).toBe(1);
			await page.locator("#send-btn").click();
			await expect.poll(() => page.locator(".row-assistant").count()).toBe(1);
			expect(lastPrompt().message).toContain("[file: reconnect.txt]");
			expect(lastPrompt().message).toContain("Draft with a file");
			expect(await page.locator("#attachment-previews .attachment-preview").count()).toBe(0);
		} finally {
			await page.close();
		}
	});

	it("does not carry draft attachments into a new chat or past a composer slash command", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.locator("#file-input").setInputFiles({
				name: "previous.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("previous chat"),
			});
			await page.getByRole("button", { name: "Remove previous.txt", exact: true }).waitFor();
			await page.locator(".new-chat-btn").click();
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/live-session-001");
			expect(await page.locator("#attachment-previews .attachment-preview").count()).toBe(0);
			await page.locator("#file-input").setInputFiles({
				name: "discard.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("discard with command"),
			});
			await page.getByRole("button", { name: "Remove discard.txt", exact: true }).waitFor();
			await send(page, "/help");
			expect(await page.locator("#attachment-previews .attachment-preview").count()).toBe(0);
			await send(page, "A clean prompt");
			await expect.poll(() => lastPrompt().message).toBe("A clean prompt");
		} finally {
			await page.close();
		}
	});

	it("shows the completed file card if the composer is rebuilt during its upload", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		let releaseUpload = () => {};
		const uploadReady = new Promise<void>((resolve) => {
			releaseUpload = resolve;
		});
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.route("**/api/upload", async (route) => {
				await uploadReady;
				await route.fulfill({
					json: {
						url: "/uploads/refresh.txt",
						filename: "refresh.txt",
						mimeType: "text/plain",
						size: 5,
					},
				});
			});
			await page.locator("#input").fill("Keep this draft");
			await page.locator("#file-input").setInputFiles({
				name: "refresh.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("notes"),
			});
			await expect.poll(() => page.locator(".attachment-uploading").count()).toBe(1);
			sockets
				.at(-1)!
				.send(JSON.stringify({ type: "transcript", sessionId: SEEDED_ID, messages: [] }));
			await expect.poll(() => messages(page).innerText()).not.toContain("stored answer");
			releaseUpload();
			await page.getByRole("button", { name: "Remove refresh.txt", exact: true }).waitFor();
			expect(await page.locator("#input").inputValue()).toBe("Keep this draft");
			await page.getByRole("button", { name: "Remove refresh.txt", exact: true }).click();
			await page.locator("#send-btn").click();
			await expect.poll(() => lastPrompt().message).toBe("Keep this draft");
		} finally {
			releaseUpload();
			await page.close();
		}
	});

	it("queues a seven-photo batch, stays interactive, restores progress and avoids downloading originals for thumbnails", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		let releaseUpload = () => {};
		const ready = new Promise<void>((resolve) => {
			releaseUpload = resolve;
		});
		let attempts = 0;
		const downloads: string[] = [];
		const photo = Buffer.concat([PNG_1X1, Buffer.alloc(5 * 1024 * 1024 - PNG_1X1.length)]);
		try {
			await page.setViewportSize({ width: 393, height: 851 });
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			page.on("request", (request) => {
				if (new URL(request.url()).pathname.startsWith("/uploads/batch-"))
					downloads.push(request.url());
			});
			await page.route("**/api/upload", async (route) => {
				const index = ++attempts;
				await ready;
				await route.fulfill({
					json: {
						url: `/uploads/batch-${index}.png`,
						filename: `batch-${index}.png`,
						mimeType: "image/png",
						size: photo.length,
					},
				});
			});
			await page.locator("#file-input").setInputFiles(
				Array.from({ length: 7 }, (_, index) => ({
					name: `photo-${index}.png`,
					mimeType: "image/png",
					buffer: photo,
				})),
			);
			await expect.poll(() => attempts).toBe(2);
			expect(await page.locator(".attachment-uploading").count()).toBe(7);
			expect(await page.locator(".attachment-file-state", { hasText: "Queued" }).count()).toBe(5);
			await page.getByRole("button", { name: "Cancel upload of photo-6.png", exact: true }).click();
			await expect.poll(() => page.locator(".attachment-upload-cancelled").count()).toBe(1);
			await page.locator("#input").fill("Typing while photos upload");
			sockets
				.at(-1)!
				.send(JSON.stringify({ type: "transcript", sessionId: SEEDED_ID, messages: [] }));
			await expect.poll(() => messages(page).innerText()).not.toContain("stored answer");
			expect(await page.locator(".attachment-uploading").count()).toBe(6);
			expect(await page.locator("#input").inputValue()).toBe("Typing while photos upload");
			releaseUpload();
			await expect
				.poll(() => page.locator('#attachment-previews img[src^="data:image/png"]').count())
				.toBe(6);
			expect(attempts).toBe(6);
			expect(downloads).toEqual([]);
			expect(await page.locator(".attachment-uploading").count()).toBe(0);
		} finally {
			releaseUpload();
			await page.close();
		}
	});

	it("counts queued images towards the prompt limit before any upload finishes", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let releaseUploads = () => {};
		const ready = new Promise<void>((resolve) => {
			releaseUploads = resolve;
		});
		let attempts = 0;
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.route("**/api/upload", async (route) => {
				const index = ++attempts;
				await ready;
				await route.fulfill({
					json: {
						url: `/uploads/limit-${index}.png`,
						filename: `limit-${index}.png`,
						mimeType: "image/png",
						size: PNG_1X1.length,
					},
				});
			});
			await page.locator("#file-input").setInputFiles(
				Array.from({ length: 21 }, (_, index) => ({
					name: `photo-${index}.png`,
					mimeType: "image/png",
					buffer: PNG_1X1,
				})),
			);
			await expect.poll(() => attempts).toBe(2);
			expect(await page.locator(".attachment-uploading").count()).toBe(20);
			await expect
				.poll(() => page.locator(".composer-notice-error").innerText())
				.toContain("at most 20 images");
			releaseUploads();
			await expect
				.poll(() => page.locator('#attachment-previews img[src^="data:image/png"]').count())
				.toBe(20);
			expect(attempts).toBe(20);
		} finally {
			releaseUploads();
			await page.close();
		}
	});

	it("keeps prompt image order when the second photo finishes uploading first", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let releaseFirst = () => {};
		const ready = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let attempts = 0;
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.route("**/api/upload", async (route) => {
				const index = attempts++;
				const response = await route.fetch();
				if (index === 0) await ready;
				await route.fulfill({ response });
			});
			await page.locator("#file-input").setInputFiles(
				["first.png", "second.png"].map((name) => ({
					name,
					mimeType: "image/png",
					buffer: PNG_1X1,
				})),
			);
			await page.getByRole("button", { name: "Remove second.png", exact: true }).waitFor();
			expect(
				await page.getByRole("button", { name: "Remove first.png", exact: true }).count(),
			).toBe(0);
			releaseFirst();
			await page.getByRole("button", { name: "Remove first.png", exact: true }).waitFor();
			await send(page, "Compare these in selection order");
			await expect.poll(() => lastPrompt().message).toContain("Compare these in selection order");
			expect(lastPrompt().images).toHaveLength(2);
			expect(lastPrompt().message.indexOf("first.png")).toBeLessThan(
				lastPrompt().message.indexOf("second.png"),
			);
		} finally {
			releaseFirst();
			await page.close();
		}
	});

	it("clears an upload blocker when the upload finishes without losing the draft", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let releaseUpload = () => {};
		const uploadReady = new Promise<void>((resolve) => {
			releaseUpload = resolve;
		});
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.route("**/api/upload", async (route) => {
				await uploadReady;
				await route.fulfill({
					json: {
						url: `/uploads/${SEEDED_IMAGE}`,
						filename: "photo.png",
						mimeType: "image/png",
						size: PNG_1X1.length,
					},
				});
			});
			await page
				.locator("#file-input")
				.setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: PNG_1X1 });
			await send(page, "keep this draft");
			const blocker = page.locator(".composer-notice-warning");
			await expect.poll(() => blocker.innerText()).toContain("Upload in progress");
			expect(await page.locator("#input").inputValue()).toBe("keep this draft");
			releaseUpload();
			await expect.poll(() => blocker.count()).toBe(0);
			expect(await page.locator("#input").inputValue()).toBe("keep this draft");
		} finally {
			releaseUpload();
			await page.close();
		}
	});

	it("pairs parallel tools once in live view, export and transcript replay", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.getByTitle("Settings", { exact: true }).click();
			await page.getByRole("button", { name: /Tool calls/ }).click();
			await page.getByRole("button", { name: "Done", exact: true }).click();
			const socket = sockets.at(-1)!;
			const tools = [
				["bash", "grep: no match\n\nCommand exited with code 1"],
				["edit", "Could not find edits[2]. The oldText must match exactly."],
				["read", "ENOENT: no such file or directory"],
			];
			const assistant = {
				role: "assistant",
				timestamp: 3,
				stopReason: "toolUse",
				content: tools.map(([name]) => ({
					type: "toolCall",
					id: `call-${name}`,
					name,
					arguments: {},
				})),
			};
			const sendEvent = (event: Record<string, unknown>) =>
				socket.send(JSON.stringify({ type: "event", event }));
			sendEvent({ type: "message_start", message: assistant });
			sendEvent({ type: "message_end", message: assistant });
			for (const [toolName] of tools) {
				socket.send(
					JSON.stringify({
						type: "event",
						event: {
							type: "tool_execution_start",
							toolName,
							toolCallId: `call-${toolName}`,
							args: {},
						},
					}),
				);
			}
			const results = tools.toReversed().map(([toolName, text]) => ({
				role: "toolResult",
				toolCallId: `call-${toolName}`,
				toolName,
				content: [{ type: "text", text }],
				isError: true,
			}));
			for (const result of results) {
				sendEvent({ type: "message_start", message: result });
				const row = page.locator(`[data-tool-call-id="${result.toolCallId}"]`);
				await expect.poll(() => row.locator(".tool-status-error").count()).toBe(1);
				expect(await row.locator(".tool-result.tool-error").textContent()).toBe(
					result.content[0].text,
				);
				expect(await row.locator(".tool-result").isVisible()).toBe(false);
				await row.locator(".tool-head").click();
				expect(await row.locator(".tool-result").isVisible()).toBe(true);
				expect(await page.locator(".composer-notice-error").count()).toBe(0);
			}
			expect(await page.locator("#composer-notices").isVisible()).toBe(false);
			const downloaded = page.waitForEvent("download");
			await send(page, "/export");
			const html = readFileSync(await (await downloaded).path(), "utf8");
			expect(html.match(/<div class="msg tool">/g)).toHaveLength(3);
			for (const [toolName] of tools) expect(html).toContain(`${toolName} {}`);

			const textContent = (text: string) => [{ type: "text", text }];
			await messages(page).evaluate((el) => el.setAttribute("data-replay-sentinel", "keep"));
			socket.send(
				JSON.stringify({
					type: "transcript",
					sessionId: SEEDED_ID,
					messages: [
						{
							role: "user",
							timestamp: 1,
							content: textContent(`![image: photo.png](upload:${SEEDED_IMAGE})\nstored question`),
						},
						{ role: "assistant", timestamp: 2, content: textContent("stored answer") },
						assistant,
						...results,
					],
				}),
			);
			// An observable frame after the replay proves both frames were processed.
			socket.send(JSON.stringify({ type: "error", message: "received after replay" }));
			await expect.poll(() => messages(page).innerText()).toContain("received after replay");
			expect(await messages(page).getAttribute("data-replay-sentinel")).toBe("keep");
			expect(await page.locator(".row-tool").count()).toBe(3);
		} finally {
			await page.close();
		}
	});

	it("keeps command and result expansion in sync when opened during execution", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.getByTitle("Settings", { exact: true }).click();
			await page.getByRole("button", { name: /Tool calls/ }).click();
			await page.getByRole("button", { name: "Done", exact: true }).click();
			const socket = sockets.at(-1)!;
			socket.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "tool_execution_start",
						toolName: "bash",
						toolCallId: "expand-running",
						args: {
							command: "printf '%s' 'a sufficiently long command to require expansion in the card'",
						},
					},
				}),
			);
			const card = page.locator('[data-tool-call-id="expand-running"]');
			await card.locator(".tool-head").click();
			expect(await card.locator(".tool-args").isVisible()).toBe(true);
			socket.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "message_start",
						message: {
							role: "toolResult",
							toolCallId: "expand-running",
							toolName: "bash",
							content: [{ type: "text", text: "completed output" }],
							isError: false,
						},
					},
				}),
			);
			await expect.poll(() => card.locator(".tool-result").count()).toBe(1);
			for (let i = 0; i < 3; i++) {
				expect(await card.locator(".tool-args").isVisible()).toBe(
					await card.locator(".tool-result").isVisible(),
				);
				await card.locator(".tool-head").click();
			}
		} finally {
			await page.close();
		}
	});

	it("keeps stop confirmations inline but still warns about unexpected time limits", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			const socket = sockets.at(-1)!;
			socket.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "message_start",
						message: {
							role: "custom",
							customType: "note",
							content: "⏹ Stopped.",
							details: { source: "claude-delegate" },
						},
					},
				}),
			);
			const notify = (message: string) =>
				socket.send(
					JSON.stringify({
						type: "event",
						event: {
							type: "extension_ui_request",
							method: "notify",
							message,
							notifyType: "warning",
						},
					}),
				);
			notify("⏱ Stopped: the run hit the 3h time limit.");
			const warning = page.locator(".composer-notice-warning");
			await expect.poll(() => warning.count()).toBe(1);
			expect(await warning.innerText()).toContain("time limit");
			expect(await messages(page).innerText()).toContain("⏹ Stopped.");
			await warning.getByRole("button", { name: "Dismiss warning", exact: true }).click();
			expect(await page.locator("#composer-notices").isVisible()).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("retries a failed upload only when its retry action is pressed", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let attempts = 0;
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			await page.route("**/api/upload", (route) => {
				attempts++;
				return attempts === 1
					? route.fulfill({ status: 503, json: { error: "Upload service unavailable" } })
					: route.fulfill({
							json: {
								url: `/uploads/${SEEDED_IMAGE}`,
								filename: "retry.png",
								mimeType: "image/png",
								size: PNG_1X1.length,
							},
						});
			});
			await page
				.locator("#file-input")
				.setInputFiles({ name: "retry.png", mimeType: "image/png", buffer: PNG_1X1 });
			await expect
				.poll(() => page.locator(".composer-notice-error").innerText())
				.toContain("Could not upload retry.png");
			expect(attempts).toBe(1);
			await page.getByRole("button", { name: "Retry upload", exact: true }).click();
			await expect.poll(() => page.locator(".composer-notice-error").count()).toBe(0);
			await expect
				.poll(() =>
					page.locator(`#attachment-previews [data-url="/uploads/${SEEDED_IMAGE}"] img`).count(),
				)
				.toBe(1);
			expect(attempts).toBe(2);
		} finally {
			await page.close();
		}
	});

	it("offers reconnect for a blocked send and retains unrelated errors across reconnect", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			sockets.at(-1)!.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "extension_ui_request",
						method: "notify",
						message: "Earlier failure",
						notifyType: "error",
					},
				}),
			);
			await expect
				.poll(() => page.locator(".composer-notice-error").innerText())
				.toContain("Earlier failure");
			await page.clock.install();
			await page.clock.pauseAt(new Date(Date.now() + 1000));
			const before = sockets.length;
			await sockets.at(-1)!.close({ code: 1001, reason: "test drop" });
			await expect.poll(() => page.locator("#status-dynamic").innerText()).toContain("closed");
			await send(page, "draft for reconnect");
			await expect
				.poll(() => page.locator(".composer-notice-warning").innerText())
				.toContain("draft was kept");
			expect(await page.locator("#input").inputValue()).toBe("draft for reconnect");
			await page.getByRole("button", { name: "Reconnect", exact: true }).click();
			await expect.poll(() => sockets.length).toBeGreaterThan(before);
			await expect.poll(() => page.locator(".composer-notice-warning").count()).toBe(0);
			expect(await page.locator(".composer-notice-error").innerText()).toContain("Earlier failure");
			expect(await page.locator("#input").inputValue()).toBe("draft for reconnect");
		} finally {
			await page.close();
		}
	});

	it("shows an extension's choice card and answers it with one click", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		const publish = (card?: object) =>
			sockets.at(-1)!.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "extension_ui_request",
						method: "setStatus",
						statusKey: "choice-card",
						...(card ? { statusText: JSON.stringify(card) } : {}),
					},
				}),
			);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			const card = page.locator("#choice-card");
			expect(await card.isVisible()).toBe(false);
			const question = longSummaryCard(52_000, 272_000);
			publish({ ...question, rev: 1 });
			await expect.poll(() => card.getByRole("button").count()).toBe(3);
			// The chat stays usable while the question waits.
			await page.locator("#input").fill("still typing");
			await card.getByRole("button", { name: "Keep going" }).click();
			await expect.poll(() => lastPrompt().message).toBe("/summary keep");
			expect(await card.getByRole("button").first().isDisabled()).toBe(true);
			expect(await page.locator("#input").inputValue()).toBe("still typing");

			// Asking the same thing again makes the buttons usable again.
			publish({ ...question, rev: 2 });
			await expect.poll(() => card.getByRole("button").first().isEnabled()).toBe(true);
			publish({
				title: "Ready",
				message: "Done.",
				choices: [{ label: "Open the new chat", href: "/s/new-chat" }],
			});
			await expect.poll(() => card.getByRole("link").getAttribute("href")).toBe("/s/new-chat");
			publish();
			await expect.poll(() => card.isVisible()).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("drops the previous chat's notices when an empty new chat becomes ready", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			sockets.at(-1)!.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "extension_ui_request",
						method: "notify",
						message: "Failure in the old chat",
						notifyType: "error",
					},
				}),
			);
			await expect
				.poll(() => page.locator(".composer-notice-error").innerText())
				.toContain("Failure in the old chat");
			await page.locator(".new-chat-btn").click();
			// The empty replacement session sends `ready` but no transcript.
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/live-session-001");
			expect(await page.locator(".composer-notice-error").count()).toBe(0);
		} finally {
			await page.close();
		}
	});

	it("keeps model errors inline for empty and partial responses without popups", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			const event = (event: Record<string, unknown>) =>
				sockets.at(-1)!.send(JSON.stringify({ type: "event", event }));
			const errorMessage = '402 "Insufficient USD or Diem balance to complete request."';
			const responses = [
				[],
				[{ type: "text", text: "Partial answer before failure" }],
				[{ type: "thinking", thinking: "Thinking before failure" }],
			];
			for (const [index, content] of responses.entries()) {
				const message = {
					role: "assistant",
					content,
					stopReason: "error",
					errorMessage,
					timestamp: Date.now(),
				};
				event({ type: "message_start", message });
				event({ type: "message_update", message });
				event({ type: "message_end", message });
				event({ type: "auto_retry_end", success: false, finalError: errorMessage });
				await expect.poll(() => page.locator(".row-error").count()).toBe(index + 1);
				expect(await page.locator(".row-error").last().innerText()).toContain(errorMessage);
				expect(await page.locator(".composer-notice-error").count()).toBe(0);
			}
			expect(await messages(page).innerText()).toContain("Partial answer before failure");
			expect(await page.locator("#composer-notices").isVisible()).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("keeps automatic retry progress in the footer and final failures inline", async () => {
		const { page, sockets } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			const event = (event: Record<string, unknown>) =>
				sockets.at(-1)!.send(JSON.stringify({ type: "event", event }));
			event({ type: "auto_retry_end", success: false, finalError: "Provider unavailable" });
			await expect
				.poll(() => page.locator(".row-error").innerText())
				.toContain("Provider unavailable");
			expect(await page.locator(".composer-notice-error").count()).toBe(0);
			event({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 10000,
				errorMessage: "Provider unavailable",
			});
			await expect.poll(() => page.locator(".composer-notice-error").count()).toBe(0);
			expect(await page.locator("#status-dynamic").innerText()).toContain("Retrying");
			event({ type: "auto_retry_end", success: true });
			await expect
				.poll(() => page.locator("#status-dynamic").innerText())
				.not.toContain("Retrying");
		} finally {
			await page.close();
		}
	});

	it("runs the voice-test UI on an isolated socket and saves a summary", async () => {
		const { page } = await openPage("/");
		await expect.poll(() => page.locator("#model-picker").innerText()).toContain("Model");
		const voiceCommands: string[] = [];
		const tts: string[] = [];
		let kokoroRequests = 0;
		await page.route(/\/api\/tts\/(kokoro|relay)-stream$/, (route) => {
			kokoroRequests++;
			return route.abort();
		});
		await page.route("**/api/tts/zonos-relay-stream", (route) => {
			const { text } = route.request().postDataJSON();
			tts.push(text);
			return route.fulfill(zonosSpeechFixture(text));
		});
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			const event = (details: Record<string, unknown>) =>
				ws.send(
					JSON.stringify({
						type: "event",
						event: {
							type: "message_end",
							message: { role: "custom", customType: "acb-voice-test", details },
						},
					}),
				);
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init") {
					ws.send(JSON.stringify({ type: "ready", sessionId: "voice-session-001" }));
				} else if (message.type === "getCapabilities") {
					ws.send(JSON.stringify({ type: "capabilities", commands: [{ name: "voicetest" }] }));
				} else if (message.type === "prompt") {
					voiceCommands.push(message.text);
					if (message.text === "/voicetest start")
						event({ kind: "ready", model: "venice/deepseek-v4-1-flash-1017" });
					else if (message.text.startsWith("/voicetest say ")) {
						const [, , turn, ...words] = message.text.split(" ");
						event({ kind: "user", turn, text: words.join(" ") });
						event({ kind: "sentence", turn, text: "Hello from the voice model.", firstTextMs: 42 });
						event({ kind: "done", turn, interrupted: false, elapsedMs: 50 });
					} else if (message.text === "/voicetest stop") {
						event({ kind: "summary", text: "A short test conversation." });
						event({ kind: "stopped" });
					}
				}
			});
		});
		try {
			const dialog = page.getByRole("dialog", { name: "Browser voice test" });
			await send(page, "/voicetest kokoro");
			await expect
				.poll(() => messages(page).innerText())
				.toContain("/voicetest only uses ZONOS3-Mini");
			expect(await dialog.count()).toBe(0);
			expect(voiceCommands).toEqual([]);
			await send(page, "/voicetest");
			await expect.poll(() => dialog.innerText()).toContain("Ready —");
			expect(await dialog.innerText()).toContain("DeepSeek Flash · thinking off");
			expect(await dialog.innerText()).toContain("This test cannot use tools or do work.");
			expect(await dialog.getByRole("link", { name: "Open saved transcript" }).count()).toBe(0);
			await dialog.getByRole("textbox", { name: "Voice test message" }).fill("Hello test");
			await dialog.getByRole("button", { name: "Send text", exact: true }).click();
			await expect
				.poll(() => dialog.getByRole("log").innerText())
				.toContain("Hello from the voice model.");
			expect(await dialog.getByRole("log").innerText()).toContain("You: Hello test");
			expect(
				await dialog.getByRole("link", { name: "Open saved transcript" }).getAttribute("href"),
			).toBe("/s/voice-session-001");
			await dialog.getByRole("button", { name: "Voice settings & details" }).click();
			await expect
				.poll(() => dialog.locator(".voice-test-metrics").innerText())
				.toContain("scheduled playback");
			expect(tts).toEqual(["Hello from the voice model."]);
			expect(kokoroRequests).toBe(0);
			await dialog.getByRole("button", { name: "Interrupt", exact: true }).click();
			// Real Silero/ONNX/AudioWorklet initialisation, with a synthetic silent
			// microphone: tests must never open the machine's actual microphone.
			await page.evaluate(() => {
				const context = new AudioContext();
				const destination = context.createMediaStreamDestination();
				const source = context.createConstantSource();
				source.offset.value = 0;
				source.connect(destination);
				source.start();
				void context.resume();
				(window as unknown as { __voiceTestStream: MediaStream }).__voiceTestStream =
					destination.stream;
				Object.defineProperty(navigator, "mediaDevices", {
					configurable: true,
					value: { getUserMedia: async () => destination.stream },
				});
			});
			await dialog.getByRole("button", { name: "Start microphone", exact: true }).click();
			await expect
				.poll(() => dialog.locator(".voice-test-status").innerText(), { timeout: 20_000 })
				.toBe("Listening…");
			await dialog.getByRole("button", { name: "Stop microphone", exact: true }).click();
			expect(
				await page.evaluate(() =>
					(window as unknown as { __voiceTestStream: MediaStream }).__voiceTestStream
						.getTracks()
						.every((track: MediaStreamTrack) => track.readyState === "ended"),
				),
			).toBe(true);
			await dialog.getByRole("button", { name: "End test & summarise" }).click();
			await expect.poll(() => dialog.innerText()).toContain("Test ended; transcript saved");
			expect(await dialog.getByRole("log").innerText()).toContain("A short test conversation.");
			expect(voiceCommands).toContain("/voicetest interrupt");
			await dialog.getByRole("button", { name: "Close Browser voice test" }).click();
			await send(page, "normal chat still works");
			await expect.poll(() => messages(page).innerText()).toContain("reply 1");
		} finally {
			await page.close();
		}
	});

	it.each([
		"/voicetest",
		"/relaytrial",
	])("switches an attached Relay into %s without cancelling Pi work", async (command) => {
		const { page } = await openPage("/");
		const prompts: string[] = [];
		await relayChatFixture(
			page,
			(ws) =>
				ws.onMessage((raw) => {
					const message = JSON.parse(String(raw));
					if (message.type === "init")
						ws.send(JSON.stringify({ type: "ready", sessionId: "switch-relay" }));
					if (message.type === "prompt") prompts.push(message.text);
				}),
			true,
		);
		try {
			await openRelayMenu(page);
			await expect
				.poll(() => page.getByRole("dialog", { name: "Relay", exact: true }).count())
				.toBe(1);
			await send(page, command);
			await expect
				.poll(() => page.getByRole("dialog", { name: "Relay", exact: true }).count())
				.toBe(0);
			const title =
				command === "/voicetest" ? "Browser voice test" : "Trial A — streaming Pi voice";
			await expect
				.poll(() => page.getByRole("dialog", { name: title, exact: true }).count())
				.toBe(1);
			expect(prompts.some((text) => /^\/relay (cancel|stop)/.test(text))).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("never sends a voice prompt if the Pi extension is absent", async () => {
		const { page } = await openPage("/");
		await expect.poll(() => page.locator("#model-picker").innerText()).toContain("Model");
		const prompts: string[] = [];
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init") {
					ws.send(JSON.stringify({ type: "ready", sessionId: "not-a-voice-session" }));
				} else if (message.type === "getCapabilities") {
					ws.send(JSON.stringify({ type: "capabilities", commands: [] }));
				} else if (message.type === "prompt") prompts.push(message.text);
			});
		});
		try {
			await send(page, "/voicetest");
			const dialog = page.getByRole("dialog", { name: "Browser voice test" });
			await expect.poll(() => dialog.innerText()).toContain("not installed");
			expect(prompts).toEqual([]);
			expect(await dialog.getByRole("button", { name: "Start microphone" }).isDisabled()).toBe(
				true,
			);
		} finally {
			await page.close();
		}
	});

	it("resumes Relay after a legacy preference without replaying work or implicitly cancelling the job", async () => {
		const { page } = await openPage("/");
		await page.evaluate(() => localStorage.setItem("acb-relay-voice-engine", "legacy"));
		await expect.poll(() => page.locator("#model-picker").innerText()).toContain("Model");
		const inits: Array<Record<string, unknown>> = [];
		const prompts: string[] = [];
		let cancelled = false;
		let aborts = 0;
		let kokoroRequests = 0;
		await page.route("**/api/tts/zonos-relay-stream", (route) => route.abort());
		await page.route(/\/api\/tts\/(kokoro|relay)-stream$/, (route) => {
			kokoroRequests++;
			return route.abort();
		});
		await relayChatFixture(page, (ws) => {
			const native = (event: Record<string, unknown>) =>
				ws.send(JSON.stringify({ type: "event", event }));
			const custom = (details: Record<string, unknown>) =>
				native({
					type: "message_end",
					message: { role: "custom", customType: "acb-relay", details },
				});
			const job = () =>
				custom({
					kind: "job",
					uncertain: false,
					job: {
						id: "relay-worker-1",
						title: "Read-only fixture",
						status: cancelled ? "stopped" : "needs_input",
						updatedAt: "2026-11-05T00:00:00Z",
						summary: cancelled ? "Cancelled" : "Which option?",
					},
				});
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init") {
					inits.push(message);
					ws.send(JSON.stringify({ type: "ready", sessionId: "relay-session-1" }));
					if (message.sessionId)
						ws.send(
							JSON.stringify({
								type: "transcript",
								messages: [
									{ role: "user", content: "Inspect the fixture" },
									{ role: "assistant", content: [{ type: "text", text: "Your saved answer." }] },
								],
							}),
						);
				} else if (message.type === "getCapabilities")
					ws.send(JSON.stringify({ type: "capabilities", commands: [{ name: "relay" }] }));
				else if (message.type === "prompt") {
					prompts.push(message.text);
					if (message.text.startsWith("/relay start")) {
						custom({
							kind: "ready",
							model: "venice/deepseek-v4-1-flash-1017",
							workerModel: { provider: "openai", modelId: "work-model", thinkingLevel: "high" },
						});
						if (prompts.includes("Inspect the fixture")) job();
					} else if (message.text === "Inspect the fixture") {
						native({
							type: "message_end",
							message: { role: "user", content: message.text },
						});
						native({ type: "message_start", message: { role: "assistant" } });
						native({
							type: "message_update",
							assistantMessageEvent: {
								type: "text_delta",
								delta: "The worker needs your choice. ",
							},
						});
						native({
							type: "message_end",
							message: {
								role: "assistant",
								content: [{ type: "text", text: "The worker needs your choice." }],
							},
						});
						job();
					} else if (message.text === "/relay cancel") {
						cancelled = true;
						job();
					}
				} else if (message.type === "abort") aborts++;
			});
		});
		try {
			await page.setViewportSize({ width: 390, height: 844 });
			expect(await page.locator("#header-relay").count()).toBe(0);
			await page.locator("#attach-btn").click();
			const relayButton = page.locator("#plus-menu-relay");
			expect(await relayButton.isVisible()).toBe(true);
			expect(await relayButton.locator("svg.icon").count()).toBe(1);
			await page.locator("#attach-btn").click();
			await page.locator("#input").fill("Keep my source draft");
			await openRelayMenu(page, { modifiers: ["Shift"] });
			let dialog = page.getByRole("dialog", { name: "Relay", exact: true });
			await expect
				.poll(() => dialog.innerText())
				.toContain("Delegated work: work-model · thinking high");
			expect(new URL(page.url()).pathname).toBe("/s/relay-session-1");
			expect(await page.locator("#input").inputValue()).toBe("");
			expect(
				await page.evaluate(() =>
					Object.values(localStorage).some(
						(v) => typeof v === "string" && v.includes("Keep my source draft"),
					),
				),
			).toBe(true);
			await page.locator("#input").fill("Inspect the fixture");
			await page.locator("#send-btn").click();
			await expect
				.poll(() => messages(page).innerText())
				.toContain("The worker needs your choice.");
			expect(await dialog.locator(".relay-job").innerText()).toContain("Not live progress");
			await expect.poll(() => dialog.locator(".voice-test-status").innerText()).toMatch(/^Error:/);
			expect(kokoroRequests).toBe(0); // Failed synthesis does not fall back.
			await dialog.getByRole("button", { name: "Stop speaking", exact: true }).click();
			await dialog.getByRole("button", { name: "Close Relay", exact: true }).click();
			expect(cancelled).toBe(false);
			await send(page, "/relay");
			dialog = page.getByRole("dialog", { name: "Relay", exact: true });
			await expect
				.poll(() => messages(page).innerText())
				.toContain("The worker needs your choice.");
			expect(inits).toHaveLength(1); // Reopening controls does not reattach/reset the thread.
			expect(prompts.filter((p) => p === "Inspect the fixture")).toHaveLength(1);
			expect(aborts).toBe(0);
			await dialog.getByRole("button", { name: "Cancel work job", exact: true }).click();
			await expect
				.poll(() => dialog.locator(".relay-job").innerText())
				.toContain("Recorded: stopped");
			expect(cancelled).toBe(true);
			expect(await dialog.getByRole("button", { name: "New Relay conversation" }).isVisible()).toBe(
				true,
			);
			await dialog.getByRole("button", { name: "New Relay conversation" }).click();
			await expect.poll(() => inits.length).toBe(2);
			expect(inits.at(-1)?.sessionId).toBeUndefined();
			await expect
				.poll(() => page.getByRole("dialog", { name: "Relay", exact: true }).innerText())
				.toContain("Delegated work: work-model · thinking high");
			expect(new URL(page.url()).pathname).toBe("/s/relay-session-1-fresh-2");
			const beforeExit = prompts.length;
			await page.setViewportSize({ width: 1280, height: 900 });
			if ((await page.locator("#menu-toggle").getAttribute("aria-expanded")) !== "true")
				await page.locator("#menu-toggle").click();
			await page.locator(".new-chat-btn").click();
			await expect.poll(() => inits.length).toBe(3);
			await expect.poll(() => page.locator("#relay-voice-ui").count()).toBe(0);
			expect(prompts).toHaveLength(beforeExit); // Leaving is a view change, not abort/start/work.
			await expect.poll(() => page.locator("#input").isEnabled()).toBe(true);
		} finally {
			await page.close();
		}
	});

	it("attaches Relay to the currently open chat on #plus-menu-relay click (empty or with messages) and starts fresh on Shift+click", async () => {
		const { page } = await openPage("/");
		const inits: Array<Record<string, unknown>> = [];
		const startPrompts: string[] = [];
		await relayChatFixture(page, (ws) => {
			const native = (event: Record<string, unknown>) =>
				ws.send(JSON.stringify({ type: "event", event }));
			const custom = (details: Record<string, unknown>) =>
				native({
					type: "message_end",
					message: { role: "custom", customType: "acb-relay", details },
				});
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init") {
					inits.push(message);
					ws.send(JSON.stringify({ type: "ready", sessionId: "relay-fresh" }));
				} else if (message.type === "getCapabilities") {
					ws.send(JSON.stringify({ type: "capabilities", commands: [{ name: "relay" }] }));
				} else if (message.type === "prompt") {
					if (message.text.startsWith("/relay start")) {
						startPrompts.push(message.text);
						custom({
							kind: "ready",
							model: "venice/deepseek-v4-1-flash-1214",
							workerModel: { provider: "zai", modelId: "glm-5.2", thinkingLevel: "off" },
						});
					} else {
						native({ type: "message_end", message: { role: "user", content: message.text } });
						native({ type: "message_start", message: { role: "assistant" } });
						native({
							type: "message_end",
							message: { role: "assistant", content: "Continuing in this chat." },
						});
					}
				}
			});
		});
		try {
			// Empty open chat with an older remembered Relay session: plain click continues in this empty chat.
			await page.evaluate(() => localStorage.setItem("acb-relay-session", "remembered-relay"));
			await page.locator("#attach-btn").click();
			const relayButton = page.locator("#plus-menu-relay");
			expect(await relayButton.getAttribute("title")).toBe(
				"Relay (/relay · Shift-click for new Relay chat)",
			);
			await relayButton.click();
			const dialog = page.getByRole("dialog", { name: "Relay", exact: true });
			await expect.poll(() => dialog.innerText()).toContain("Ready —");
			expect(inits).toHaveLength(0);
			expect(new URL(page.url()).pathname).toBe("/s/relay-source-chat");
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-session"))).toBe(
				"relay-source-chat",
			);

			// Minimise and plain-click Relay in + menu: reveals controls without starting a new session.
			await dialog.getByRole("button", { name: "Minimise voice controls", exact: true }).click();
			expect(await dialog.isVisible()).toBe(false);
			await openRelayMenu(page);
			expect(await dialog.isVisible()).toBe(true);
			expect(inits).toHaveLength(0);

			// Send a message, end voice, set a different saved Relay session, and plain-click Relay:
			// still continues in this exact open chat.
			await dialog.getByRole("button", { name: "End voice", exact: true }).click();
			await send(page, "Stay in this chat");
			await expect.poll(() => messages(page).innerText()).toContain("Continuing in this chat.");
			await page.evaluate(() => localStorage.setItem("acb-relay-session", "other-relay"));
			await openRelayMenu(page);
			await expect.poll(() => dialog.innerText()).toContain("Ready —");
			expect(inits).toHaveLength(0);
			expect(new URL(page.url()).pathname).toBe("/s/relay-source-chat");
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-session"))).toBe(
				"relay-source-chat",
			);

			// Shift+click Relay in + menu starts a fresh Relay session and preserves the captured worker model.
			await openRelayMenu(page, { modifiers: ["Shift"] });
			await expect.poll(() => inits.length).toBe(1);
			expect(inits[0].sessionId).toBeUndefined();
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/relay-fresh");
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-session"))).toBeNull();
			await expect.poll(() => startPrompts.length).toBe(3);
			expect(startPrompts[2]).toBe("/relay start zai/glm-5.2 off");
		} finally {
			await page.close();
		}
	});

	it("cleans streamed Markdown before splitting speech, including split formatting and list markers", async () => {
		const { page } = await openPage("/");
		try {
			const bundle = await build({
				stdin: {
					contents:
						'import { SpokenMarkdown } from "./src/client/spoken-markdown.ts"; globalThis.TestSpokenMarkdown = SpokenMarkdown;',
					resolveDir: root,
				},
				bundle: true,
				write: false,
				format: "iife",
				platform: "browser",
			});
			await page.route("**/__test-spoken-markdown.js", (route) =>
				route.fulfill({
					contentType: "text/javascript",
					body: bundle.outputFiles[0].text,
				}),
			);
			await page.addScriptTag({ url: "/__test-spoken-markdown.js" });
			const render = (source: string) =>
				page.evaluate(`(() => {
				const speech = new TestSpokenMarkdown(), chunks = [];
				for (const character of ${JSON.stringify(source)}) chunks.push(...speech.push(character));
				chunks.push(...speech.push("", true));
				return chunks;
			})()`);
			expect(await render("**Hello. World.** ")).toEqual(["Hello.", "World."]);
			expect(
				await render(
					"# Status\n\n1. **Ready.**\n2. [Read the guide](https://example.com/private). ",
				),
			).toEqual(["Status Ready.", "Read the guide."]);
			expect(await render("- First.\n- Second. ")).toEqual(["First.", "Second."]);
			expect(await render("```text\n" + "not spoken.\n".repeat(10) + "```\nDone. ")).toEqual([
				"[code block] Done.",
			]);
			expect(await render("Use `sensor_home` and compute 5 * 3 = 15. ")).toEqual([
				"Use sensor_home and compute 5 * 3 = 15.",
			]);
			expect(
				await render("Read [the guide][ref].\n\n[ref]: https://example.com/private\n"),
			).toEqual(["Read the guide."]);
			expect(await render("---\n\n![A diagram](https://example.com/image.png) ")).toEqual([
				"A diagram",
			]);
		} finally {
			await page.close();
		}
	});

	it("trials streaming Pi speech with ZONOS3-Mini, rejects retired engines, and leaves production Relay untouched", async () => {
		const { page } = await openPage("/");
		const prompts: string[] = [],
			controls: string[] = [],
			tts: string[] = [];
		const inits: Record<string, unknown>[] = [];
		const contexts = new Map<string, string>();
		let kokoroRequests = 0;
		let native: (event: object) => void = () => {};
		await page.route(/\/api\/tts\/(kokoro|relay)-stream$/, (route) => {
			kokoroRequests++;
			return route.abort();
		});
		await page.route("**/api/tts/zonos-relay-stream", async (route) => {
			const { text } = route.request().postDataJSON() as { text: string };
			const firstTurn = tts.length === 0;
			tts.push(text);
			// Keep the first turn playing long enough for Stop speaking to interrupt it;
			// let the second turn finish promptly to verify complete aligned playback.
			await route.fulfill(zonosSpeechFixture(text, firstTurn ? 176_400 : 8820));
		});
		await page.evaluate(() => {
			localStorage.setItem("acb-relay-session", "keep-production-session");
			localStorage.setItem("acb-relay-voice-engine", "server4");
			localStorage.setItem("acb-relay-trial-engine", "kokoro");
		});
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			native = (event) => ws.send(JSON.stringify({ type: "event", event }));
			const custom = (details: object) =>
				native({
					type: "message_end",
					message: { role: "custom", customType: "acb-relay", details },
				});
			ws.onMessage((raw) => {
				const m = JSON.parse(String(raw));
				if (m.type === "init") {
					inits.push(m);
					ws.send(JSON.stringify({ type: "ready", sessionId: "stream-trial-session" }));
					if (m.sessionId)
						ws.send(
							JSON.stringify({
								type: "transcript",
								messages: [{ role: "assistant", content: "Saved, not replayed." }],
							}),
						);
				} else if (m.type === "getCapabilities")
					ws.send(JSON.stringify({ type: "capabilities", commands: [{ name: "relay" }] }));
				else if (m.type === "prompt") {
					prompts.push(m.text);
					if (m.text.startsWith("/relay start"))
						custom({
							kind: "ready",
							model: "venice/deepseek-v4-1-flash-1017",
							workerModel: { provider: "venice", modelId: "fixture", thinkingLevel: "off" },
						});
					const [, action, id, encoded] = m.text.split(" ");
					if (action === "voice-context")
						contexts.set(id, JSON.parse(Buffer.from(encoded, "base64url").toString()).text);
					if (action === "voice-request") {
						native({ type: "message_end", message: { role: "user", content: contexts.get(id) } });
						native({ type: "message_start", message: { role: "assistant" } });
						native({
							type: "message_update",
							assistantMessageEvent: {
								type: "text_delta",
								delta: "### Greeting\n\n**The first streamed sentence is ready.** ",
							},
						});
					}
				} else controls.push(m.type);
			});
		});
		try {
			let dialog = page.getByRole("dialog", { name: "Trial A — streaming Pi voice", exact: true });
			const errors = messages(page).locator(".row-error");
			for (const [index, arg] of ["kokoro", "legacy"].entries()) {
				await send(page, `/relaytrial ${arg}`);
				await expect.poll(() => errors.count()).toBe(index + 1);
				expect(await errors.last().innerText()).toContain(
					"/relaytrial only uses ZONOS3-Mini. Use /relaytrial without an engine argument.",
				);
				expect(await dialog.count()).toBe(0);
			}
			expect(inits).toEqual([]);
			await send(page, "/relaytrial");
			await expect.poll(() => dialog.innerText()).toContain("Ready —");
			expect(await dialog.innerText()).toContain("ZONOS3-Mini reads the replies aloud");
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-trial-engine"))).toBe(
				"zonos3",
			);
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-voice-engine"))).toBe(
				"server4",
			);
			expect(inits[0].sessionId).toBeUndefined();
			expect(await dialog.locator("iframe").count()).toBe(0);
			await dialog.getByRole("textbox", { name: "Relay message" }).fill("Read a harmless fixture");
			await dialog.getByRole("button", { name: "Send text", exact: true }).click();
			await expect.poll(() => tts.length).toBe(1); // No message_end or agent_settled was sent.
			await expect
				.poll(() => dialog.locator(".voice-test-status").innerText())
				.toContain("Speaking");
			await dialog.getByRole("button", { name: "Stop speaking", exact: true }).click();
			await expect.poll(() => prompts.some((p) => p.startsWith("/relay voice-heard "))).toBe(true);
			const heard = prompts.find((p) => p.startsWith("/relay voice-heard "))!;
			const heardText = JSON.parse(Buffer.from(heard.split(" ")[3], "base64url").toString()).text;
			expect(heardText).toContain("ZONOS3-Mini synthesis alignment");
			expect(heardText).toContain("interrupted/stopped");
			expect(heardText).toContain("Do not assume remaining generated text was played.");
			native({ type: "message_start", message: { role: "assistant" } });
			native({
				type: "message_update",
				assistantMessageEvent: {
					type: "text_delta",
					delta: "This old tool reply must remain silent. ",
				},
			});
			native({
				type: "message_end",
				message: { role: "assistant", content: "This old tool reply must remain silent." },
			});
			expect(controls).not.toContain("abort");
			await dialog.getByRole("button", { name: "Stop current Pi turn", exact: true }).click();
			await expect.poll(() => controls.filter((c) => c === "abort").length).toBe(1);
			await dialog.getByRole("textbox", { name: "Relay message" }).fill("Another harmless fixture");
			await dialog.getByRole("button", { name: "Send text", exact: true }).click();
			await expect.poll(() => tts.length).toBe(2);
			native({
				type: "message_end",
				message: {
					role: "assistant",
					content: "### Greeting\n\n**The first streamed sentence is ready.**",
				},
			});
			await expect
				.poll(() =>
					prompts.some((p) => {
						if (!p.startsWith("/relay voice-heard ")) return false;
						const text = JSON.parse(Buffer.from(p.split(" ")[3], "base64url").toString()).text;
						return (
							text.includes("ZONOS3-Mini synthesis alignment") &&
							text.includes("completed") &&
							text.includes("Greeting The first streamed sentence is ready.") &&
							!text.includes("**")
						);
					}),
				)
				.toBe(true);
			await dialog
				.getByRole("button", { name: "Close Trial A — streaming Pi voice", exact: true })
				.click();
			expect(tts).toEqual([
				"Greeting The first streamed sentence is ready.",
				"Greeting The first streamed sentence is ready.",
			]);
			expect(kokoroRequests).toBe(0);
			expect(prompts).not.toContain("/relay cancel");
			await page.evaluate(() => localStorage.setItem("acb-relay-trial-engine", "lfm-tts"));
			await send(page, "/relaytrial");
			dialog = page.getByRole("dialog", { name: "Trial A — streaming Pi voice", exact: true });
			await expect
				.poll(() => dialog.getByRole("log").innerText())
				.toContain("Saved, not replayed.");
			expect(await dialog.innerText()).toContain("ZONOS3-Mini reads the replies aloud");
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-trial-engine"))).toBe(
				"zonos3",
			);
			expect(
				await dialog.getByRole("button", { name: /Use .*TTS|Kokoro|LFM|Server4/ }).count(),
			).toBe(0);
			expect(inits.at(-1)?.sessionId).toBe("stream-trial-session");
			expect(tts).toHaveLength(2);
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-session"))).toBe(
				"keep-production-session",
			);
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-voice-engine"))).toBe(
				"server4",
			);
			await dialog
				.getByRole("button", { name: "Close Trial A — streaming Pi voice", exact: true })
				.click();
		} finally {
			await page.close();
		}
	});

	it("opens ZONOS-only Relay and rejects old or crafted engine arguments without starting a thread", async () => {
		const { page } = await openPage("/");
		const prompts: string[] = [],
			controls: string[] = [];
		await page.evaluate(() => localStorage.setItem("acb-relay-session", "zonos3-default-session"));
		await relayChatFixture(page, (ws) =>
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init")
					ws.send(JSON.stringify({ type: "ready", sessionId: "zonos3-default-session" }));
				else if (message.type === "getCapabilities")
					ws.send(JSON.stringify({ type: "capabilities", commands: [{ name: "relay" }] }));
				else if (message.type === "prompt") {
					prompts.push(message.text);
					if (message.text.startsWith("/relay start"))
						ws.send(
							JSON.stringify({
								type: "event",
								event: {
									type: "message_end",
									message: {
										role: "custom",
										customType: "acb-relay",
										details: {
											kind: "ready",
											model: "fixture",
											workerModel: { provider: "venice", modelId: "fixture", thinkingLevel: "off" },
										},
									},
								},
							}),
						);
				} else controls.push(message.type);
			}),
		);
		try {
			const dialog = page.getByRole("dialog", { name: "Relay", exact: true });
			const errors = messages(page).locator(".row-error");
			for (const [index, arg] of [
				"kokoro",
				"KOKORO-TTS",
				"legacy",
				"zonos3 new kokoro",
			].entries()) {
				await send(page, `/relay ${arg}`);
				await expect.poll(() => errors.count()).toBe(index + 1);
				expect(await errors.last().innerText()).toContain("Relay only uses ZONOS3-Mini");
				expect(await dialog.count()).toBe(0);
			}
			expect(prompts).toEqual([]);
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-session"))).toBe(
				"zonos3-default-session",
			);
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-voice-engine"))).toBeNull();
			await send(page, "/relay zonos3");
			await expect.poll(() => dialog.innerText()).toContain("ZONOS3-Mini reads the replies aloud");
			await expect.poll(() => dialog.innerText()).toContain("Ready —");
			await send(page, "/relay legacy");
			expect(await dialog.isVisible()).toBe(true);
			expect(await dialog.innerText()).toContain("ZONOS3-Mini reads the replies aloud");
			expect(prompts).toHaveLength(1);
			expect(controls).not.toContain("abort");
			await dialog.getByRole("button", { name: "End voice", exact: true }).click();
		} finally {
			await page.close();
		}
	});

	it("migrates Kokoro without changing the chat and plays only new aligned speech at the saved speed", async () => {
		const { page } = await openPage("/");
		let finishReply = () => {};
		const inits: Array<Record<string, unknown>> = [],
			prompts: string[] = [],
			ttsRequests: Array<{ text: string; speed: number }> = [],
			kokoroRequests: string[] = [];
		await page.evaluate(() => {
			localStorage.setItem("acb-relay-session", "saved-relay-session");
			localStorage.setItem("acb-relay-voice-engine", "kokoro");
			localStorage.setItem("acb-relay-trial-engine", "kokoro");
			localStorage.setItem("acb:prefs:saved-relay-session", JSON.stringify({ ttsSpeed: 0.85 }));
		});
		await page.route(/\/api\/tts\/(kokoro|relay)-stream$/, (route) => {
			kokoroRequests.push(route.request().url());
			return route.abort();
		});
		await page.route("**/api/tts/zonos-relay-stream*", (route) => {
			const request = route.request().postDataJSON() as { text: string; speed: number };
			ttsRequests.push(request);
			return route.fulfill(zonosSpeechFixture(request.text));
		});
		await relayChatFixture(
			page,
			(ws) => {
				const native = (event: object) => ws.send(JSON.stringify({ type: "event", event }));
				const custom = (details: object) =>
					native({
						type: "message_end",
						message: { role: "custom", customType: "acb-relay", details },
					});
				ws.onMessage((raw) => {
					const m = JSON.parse(String(raw));
					if (m.type === "init") {
						inits.push(m);
						ws.send(JSON.stringify({ type: "ready", sessionId: m.sessionId ?? "fresh" }));
					} else if (m.type === "getCapabilities") {
						ws.send(JSON.stringify({ type: "capabilities", commands: [{ name: "relay" }] }));
					} else if (m.type === "prompt") {
						prompts.push(m.text);
						if (m.text.startsWith("/relay start")) {
							custom({
								kind: "ready",
								model: "venice/deepseek-v4-1-flash-1017",
								workerModel: { provider: "venice", modelId: "fixture", thinkingLevel: "off" },
							});
						} else if (m.text === "Ping" || m.text.startsWith("/relay voice-request ")) {
							native({ type: "message_end", message: { role: "user", content: "Ping" } });
							native({ type: "message_start", message: { role: "assistant" } });
							native({
								type: "message_update",
								assistantMessageEvent: { type: "text_delta", delta: "**Ready on mobile.** " },
							});
							finishReply = () =>
								native({
									type: "message_end",
									message: { role: "assistant", content: "**Ready on mobile.**" },
								});
						}
					}
				});
			},
			false,
			{
				sessionId: "saved-relay-session",
				messages: [
					{
						role: "assistant",
						content:
							"**Saved history** stays silent.\n\n" +
							Array.from({ length: 40 }, (_, i) => `Saved line ${i}`).join("\n\n"),
					},
				],
			},
		);
		try {
			await page.setViewportSize({ width: 390, height: 844 });
			await openRelayMenu(page);
			const dialog = page.getByRole("dialog", { name: "Relay", exact: true });
			expect(inits).toHaveLength(0);
			expect(new URL(page.url()).pathname).toBe("/s/saved-relay-session");
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-voice-engine"))).toBe(
				"zonos3",
			);
			const settings = dialog.getByRole("button", { name: "Voice settings & details" });
			expect(await settings.getAttribute("aria-expanded")).toBe("false");
			await settings.focus();
			await page.keyboard.press("Enter");
			expect(await settings.getAttribute("aria-expanded")).toBe("true");
			expect(
				await dialog.getByRole("button", { name: /Use .*TTS|Use Pi|Kokoro|legacy/ }).count(),
			).toBe(0);
			expect(await page.evaluate(() => localStorage.getItem("acb-relay-trial-engine"))).toBe(
				"kokoro",
			);
			await settings.click();
			await expect.poll(() => dialog.innerText()).toContain("Ready —");
			expect(await dialog.locator("iframe").count()).toBe(0);
			expect(ttsRequests).toHaveLength(0); // Saved history is never replayed.
			expect(await dialog.locator(".voice-test-model").first().innerText()).toBe(
				"Answers & tools: DeepSeek Flash · thinking off",
			);
			expect(await dialog.locator(".voice-test-model").last().innerText()).toContain(
				"Delegated work: fixture · thinking off (when requested)",
			);
			expect(await dialog.locator(".voice-test-help").innerText()).toContain(
				"Up to 2 minutes per turn",
			);
			expect(await dialog.locator(".voice-test-mic-state").innerText()).toBe("Microphone off");
			const micButton = dialog.getByRole("button", { name: "Start microphone", exact: true });
			expect(Math.round((await micButton.boundingBox())!.height)).toBeGreaterThanOrEqual(44);
			expect(await dialog.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe(
				"rgba(0, 0, 0, 0)",
			);
			await dialog.getByRole("button", { name: "Voice settings & details" }).click();
			expect(
				await dialog.getByRole("button", { name: "Stop current Pi turn", exact: true }).isVisible(),
			).toBe(true);
			const noOverflow = await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1);
			expect(noOverflow).toBe(true);
			await dialog.getByRole("button", { name: "Voice settings & details" }).click();
			expect(
				await dialog.getByRole("button", { name: "Stop speaking", exact: true }).isVisible(),
			).toBe(true);
			const pauseBtn = dialog.getByRole("button", { name: "Pause voice", exact: true });
			expect(await pauseBtn.isVisible()).toBe(true);
			expect(await pauseBtn.getAttribute("aria-pressed")).toBe("false");
			await pauseBtn.click();
			await expect
				.poll(() => dialog.locator(".voice-test-status").innerText())
				.toBe("Paused — microphone muted; Pi work continues.");
			const resumeBtn = dialog.getByRole("button", { name: "Resume voice", exact: true });
			expect(await resumeBtn.getAttribute("aria-pressed")).toBe("true");
			// Minimise to collapsed strip and resume from the strip button:
			await dialog.getByRole("button", { name: "Minimise voice controls", exact: true }).click();
			const stripResume = page.locator(".relay-voice-strip").getByRole("button", {
				name: "Resume voice",
				exact: true,
			});
			expect(await stripResume.isVisible()).toBe(true);
			await stripResume.click();
			await expect
				.poll(() =>
					page
						.locator(".relay-voice-strip")
						.getByRole("button", { name: "Pause voice", exact: true })
						.getAttribute("aria-pressed"),
				)
				.toBe("false");
			await page.locator(".relay-voice-toggle").click();

			await page.locator("#input").fill("Ping");
			await page.locator("#send-btn").click();
			await expect.poll(() => ttsRequests.length > 0).toBe(true);
			// The normal composer scrolls to our own input; later model updates
			// must not yank us away after we choose to read older messages.
			await messages(page).evaluate((node) => {
				node.scrollTop = 0;
			});
			finishReply();
			expect(ttsRequests[0]).toEqual({ text: "Ready on mobile.", speed: 0.85 });
			expect(kokoroRequests).toEqual([]);
			await expect
				.poll(() =>
					prompts.some((p) => {
						if (!p.startsWith("/relay voice-heard ")) return false;
						const decoded = JSON.parse(Buffer.from(p.split(" ")[3], "base64url").toString()).text;
						return (
							decoded.includes("ZONOS3-Mini synthesis alignment") &&
							decoded.includes("ms played, completed") &&
							decoded.includes("Ready on mobile.")
						);
					}),
				)
				.toBe(true);
			expect(await messages(page).evaluate((node) => node.scrollTop)).toBe(0);
			expect(await messages(page).locator(".row-user").count()).toBe(1); // Typed echo is not duplicated.
			await page.setViewportSize({ width: 1440, height: 1000 });
			await expect
				.poll(async () => {
					const drawer = await dialog.boundingBox();
					const main = await page.locator("main").boundingBox();
					return Boolean(drawer && main && drawer.x >= main.x + main.width);
				})
				.toBe(true);
			await dialog.getByRole("button", { name: "End voice", exact: true }).click();
			expect(await dialog.count()).toBe(0);
			expect(new URL(page.url()).pathname).toBe("/s/saved-relay-session");
			expect(await messages(page).innerText()).toContain("Ready on mobile.");
		} finally {
			await page.close();
		}
	});

	it.each([
		"connection error",
		"wrong thread",
	])("keeps Relay closable after %s without starting or cancelling work", async (failure) => {
		const { page } = await openPage("/");
		const sent: string[] = [];
		await page.evaluate(() => localStorage.setItem("acb-relay-voice-engine", "lfm-tts"));
		await relayChatFixture(
			page,
			(ws) => {
				ws.onMessage((raw) => {
					const message = JSON.parse(String(raw));
					sent.push(message.type);
					if (message.type === "init")
						ws.send(
							JSON.stringify(
								failure === "connection error"
									? { type: "error", message: "Fixture connection unavailable" }
									: { type: "ready", sessionId: "relay-source-chat" },
							),
						);
				});
			},
			true,
		);
		try {
			await openRelayMenu(page, { modifiers: ["Shift"] });
			const dialog = page.getByRole("dialog", { name: "Relay", exact: true });
			await expect
				.poll(() => dialog.locator(".voice-test-status").innerText())
				.toContain(
					failure === "connection error"
						? "Fixture connection unavailable"
						: "Relay did not open the requested thread",
				);
			expect(
				await dialog.getByRole("button", { name: "Start microphone", exact: true }).isDisabled(),
			).toBe(true);
			expect(await dialog.getByRole("button", { name: "End voice", exact: true }).isEnabled()).toBe(
				true,
			);
			await dialog.getByRole("button", { name: "End voice", exact: true }).click();
			expect(await dialog.count()).toBe(0);
			await expect.poll(() => page.locator("#input").isEnabled()).toBe(true);
			expect(new URL(page.url()).pathname).toBe("/s/relay-source-chat");
			expect(sent.filter((type) => type === "prompt" || type === "abort")).toEqual([]);
		} finally {
			await page.close();
		}
	});

	it("sends a message, keeps sending after the socket drops", async () => {
		const { page, sockets } = await openPage("/");
		await send(page, "first question");
		await expect.poll(() => messages(page).innerText()).toContain("reply 1");
		expect(await messages(page).innerText()).toContain("first question");

		// Drop the connection the way a flaky network or a backgrounded phone does.
		const before = sockets.length;
		await sockets.at(-1)?.close({ code: 1001, reason: "test drop" });
		await expect.poll(() => sockets.length, { timeout: 15_000 }).toBeGreaterThan(before);

		await send(page, "second question");
		await expect.poll(() => messages(page).innerText()).toContain("reply 2");
		await page.close();
	});

	it("exposes model selection, pin, default and hide as separate keyboard buttons", async () => {
		const { page } = await openPage("/");
		try {
			await expect.poll(() => page.locator("#model-picker").innerText()).toContain("Model");
			await page.locator("#model-picker").click();
			const model = MODELS.at(-1)!;
			await page.getByRole("searchbox", { name: "Filter models" }).fill(model.id);
			const row = page.locator(`.model-row[data-model-id="${model.id}"]`).last();
			expect(await row.getAttribute("role")).toBeNull();
			expect(await row.locator(":scope > button").count()).toBe(4);
			const choose = row.locator("button.model-row-info");
			expect(await choose.locator("button").count()).toBe(0);
			await choose.focus();
			await page.keyboard.press("Enter");
			await expect.poll(() => page.locator(".model-picker-box").count()).toBe(0);
			await expect.poll(() => page.locator("#model-picker").innerText()).toContain(model.name);
		} finally {
			await page.close();
		}
	});

	it("hides a model across pickers without switching chats, and restores its pin", async () => {
		const { page } = await openPage("/");
		try {
			const [model, other] = MODELS;
			const alias = { ...model, provider: "local", name: "Same ID, different provider" };
			await page.route("**/api/models", (route) =>
				route.fulfill({ json: { models: [model, other, alias] } }),
			);
			await page.evaluate(
				(pins) => {
					localStorage.setItem("acb-pinned-models-v1", JSON.stringify(pins));
				},
				[model, other],
			);
			await page.reload();
			const header = page.locator("#model-picker");
			await expect.poll(() => header.innerText()).toBe(model.name);
			await header.click();
			const picker = page.getByRole("dialog", { name: "Choose model" });
			const filter = picker.getByRole("searchbox", { name: "Filter models" });
			await filter.fill(model.id);
			const option = picker.locator(
				`.model-row[data-model-id="${model.id}"][data-model-provider="zai"]`,
			);
			const hide = picker.getByRole("button", {
				name: `Hide ${model.name} from picker (zai)`,
				exact: true,
			});
			await hide.first().press("Enter");
			const undo = picker.getByRole("button", { name: "Undo", exact: true });
			expect(await undo.evaluate((node) => node === document.activeElement)).toBe(true);
			expect(await option.first().isVisible()).toBe(false);
			expect(
				await picker
					.getByRole("button", { name: /Same ID, different provider/ })
					.first()
					.isVisible(),
			).toBe(true);
			await undo.press("Enter");
			expect(await option.first().isVisible()).toBe(true);
			await hide.first().press("Enter");
			await picker.getByRole("button", { name: "Close", exact: true }).click();
			expect(await header.innerText()).toBe(model.name);

			await page.locator("#status-bar [data-status-model]").click();
			const pinned = page.getByRole("dialog", { name: "Pinned models" });
			expect(await pinned.locator(".model-row").count()).toBe(1);
			expect(await pinned.locator(".model-name").innerText()).toContain(other.name);
			await page.keyboard.press("Escape");
			await page.keyboard.press("Control+k");
			const switcher = page.locator("#quick-switcher-modal");
			await switcher.locator(".quick-switcher-input").fill(model.id);
			const results = switcher.locator(".quick-switcher-item");
			expect(await results.count()).toBe(1);
			expect(await results.first().innerText()).toContain(alias.name);

			await page.reload();
			await expect.poll(() => header.innerText()).toBe(model.name);
			await header.click();
			await picker.getByText("Hidden models (1)", { exact: true }).click();
			await picker
				.getByRole("button", { name: `Restore ${model.name} (zai)`, exact: true })
				.click();
			await filter.fill(model.id);
			expect(await option.first().isVisible()).toBe(true);
			expect(await option.first().locator(".model-pin-btn").innerText()).toBe("♥");
		} finally {
			await page.close();
		}
	});

	it("can restore hidden models even if every model is unavailable or hidden", async () => {
		const { page } = await openPage("/");
		try {
			const [model] = MODELS;
			let models: typeof MODELS = [];
			await page.route("**/api/models", (route) => route.fulfill({ json: { models } }));
			await page.evaluate(
				(entries) => {
					localStorage.setItem("acb-hidden-models-v1", JSON.stringify(entries));
				},
				[model, { id: "retired", provider: "other", name: "Retired model" }],
			);
			await page.reload();
			const header = page.locator("#model-picker");
			const picker = page.getByRole("dialog", { name: "Choose model" });
			await header.click();
			await picker.getByText("Hidden models (2)", { exact: true }).click();
			expect(await picker.getByText(/· Unavailable/).count()).toBe(2);
			await picker
				.getByRole("button", { name: "Restore Retired model (other)", exact: true })
				.click();
			expect(await picker.getByText("Hidden models (1)", { exact: true }).count()).toBe(1);

			models = [model];
			await page.reload();
			await expect.poll(() => header.innerText()).toBe(model.name);
			await header.click();
			await picker.getByText("All available models are hidden.", { exact: false }).waitFor();
			await picker.getByText("Hidden models (1)", { exact: true }).click();
			expect(await picker.getByText(/· Unavailable/).count()).toBe(0);
			await picker.getByRole("button", { name: "Restore all", exact: true }).click();
			expect(await picker.getByText("Hidden models (0)", { exact: true }).count()).toBe(1);
			expect(await picker.locator(".model-row").first().isVisible()).toBe(true);
		} finally {
			await page.close();
		}
	});

	it("shows which Server4 model is loaded and keeps switching in Settings", async () => {
		const { page } = await openPage("/");
		try {
			const qwen = {
				id: "qwen4-35b-a3b-ud-q3",
				provider: "local",
				name: "Qwen4",
				reasoning: false,
			};
			const muse = { ...qwen, id: "muse-glimmer-1.5-30b", name: "Muse Glimmer" };
			await page.route("**/api/models", (route) =>
				route.fulfill({ json: { models: [MODELS[0], muse, qwen] } }),
			);
			let chip = "Qwen4 35B · Poker";
			let summary = "Poker selected · Ready";
			const selections: object[] = [];
			const menuReplies: string[] = [];
			const prompts: string[] = [];
			await page.routeWebSocket(/\/api\/chat$/, (ws) => {
				const send = (frame: object) => ws.send(JSON.stringify(frame));
				ws.onMessage((raw) => {
					const message = JSON.parse(String(raw));
					if (message.type === "init") {
						send({
							type: "ready",
							sessionId: "local-ai-fixture",
							modelId: MODELS[0].id,
							provider: MODELS[0].provider,
							thinkingLevel: "off",
						});
					} else if (message.type === "getCapabilities") {
						send({ type: "capabilities", commands: [{ name: "localai", source: "extension" }] });
					} else if (message.type === "setModel") {
						selections.push({ modelId: message.modelId, provider: message.provider });
						send({
							type: "event",
							event: { type: "modelState", provider: message.provider, modelId: message.modelId },
						});
					} else if (message.type === "prompt") {
						prompts.push(message.text);
						if (message.text === "/localai report") {
							for (const [statusKey, statusText] of [
								["local-ai", summary],
								[`local-ai-model:${qwen.id}`, chip],
								[`local-ai-model:${muse.id}`, "Muse Glimmer 1.5 (not loaded)"],
							]) {
								send({
									type: "event",
									event: {
										type: "extension_ui_request",
										method: "setStatus",
										statusKey,
										statusText,
									},
								});
							}
						} else if (message.text === "/localai menu") {
							send({
								type: "event",
								event: {
									type: "extension_ui_request",
									id: "gpu-menu",
									method: "select",
									title: `Server4 GPU (shared) — ${summary}`,
									options: [
										"Switch to Muse Glimmer",
										"Switch to Qwen",
										"Switch to Poker",
										"Stop local AI",
									],
								},
							});
						}
					} else if (message.type === "extensionUiResponse") {
						menuReplies.push(message.value);
					}
				});
			});
			await page.reload();
			const header = page.locator("#model-picker");
			await expect.poll(() => header.innerText()).toBe(MODELS[0].name);
			await header.click();
			const picker = page.getByRole("dialog", { name: "Choose model" });
			await picker.getByRole("button", { name: "local models", exact: true }).click();
			const rows = picker.locator('.model-row[data-model-provider="local"]');
			expect(await rows.count()).toBe(2);
			await rows.filter({ hasText: "Muse Glimmer 1.5 (not loaded)" }).waitFor();
			const row = rows.filter({ hasText: "Qwen4" });
			await expect.poll(() => row.innerText()).toContain(chip);
			await row.locator(".model-row-info").click();
			await expect.poll(() => selections).toEqual([{ modelId: qwen.id, provider: qwen.provider }]);
			await expect.poll(() => page.locator("[data-status-model]").innerText()).toBe(chip);
			expect(prompts.every((command) => command === "/localai report")).toBe(true);

			await header.click();
			chip = "Qwen4 35B (stopped)";
			summary = "Qwen selected · GPU stopped";
			// Simulate coming back after a CLI switch, without re-opening the picker.
			await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
			await expect.poll(() => row.innerText()).toContain(chip);
			await picker.getByRole("button", { name: "Close", exact: true }).last().click();
			await expect.poll(() => page.locator("[data-status-model]").innerText()).toBe(chip);

			await page.getByRole("button", { name: "Open settings", exact: true }).click();
			const settings = page.getByRole("dialog", { name: "Settings" });
			await settings.getByRole("button", { name: `Server4 GPU ${summary}` }).click();
			const controls = page.getByRole("dialog", { name: `Server4 GPU (shared) — ${summary}` });
			await controls
				.getByRole("option", { name: "Switch to Poker", exact: true })
				.click({ timeout: 4_000 });
			await expect.poll(() => menuReplies).toEqual(["Switch to Poker"]);
			expect(selections).toHaveLength(1);
		} finally {
			await page.close();
		}
	});

	it("uses one picker for Claude Code and Pi, and one Thinking setting", async () => {
		const { page } = await openPage("/");
		try {
			const choices = [
				{ id: "fable", label: "Fable · high", note: "May use paid usage credits on some plans" },
				{ id: "opus", label: "Opus 5.5 · high" },
				{ id: "sonnet", label: "Sonnet · high" },
				{ id: "haiku", label: "Haiku · high" },
			];
			let active: string | null = null;
			const requests: string[] = [];
			let completeSwitch: ((ok: boolean) => void) | undefined;
			await page.routeWebSocket(/\/api\/chat$/, (ws) => {
				const send = (frame: object) => ws.send(JSON.stringify(frame));
				const status = (statusKey: string, statusText?: string) =>
					send({
						type: "event",
						event: { type: "extension_ui_request", method: "setStatus", statusKey, statusText },
					});
				const publishChoices = () => {
					const activeChoice = choices.find((choice) => choice.id === active);
					status(
						"external-runner",
						JSON.stringify({
							runner: "Claude Code",
							active,
							activeLabel: activeChoice?.label ?? null,
							defaultLabel: choices[1].label,
							effort: active ? "high" : null,
							progress: null,
							models: choices,
							selectCommand: "/cc on",
							exitCommand: "/cc off",
							effortCommand: "/claude effort",
							effortLevels: ["low", "medium", "high", "xhigh", "max"],
							defaultCommand: "/cc default",
							stopCommand: "/cc stop",
						}),
					);
				};
				ws.onMessage((raw) => {
					const message = JSON.parse(String(raw));
					if (message.type === "init") {
						send({
							type: "ready",
							sessionId: "live-session-001",
							provider: "zai",
							modelId: "glm-5.2",
							thinkingLevel: "off",
						});
						publishChoices();
					} else if (message.type === "prompt") {
						requests.push(message.text);
						if (message.text.startsWith("/claude effort")) return;
						completeSwitch = (ok) => {
							if (ok) {
								active = message.text.startsWith("/cc on ") ? message.text.slice(7) : null;
								publishChoices();
							}
							send({ type: "sendResult", requestId: message.requestId, accepted: true });
						};
					}
				});
			});
			await page.reload();
			const header = page.locator("#model-picker");
			const input = page.locator("#input");
			await expect.poll(() => header.innerText()).toBe("Model 1");
			await header.click();
			const picker = page.getByRole("dialog", { name: "Choose model" });
			await picker.getByRole("button", { name: "Claude Code models", exact: true }).click();
			expect(
				await picker
					.getByRole("button", { name: /Fable.*may use paid usage credits/i })
					.isVisible(),
			).toBe(true);
			const sonnet = picker.getByRole("button", { name: "Sonnet · high", exact: true });
			await sonnet.focus();
			await page.keyboard.press("Enter");
			await expect.poll(() => requests.at(-1)).toBe("/cc on sonnet");
			expect(await input.isDisabled()).toBe(true);
			expect(await header.innerText()).toBe("Model 1");
			completeSwitch?.(true);
			await expect.poll(() => header.innerText()).toBe("Claude Code · Sonnet · high");
			await expect.poll(() => input.isEnabled()).toBe(true);
			// The bottom bar's thinking chip stays selectable and shows Claude Code's effort.
			const thinkChip = page.locator("#status-bar [data-status-think]");
			expect(await thinkChip.innerText()).toBe("think: high");
			await thinkChip.click();
			await page
				.getByRole("dialog", { name: "Thinking level" })
				.getByText("max", { exact: true })
				.click();
			await expect.poll(() => requests.at(-1)).toBe("/claude effort max");
			requests.pop();

			await page.reload();
			await expect.poll(() => header.innerText()).toBe("Claude Code · Sonnet · high");
			await page.getByTitle("Settings", { exact: true }).click();
			const settings = page.getByRole("dialog", { name: "Settings" });
			expect(await settings.getByText("Claude Code defaults", { exact: true }).count()).toBe(0);
			await settings.getByRole("button", { name: /^Thinking high/ }).click();
			// Claude Code uses the same Thinking picker; its extension applies the level.
			const thinking = page.getByRole("dialog", { name: "Thinking level" });
			expect(await thinking.locator(".model-row.active").innerText()).toBe("high");
			await thinking.getByText("max", { exact: true }).click();
			await expect.poll(() => requests.at(-1)).toBe("/claude effort max");
			requests.pop();
			await input.fill("Keep this draft");
			await page.locator("#status-bar [data-status-model]").click();
			expect(await sonnet.getAttribute("aria-current")).toBe("true");
			const previous = picker.locator('[data-model-id="glm-5.2"] .model-row-info');
			expect(await previous.getAttribute("aria-current")).toBeNull();
			await picker.getByRole("searchbox", { name: "Filter models" }).fill("glm-5.2");
			await previous.click();
			await expect.poll(() => requests.at(-1)).toBe("/cc off zai/glm-5.2");
			completeSwitch?.(false);
			await expect.poll(() => input.isEnabled()).toBe(true);
			expect(await input.inputValue()).toBe("Keep this draft");
			expect(await header.innerText()).toBe("Claude Code · Sonnet · high");

			await header.click();
			await picker.getByRole("searchbox", { name: "Filter models" }).fill("glm-5.2");
			await previous.click();
			await expect.poll(() => requests.length).toBe(3);
			completeSwitch?.(true);
			await expect.poll(() => header.innerText()).toBe("Model 1");
			await expect.poll(() => input.isEnabled()).toBe(true);
			expect(await input.inputValue()).toBe("Keep this draft");
		} finally {
			await page.close();
		}
	});

	it("pins and defaults Claude Code models, and shows a Claude Code prompt once", async () => {
		const { page } = await openPage("/");
		try {
			const requests: string[] = [];
			let active: string | null = null;
			await page.routeWebSocket(/\/api\/chat$/, (ws) => {
				const send = (frame: object) => ws.send(JSON.stringify(frame));
				const publish = () =>
					send({
						type: "event",
						event: {
							type: "extension_ui_request",
							method: "setStatus",
							statusKey: "external-runner",
							statusText: JSON.stringify({
								runner: "Claude Code",
								active,
								activeLabel: active ? "Opus 5.5 · high" : null,
								defaultLabel: "Sonnet · high",
								effort: active ? "high" : null,
								newChatDefault: "opus",
								progress: null,
								models: [
									{ id: "opus", label: "Opus 5.5 · high" },
									{ id: "sonnet", label: "Sonnet · high" },
								],
								selectCommand: "/cc on",
								exitCommand: "/cc off",
								effortCommand: "/claude effort",
								effortLevels: ["low", "medium", "high", "xhigh", "max"],
								defaultCommand: "/cc default",
								stopCommand: "/cc stop",
							}),
						},
					});
				ws.onMessage((raw) => {
					const message = JSON.parse(String(raw));
					if (message.type === "init") {
						send({
							type: "ready",
							sessionId: "runner-default-001",
							provider: "zai",
							modelId: "glm-5.2",
							thinkingLevel: "off",
						});
						publish();
					} else if (message.type === "prompt") {
						requests.push(message.text);
						if (message.text.startsWith("/cc on ")) {
							active = message.text.slice(7);
							publish();
						} else if (!message.text.startsWith("/")) {
							// claude-delegate echoes the prompt before pi confirms it.
							send({
								type: "event",
								event: {
									type: "message_start",
									message: {
										role: "custom",
										customType: "claude-prompt",
										content: message.text,
										details: { target: "Claude Code" },
									},
								},
							});
						}
						if (message.requestId) {
							send({
								type: "sendResult",
								requestId: message.requestId,
								accepted: true,
								disposition: "handled",
							});
						}
					}
				});
			});
			await page.reload();
			const header = page.locator("#model-picker");
			// A brand-new chat switches to the Claude Code new-chat default once.
			await expect.poll(() => requests).toEqual(["/cc on opus"]);
			await expect.poll(() => header.innerText()).toBe("Claude Code · Opus 5.5 · high");
			await page.locator("#input").fill("hello claude");
			await page.locator("#input").press("Enter");
			await expect.poll(() => requests.at(-1)).toBe("hello claude");
			await expect.poll(() => page.locator(".row-user").count()).toBe(1);
			expect(await page.locator(".row-user").innerText()).toContain("Claude Code");
			await header.click();
			const picker = page.getByRole("dialog", { name: "Choose model" });
			const opusRow = picker.locator('.model-row[data-model-id="opus"]').first();
			expect(await opusRow.locator(".model-default-btn").innerText()).toBe("★");
			await opusRow.locator(".model-hide-btn").click();
			expect(await picker.getByRole("status").innerText()).toContain(
				"Still used as a default for new chats.",
			);
			expect(await opusRow.isVisible()).toBe(false);
			expect(await header.innerText()).toBe("Claude Code · Opus 5.5 · high");
			expect(requests.at(-1)).toBe("hello claude");
			await picker.getByRole("button", { name: "Undo", exact: true }).click();
			expect(await opusRow.locator(".model-default-btn").innerText()).toBe("★");
			await picker.locator('.model-row[data-model-id="sonnet"] .model-default-btn').first().click();
			await expect.poll(() => requests.at(-1)).toBe("/cc default sonnet");
			await header.click();
			await page
				.getByRole("dialog", { name: "Choose model" })
				.locator('.model-row[data-model-id="sonnet"] .model-pin-btn')
				.first()
				.click();
			const pinned = page
				.getByRole("dialog", { name: "Choose model" })
				.getByRole("button", { name: "Pinned models", exact: true });
			expect(await pinned.count()).toBe(1);
		} finally {
			await page.close();
		}
	});

	it("pins beyond five models even when saved pins are unavailable, and preserves them on reload", async () => {
		const { page } = await openPage("/");
		const pin = (model: { id: string; provider: string }) => ({
			id: model.id,
			provider: model.provider,
		});
		const unavailable = [
			{ id: "removed-model", provider: "zai" },
			{ id: "old-model", provider: "removed-provider" },
		];
		const initialPins = [...MODELS.slice(0, 3).map(pin), ...unavailable];
		await page.evaluate((pins) => {
			localStorage.setItem("acb-pinned-models-v1", JSON.stringify(pins));
		}, initialPins);
		await page.reload();
		await expect.poll(() => page.locator("#model-picker").innerText()).toContain("Model");
		await page.locator("#model-picker").click();
		const pinned = page.locator(".model-group-title-pinned");
		const pinnedGroup = page.locator(".model-group").filter({ has: pinned });
		const providerGroup = page.locator(".model-group").filter({
			has: page.getByRole("button", { name: "zai models", exact: true }),
		});
		await expect.poll(() => pinned.textContent()).toBe("♥ Pinned · 3");
		expect(await providerGroup.locator(".model-row").count()).toBe(MODELS.length);
		const filter = page.getByRole("searchbox", { name: "Filter models" });
		for (const [i, model] of MODELS.entries()) {
			if (i < 3) continue;
			await filter.fill(model.id);
			await page.getByRole("button", { name: `Pin ${model.name} to the top`, exact: true }).click();
			await expect.poll(() => pinned.textContent()).toBe(`♥ Pinned · ${i + 1}`);
			expect(await providerGroup.locator(".model-row").count()).toBe(MODELS.length);
			expect(
				await page.locator(`[data-model-id="${model.id}"] .model-pin-btn.is-pinned`).count(),
			).toBe(2);
		}
		const savedPins = () =>
			page.evaluate(() => JSON.parse(localStorage.getItem("acb-pinned-models-v1") ?? "[]"));
		const expectedPins = [...initialPins, ...MODELS.slice(3).map(pin)];
		expect(await savedPins()).toEqual(expectedPins);

		await page.reload();
		await expect.poll(() => page.locator("#model-picker").innerText()).toContain("Model");
		await page.locator("#model-picker").click();
		await expect.poll(() => pinned.textContent()).toBe(`♥ Pinned · ${MODELS.length}`);
		expect(await providerGroup.locator(".model-row").count()).toBe(MODELS.length);
		// Either copy can unpin a model without removing it from its provider list.
		const last = MODELS.at(-1)!;
		for (const group of [pinnedGroup, providerGroup]) {
			await filter.fill(last.id);
			await group.getByRole("button", { name: `Unpin ${last.name}`, exact: true }).click();
			await expect.poll(() => pinned.textContent()).toBe(`♥ Pinned · ${MODELS.length - 1}`);
			expect(await savedPins()).toEqual(expectedPins.slice(0, -1));
			expect(await providerGroup.locator(".model-row").count()).toBe(MODELS.length);
			await filter.fill(last.id);
			await providerGroup
				.getByRole("button", { name: `Pin ${last.name} to the top`, exact: true })
				.click();
			await expect.poll(() => pinned.textContent()).toBe(`♥ Pinned · ${MODELS.length}`);
			expect(await savedPins()).toEqual(expectedPins);
		}
		await page.getByRole("button", { name: "Close", exact: true }).click({ timeout: 3000 });
		await page.locator("#status-bar [data-status-model]").click({ timeout: 3000 });
		const pinnedDialog = page.getByRole("dialog", { name: "Pinned models" });
		await expect.poll(() => pinnedDialog.locator(".model-row").count()).toBe(MODELS.length);
		await pinnedDialog.locator(`.model-row[data-model-id="${last.id}"]`).click({ timeout: 3000 });
		await expect
			.poll(() => page.locator("#status-bar [data-status-model]").textContent())
			.toBe(last.name);
		await page.locator("#status-bar [data-status-think]").click({ timeout: 3000 });
		const thinkDialog = page.getByRole("dialog", { name: "Thinking level" });
		await thinkDialog.locator(".model-row", { hasText: "low" }).click({ timeout: 3000 });
		await expect
			.poll(() => page.locator("#status-bar [data-status-think]").textContent())
			.toBe("think: low");
		await page.close();
	});

	it("keeps recently touched old files below genuinely recent conversations", async () => {
		const piCwd = join(tmp, "cwd");
		const dir = join(tmp, "sessions", `--${piCwd.slice(1).replace(/\//g, "-")}--`);
		const files: string[] = [];
		for (const [id, timestamp] of [
			["old-touched", "2026-01-02T00:00:00.000Z"],
			["recent-chat", "2026-01-03T00:00:00.000Z"],
		]) {
			const file = join(dir, `${id}.jsonl`);
			files.push(file);
			writeFileSync(
				file,
				[
					{ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: piCwd },
					{ type: "message", timestamp, message: { role: "user", content: id } },
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n"),
			);
		}
		// Simulate maintenance touching the older conversation most recently.
		utimesSync(files[1], new Date("2026-01-03"), new Date("2026-01-03"));
		utimesSync(files[0], new Date(), new Date());
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		try {
			const links = page.locator("#project-body-global .session-item-link");
			await expect.poll(() => links.count()).toBeGreaterThanOrEqual(3);
			const hrefs = await links.evaluateAll((rows) => rows.map((row) => row.getAttribute("href")));
			expect(hrefs.indexOf("/s/recent-chat")).toBeLessThan(hrefs.indexOf("/s/old-touched"));
			const meta = await page.locator('a[href="/s/old-touched"] .session-item-meta').innerText();
			expect(meta).toContain("Jan 2");
		} finally {
			await page.close();
			for (const file of files) rmSync(file);
		}
	});

	it("keeps normal Relay voice active while collapsed, retains paused speech and fences typed replacement", async () => {
		// Deterministic VAD onsets + delayed ASR exercise the actual UI input race.
		// This fixture is test-bundle-only; the existing smoke also starts real Silero.
		const vadFixture = join(tmp, "synthetic-vad.ts");
		writeFileSync(
			vadFixture,
			`
			export const MicVAD = { new: async (options) => {
				window.__inputRaceVad = options;
				return { start: async () => {}, destroy: async () => {} };
			}};
			export const utils = { encodeWAV: (samples) =>
				new TextEncoder().encode(JSON.stringify(Array.from(samples))).buffer };
		`,
		);
		const synthetic = await bundleClient(vadFixture);
		const { page } = await openPage("/", synthetic.js);
		const requests: Route[] = [];
		const contexts: string[] = [];
		const controls: string[] = [];
		await page.route("**/api/transcribe", (route) => {
			requests.push(route);
		});
		await relayChatFixture(page, (ws) => {
			const custom = (details: object) =>
				ws.send(
					JSON.stringify({
						type: "event",
						event: {
							type: "message_end",
							message: { role: "custom", customType: "acb-relay", details },
						},
					}),
				);
			ws.onMessage((raw) => {
				const m = JSON.parse(String(raw));
				if (m.type === "init")
					ws.send(JSON.stringify({ type: "ready", sessionId: "paused-speech-test" }));
				else if (m.type === "getCapabilities")
					ws.send(JSON.stringify({ type: "capabilities", commands: [{ name: "relay" }] }));
				else if (m.type === "abort") controls.push("abort");
				else if (m.type === "prompt") {
					controls.push(m.text);
					if (m.text.startsWith("/relay start"))
						custom({
							kind: "ready",
							model: "fixture",
							workerModel: { provider: "venice", modelId: "fixture", thinkingLevel: "off" },
						});
					const [, action, id, encoded] = m.text.split(" ");
					if (action === "voice-context") {
						const text = JSON.parse(Buffer.from(encoded, "base64url").toString()).text;
						contexts.push(text);
						custom({ kind: "voice_context", id, user: text });
					}
				}
			});
		});
		const onset = () =>
			page.evaluate(() => {
				const vad = (
					window as unknown as {
						__inputRaceVad: { onSpeechStart(): void; onSpeechRealStart(): void };
					}
				).__inputRaceVad;
				vad.onSpeechStart();
				vad.onSpeechRealStart();
			});
		const end = (samples: number[]) =>
			page.evaluate((data) => {
				(
					window as unknown as { __inputRaceVad: { onSpeechEnd(audio: Float32Array): void } }
				).__inputRaceVad.onSpeechEnd(Float32Array.from(data));
			}, samples);
		const answer = async (index: number, text: string) => {
			const response = page.waitForResponse((r) => r.url().endsWith("/api/transcribe"));
			await requests[index].fulfill({ json: { text } });
			await response;
			await page.evaluate(
				() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
			);
		};
		try {
			await send(page, "/relay zonos3");
			const dialog = page.locator("#relay-voice-panel");
			await expect.poll(() => dialog.locator(".voice-test-status").innerText()).toContain("Ready");
			await page.evaluate(() =>
				Object.defineProperty(navigator, "mediaDevices", {
					configurable: true,
					value: {
						getUserMedia: () =>
							new Promise((resolve) => {
								(window as unknown as { __allowMic(): void }).__allowMic = () =>
									resolve({ getTracks: () => [{ stop() {}, addEventListener() {} }] });
							}),
					},
				}),
			);
			await page.clock.install();
			await dialog.getByRole("button", { name: "Start microphone", exact: true }).click();
			expect(
				await dialog
					.getByRole("button", { name: "Starting microphone…", exact: true })
					.isDisabled(),
			).toBe(true);
			expect(await dialog.locator(".voice-test-mic-state").innerText()).toBe(
				"Microphone starting…",
			);
			await page.evaluate(() => (window as unknown as { __allowMic(): void }).__allowMic());
			await expect
				.poll(() => dialog.getByRole("button", { name: "Stop microphone", exact: true }).count())
				.toBe(1);
			expect(await dialog.locator(".voice-test-mic-state").innerText()).toBe("Microphone on");
			await dialog.getByRole("button", { name: "Minimise voice controls" }).click();
			expect(await dialog.isVisible()).toBe(false);
			await expect
				.poll(() => page.locator(".relay-voice-toggle").innerText())
				.toContain("Microphone on");
			expect(
				await dialog
					.getByRole("button", { name: "Stop microphone", includeHidden: true })
					.getAttribute("aria-pressed"),
			).toBe("true");
			await onset();
			await page.clock.fastForward(31_000);
			await openRelayMenu(page);
			expect(await dialog.locator(".voice-test-mic-state").innerText()).toBe("Microphone on");
			expect(
				await dialog.getByRole("button", { name: "Stop microphone", exact: true }).isVisible(),
			).toBe(true);
			await end([0.125, 0.25]);
			await expect.poll(() => requests.length).toBe(1);
			await onset(); // resumed before recognition of the beginning finishes
			await answer(0, "First sentence.");
			expect(contexts).toEqual([]);
			await end([0.375]); // filler
			await expect.poll(() => requests.length).toBe(2);
			expect(
				requests[1].request().postDataBuffer()!.includes(Buffer.from("[0.125,0.25,0.375]")),
			).toBe(true);
			await onset();
			await answer(1, "First sentence, um.");
			expect(contexts).toEqual([]);
			await end([0.5]);
			await expect.poll(() => requests.length).toBe(3);
			expect(
				requests[2].request().postDataBuffer()!.includes(Buffer.from("[0.125,0.25,0.375,0.5]")),
			).toBe(true);
			await dialog.getByRole("button", { name: "Stop speaking", exact: true }).click();
			await answer(2, "First sentence, um, final sentence.");
			await expect.poll(() => contexts).toEqual(["First sentence, um, final sentence."]);
			expect(controls.filter((s) => s.startsWith("/relay voice-request "))).toHaveLength(1);
			expect(await messages(page).locator(".row-user").count()).toBe(1);
			expect(await messages(page).innerText()).toContain("First sentence, um, final sentence.");
			await onset();
			await end([0.75]);
			await expect.poll(() => requests.length).toBe(4);
			await page.locator("#input").fill("Typed replacement");
			await page.locator("#send-btn").click();
			await requests[3].fulfill({ json: { text: "Stale unsent speech must not be submitted." } });
			await page.evaluate(
				() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
			);
			expect(contexts).toEqual(["First sentence, um, final sentence."]);
			expect(controls.filter((s) => s === "Typed replacement")).toHaveLength(1);
			expect(controls).not.toContain("abort");
			await dialog.getByRole("button", { name: "Stop microphone", exact: true }).click();
			expect(await dialog.locator(".voice-test-mic-state").innerText()).toBe("Microphone off");
			expect(
				await dialog.getByRole("button", { name: "Start microphone" }).getAttribute("aria-pressed"),
			).toBe("false");
			expect(controls).not.toContain("abort");
			await dialog.getByRole("button", { name: "End voice", exact: true }).click();
		} finally {
			await page.close();
		}
	});

	it("restores foreground ZONOS3 Relay on the same chat without replaying input or speech", async () => {
		const vadFixture = join(tmp, "foreground-vad.ts");
		writeFileSync(
			vadFixture,
			`
			export const MicVAD = { new: async (options) => {
				window.relayFixture.speak = () => {
					options.onSpeechStart();
					options.onSpeechRealStart();
					options.onSpeechEnd(Float32Array.of(0.25));
				};
				return { start: async () => {}, destroy: async () => {} };
			}};
			export const utils = { encodeWAV: () => new ArrayBuffer(128) };
		`,
		);
		const synthetic = await bundleClient(vadFixture);
		const { page } = await openPage("/", synthetic.js);
		const session = "foreground-relay";
		const sockets: WebSocketRoute[] = [];
		const inits: (string | undefined)[] = [];
		const commands: string[] = [];
		const asr: Route[] = [];
		let tts = 0;
		let heldCapabilities = 0;
		let holdCapabilities = false;
		const wire = (ws: WebSocketRoute, msg: object) => ws.send(JSON.stringify(msg));
		const capabilities = (ws: WebSocketRoute) =>
			wire(ws, { type: "capabilities", commands: [{ name: "relay" }] });
		const event = (ws: WebSocketRoute, frame: object) => wire(ws, { type: "event", event: frame });
		const assistant = (ws: WebSocketRoute, phase: "start" | "update" | "end", text: string) =>
			event(ws, {
				type: `message_${phase}`,
				message: { role: "assistant", content: [{ type: "text", text }], timestamp: 1 },
				...(phase === "update"
					? { assistantMessageEvent: { type: "text_delta", delta: text, contentIndex: 0 } }
					: {}),
			});
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			sockets.push(ws);
			ws.onMessage((raw) => {
				const msg = JSON.parse(String(raw));
				if (msg.type === "init") {
					inits.push(msg.sessionId);
					wire(ws, {
						type: "ready",
						sessionId: session,
						isStreaming: inits.length > 1,
						provider: "zai",
						modelId: "glm-5.2",
						thinkingLevel: "off",
					});
					if (inits.length > 1) {
						assistant(ws, "start", "");
						assistant(ws, "update", "Replayed part of a running turn.");
					}
				} else if (msg.type === "getCapabilities") {
					if (holdCapabilities) heldCapabilities++;
					else capabilities(ws);
				} else if (msg.type === "prompt") {
					commands.push(msg.text);
					if (msg.text.startsWith("/relay start"))
						event(ws, {
							type: "message_end",
							message: {
								role: "custom",
								customType: "acb-relay",
								details: {
									kind: "ready",
									model: "fixture",
									workerModel: { provider: "zai", modelId: "glm-5.2", thinkingLevel: "off" },
								},
							},
						});
				} else if (["abort", "resumeSession", "newSession"].includes(msg.type))
					commands.push(msg.type);
			});
		});
		await page.route("**/api/transcribe", (route) => {
			asr.push(route);
		});
		await page.route("**/api/tts/zonos-relay-stream*", (route) => {
			tts++;
			return route.fulfill({ status: 503, body: "fixture stops before real synthesis" });
		});
		await page.addInitScript((id) => {
			localStorage.setItem("acb-relay-session", id);
			const tracks: (EventTarget & { stop(): void })[] = [];
			const counters = { starts: 0, stops: 0, locks: 0, releases: 0 };
			let visibility = "visible";
			Object.defineProperty(document, "visibilityState", { get: () => visibility });
			Object.defineProperty(navigator, "mediaDevices", {
				value: {
					getUserMedia: async () => {
						counters.starts++;
						const track = Object.assign(new EventTarget(), {
							stop: () => {
								counters.stops++;
							},
						});
						tracks.push(track);
						return { getTracks: () => [track] };
					},
				},
			});
			Object.defineProperty(navigator, "wakeLock", {
				value: {
					request: async () => {
						counters.locks++;
						return {
							release: async () => {
								counters.releases++;
							},
						};
					},
				},
			});
			Object.assign(window, {
				relayFixture: {
					counters,
					visibility: (value: string) => {
						visibility = value;
						document.dispatchEvent(new Event("visibilitychange"));
					},
					interrupt: () => tracks.at(-1)?.dispatchEvent(new Event("ended")),
				},
			});
		}, session);
		const run = (action: string, ...args: string[]) =>
			page.evaluate(
				([name, params]) => {
					// biome-ignore lint/suspicious/noExplicitAny: installed above by the synthetic browser/audio fixture.
					const fixture = (window as any).relayFixture;
					return typeof fixture[name] === "function" ? fixture[name](...params) : fixture[name];
				},
				[action, args] as const,
			);
		const dialog = page.locator("#relay-voice-panel");
		const button = (name: string) => dialog.getByRole("button", { name, exact: true });
		const mic = () => dialog.locator(".voice-test-mic-state").innerText();
		try {
			await page.reload();
			await expect.poll(() => new URL(page.url()).pathname).toBe(`/s/${session}`);
			await openRelayMenu(page);
			await button("Start microphone").click();
			await expect
				.poll(() => run("counters"))
				.toEqual({ starts: 1, stops: 0, locks: 1, releases: 0 });
			await run("speak");
			await expect.poll(() => asr.length).toBe(1);
			await run("visibility", "hidden");
			await expect
				.poll(() => run("counters"))
				.toEqual({ starts: 1, stops: 1, locks: 1, releases: 1 });
			assistant(sockets[0], "start", "");
			assistant(sockets[0], "update", "A reply began while hidden.");
			await asr[0].fulfill({ json: { text: "Abandoned recognition must not dispatch" } });
			holdCapabilities = true;
			await run("visibility", "visible");
			await expect.poll(() => heldCapabilities).toBe(1);
			expect(await mic()).toBe("Microphone off");
			capabilities(sockets[0]);
			await expect.poll(mic).toBe("Microphone on");
			assistant(sockets[0], "end", "A reply began while hidden.");
			await run("interrupt");
			await expect
				.poll(() => run("counters"))
				.toEqual({ starts: 3, stops: 2, locks: 3, releases: 2 });
			expect(sockets).toHaveLength(1);

			await run("visibility", "hidden");
			await sockets[0].close();
			await run("visibility", "visible");
			holdCapabilities = false;
			await expect.poll(() => inits).toEqual([undefined, session]);
			// Let the fixture acknowledge even if the reconnect initiated before the flag changed.
			capabilities(sockets[1]);
			await expect.poll(mic).toBe("Microphone on");
			assistant(sockets[1], "update", "End of the previously running turn.");
			assistant(
				sockets[1],
				"end",
				"Replayed part of a running turn. End of the previously running turn.",
			);
			await run("speak");
			await expect.poll(() => asr.length).toBe(2);
			await asr[1].fulfill({ json: { text: "New foreground speech" } });
			await expect
				.poll(() => commands.filter((c) => c.startsWith("/relay voice-request ")).length)
				.toBe(1);
			expect(tts).toBe(0);
			const contexts = commands.filter((c) => c.startsWith("/relay voice-context "));
			expect(contexts).toHaveLength(1);
			expect(JSON.parse(Buffer.from(contexts[0].split(" ")[3], "base64url").toString())).toEqual({
				text: "New foreground speech",
			});
			expect(commands.filter((c) => c.startsWith("/relay start"))).toHaveLength(1);
			expect(
				commands.filter((c) => /^(abort|resumeSession|newSession|\/relay (cancel|stop))/.test(c)),
			).toEqual([]);
			event(sockets[1], {
				type: "message_end",
				message: { role: "user", content: [{ type: "text", text: "New foreground speech" }] },
			});
			assistant(sockets[1], "start", "");
			assistant(sockets[1], "update", "This is a brand new answer.");
			assistant(sockets[1], "end", "This is a brand new answer.");
			await expect.poll(() => tts).toBe(1);

			await button("Pause voice").click();
			await run("visibility", "hidden");
			await run("visibility", "visible");
			await expect.poll(() => button("Resume voice").isEnabled()).toBe(true);
			await expect
				.poll(() => run("counters"))
				.toEqual({ starts: 4, stops: 4, locks: 4, releases: 4 });
			await button("Resume voice").click();
			await expect.poll(mic).toBe("Microphone on");
			await button("Stop microphone").click();
			await run("visibility", "hidden");
			await run("visibility", "visible");
			await expect.poll(() => button("Start microphone").isEnabled()).toBe(true);
			await expect
				.poll(() => run("counters"))
				.toEqual({ starts: 5, stops: 5, locks: 5, releases: 5 });
			await button("Start microphone").click();
			await expect.poll(mic).toBe("Microphone on");
			await button("End voice").click();
			await run("visibility", "hidden");
			await run("visibility", "visible");
			await expect
				.poll(() => run("counters"))
				.toEqual({ starts: 6, stops: 6, locks: 6, releases: 6 });
			expect(await dialog.count()).toBe(0);
			expect(sockets).toHaveLength(2);
		} finally {
			await page.close();
		}
	});

	it("opens a stored session, with its attached picture, from its /s/<id> link", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		await expect.poll(() => messages(page).innerText()).toContain("stored answer");
		expect(await messages(page).innerText()).toContain("stored question");
		expect(new URL(page.url()).pathname).toBe(`/s/${SEEDED_ID}`);
		// The attached picture is replayed from its stored upload reference.
		const image = messages(page).locator(`img[src="/uploads/${SEEDED_IMAGE}"]`);
		await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
		await page.close();
	});

	it("shows unsolicited Pi prompts and binds a rewrite to the same live and replayed answer", async () => {
		const { page } = await openPage("/");
		const commands: string[] = [];
		const said = '"Same" opening for both answers.';
		const user = {
			role: "user",
			content: [{ type: "text", text: "Workflow prompt" }],
			timestamp: 1000,
		};
		const answer = { role: "assistant", content: [{ type: "text", text: said }], timestamp: 1000 };
		const voice = {
			role: "custom",
			customType: "voice-reply",
			details: { entryId: "reply-a", short: "Only first answer" },
		};
		let reconnect = false;
		let savedSpeech = voice.details.short;
		let dropConnection: (() => Promise<void>) | undefined;
		await page.route("**/api/tts/**", (route) => route.fulfill({ status: 503, body: "test" }));
		await page.route("**/api/tts", (route) => route.fulfill({ status: 503, body: "test" }));
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			dropConnection = () => ws.close({ code: 1001, reason: "test reconnect" });
			const send = (frame: unknown) => ws.send(JSON.stringify(frame));
			const event = (e: unknown) => send({ type: "event", event: e });
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "prompt") commands.push(message.text);
				if (message.type !== "init") return;
				send({
					type: "ready",
					sessionId: "entry-fixture",
					modelId: "fixture",
					provider: "venice",
					thinkingLevel: "off",
				});
				if (reconnect) {
					send({
						type: "transcript",
						sessionId: "entry-fixture",
						messages: [
							user,
							{ ...answer, _acbEntryId: "reply-a" },
							user,
							{ ...answer, _acbEntryId: "reply-b" },
							{ ...voice, details: { ...voice.details, short: savedSpeech } },
						],
					});
					return;
				}
				for (const id of ["reply-a", "reply-b"]) {
					event({ type: "turn_start" });
					event({ type: "message_start", message: user });
					event({ type: "message_end", message: user });
					event({ type: "message_start", message: answer });
					event({ type: "message_end", message: answer });
					event({
						type: "extension_ui_request",
						method: "setStatus",
						statusKey: "assistant-entry",
						statusText: id,
					});
					event({ type: "turn_end", message: answer });
				}
				event({ type: "message_start", message: voice });
			});
		});
		try {
			await page.reload();
			const answers = page.locator(".row-assistant");
			await expect.poll(() => answers.count()).toBe(2);
			await expect.poll(() => page.locator(".row-user").count()).toBe(2);
			await expect
				.poll(() => answers.first().locator(".voice-text").innerText())
				.toContain("Only first answer");
			expect(await answers.last().locator(".voice-text").isHidden()).toBe(true);
			await answers.last().locator('[data-voice-variant="medium"]').click();
			await expect.poll(() => commands).toEqual(["/voice-last medium --entry reply-b"]);
			reconnect = true;
			await page.reload();
			await expect.poll(() => answers.count()).toBe(2);
			await expect
				.poll(() => answers.first().locator(".voice-text").innerText())
				.toContain("Only first answer");
			expect(await answers.last().locator(".voice-text").isHidden()).toBe(true);
			// The newest answer and message count are unchanged. A soft reconnect
			// must still paint a rewrite that finished on the older answer.
			savedSpeech = "First answer rewritten while detached";
			await dropConnection!();
			await expect
				.poll(() => answers.first().locator(".voice-text").innerText())
				.toContain(savedSpeech);
			expect(await answers.last().locator(".voice-text").isHidden()).toBe(true);
		} finally {
			await page.close();
		}
	});

	it("renders replayed and live worker reports with normal answer controls, leaving parent notes compact", async () => {
		const { page } = await openPage("/");
		const prompts: string[] = [];
		let emitReport: (() => void) | undefined;
		const report = {
			role: "custom",
			customType: "note",
			_acbEntryId: "older-report",
			content: "✅ Worker done: Fix page\n\nFixed and checked.",
			timestamp: 1000,
			details: { source: "delegate-telegram", worker: "w-1", seq: 1 },
		};
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "prompt") prompts.push(message.text);
				if (message.type !== "init") return;
				ws.send(
					JSON.stringify({
						type: "ready",
						sessionId: "worker-report",
						modelId: "glm-5.2",
						provider: "zai",
						thinkingLevel: "off",
					}),
				);
				ws.send(
					JSON.stringify({
						type: "transcript",
						sessionId: "worker-report",
						messages: [
							{ role: "user", content: [{ type: "text", text: "Fix page" }] },
							report,
							{
								...report,
								content: "Done; read worker report",
								timestamp: Date.parse("2026-11-28T14:12:00Z"),
								details: { source: "delegate", worker: "w-1" },
							},
						],
					}),
				);
				emitReport = () => {
					const sendEvent = (event: unknown) => ws.send(JSON.stringify({ type: "event", event }));
					sendEvent({
						type: "message_start",
						message: {
							...report,
							_acbEntryId: undefined,
							content: "Live worker report",
							timestamp: 2000,
						},
					});
					sendEvent({
						type: "extension_ui_request",
						method: "setStatus",
						statusKey: "worker-report-entry",
						statusText: "live-report",
					});
				};
			});
		});
		try {
			await page.reload();
			const answers = page.locator(".row-assistant");
			await expect.poll(() => answers.count()).toBe(1);
			await expect.poll(() => page.locator(".row-note").count()).toBe(1);
			const checkControls = async (index: number) => {
				const answer = answers.nth(index);
				for (const label of [
					"Copy this answer",
					"Retry the previous request",
					"Ask the agent to continue",
					"Copy a shareable link to this chat",
				]) {
					expect(await answer.locator(`[aria-label="${label}"]`).count()).toBe(1);
				}
				expect(await answer.locator(".voice-variant-btn").count()).toBe(3);
				expect(await answer.locator(".immediate-voice").count()).toBe(0);
				expect(
					await answer.locator('a[aria-label="Fork this conversation here"]').getAttribute("href"),
				).toContain("worker-report");
				expect(
					await answer.locator(".body").evaluate((node) => getComputedStyle(node).borderLeftWidth),
				).toBe("0px");
			};
			await checkControls(0);
			emitReport!();
			await expect.poll(() => answers.count()).toBe(2);
			await checkControls(1);
			expect(await page.locator(".row-note .assistant-controls").count()).toBe(0);
			const posted = page.locator(".row-note .msg-ts");
			expect(await posted.isVisible()).toBe(true);
			expect(await posted.innerText()).toContain("29 November 2026, 12:12am · ");
			await answers.nth(0).locator('[data-voice-variant="short"]').click();
			await expect.poll(() => prompts.length).toBe(1);
			expect(prompts[0]).toBe("/voice-last short --entry older-report");
			await answers.nth(1).locator('[data-voice-variant="short"]').click();
			await expect.poll(() => prompts[1]).toBe("/voice-last short --entry live-report");
		} finally {
			await page.close();
		}
	});

	it("renders a working TTS speak button on delegate report notes, but not on structural dividers", async () => {
		const { page } = await openPage("/");
		const spokenTexts: string[] = [];
		const wav = Buffer.alloc(44 + 4800 * 2);
		wav.write("RIFF", 0);
		wav.writeUInt32LE(wav.length - 8, 4);
		wav.write("WAVE", 8);
		wav.write("fmt ", 12);
		wav.writeUInt32LE(16, 16);
		wav.writeUInt16LE(1, 20);
		wav.writeUInt16LE(1, 22);
		wav.writeUInt32LE(24000, 24);
		wav.writeUInt32LE(48000, 28);
		wav.writeUInt16LE(2, 32);
		wav.writeUInt16LE(16, 34);
		wav.write("data", 36);
		wav.writeUInt32LE(wav.length - 44, 40);
		const frame = Buffer.alloc(5);
		frame[0] = 1;
		frame.writeUInt32LE(wav.length, 1);
		await page.route("**/api/tts/stream", async (route) => {
			spokenTexts.push(route.request().postDataJSON().text);
			await route.fulfill({
				body: Buffer.concat([frame, wav, Buffer.alloc(5)]),
				contentType: "application/octet-stream",
			});
		});
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type !== "init") return;
				ws.send(
					JSON.stringify({
						type: "ready",
						sessionId: "delegate-tts-note",
						modelId: "glm-5.2",
						provider: "zai",
						thinkingLevel: "off",
					}),
				);
				ws.send(
					JSON.stringify({
						type: "transcript",
						sessionId: "delegate-tts-note",
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "Old branch" }],
								_acbInactiveBranch: true,
							},
							{
								role: "custom",
								customType: "note",
								content:
									"**Worker report** · ✅ done · [Fix page](/s/worker-1)\n\nFixed; 12 tests pass.",
								timestamp: 1000,
								details: { source: "delegate", worker: "worker-1" },
							},
						],
					}),
				);
			});
		});
		try {
			await page.reload();
			await expect.poll(() => messages(page).innerText()).toContain("Fixed; 12 tests pass.");
			const rows = page.locator(".row-note");
			await expect.poll(() => rows.count()).toBe(3);
			// Branch dividers ("Earlier branch…" and "Current branch resumes.") stay control-free.
			expect(await rows.nth(0).locator(".speak-btn").count()).toBe(0);
			expect(await rows.nth(1).locator(".speak-btn").count()).toBe(0);
			// The delegate report note gets TTS + copy controls and streams spoken text.
			const reportSpeak = rows.nth(2).locator(".note-actions .speak-btn");
			expect(await reportSpeak.count()).toBe(1);
			expect(
				await rows.nth(2).locator('.note-actions button[aria-label="Copy this note"]').count(),
			).toBe(1);
			await reportSpeak.click();
			await expect.poll(() => spokenTexts.length).toBe(1);
			expect(spokenTexts[0]).toContain("Worker report");
			expect(spokenTexts[0]).toContain("Fixed; 12 tests pass.");
		} finally {
			await page.close();
		}
	});

	it("renders /uploads video links, images, and bare paths as inline <video> players without altering inline code", async () => {
		const { page } = await openPage("/");
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type !== "init") return;
				ws.send(
					JSON.stringify({
						type: "ready",
						sessionId: "video-inline",
						modelId: "glm-5.2",
						provider: "zai",
						thinkingLevel: "off",
					}),
				);
				ws.send(
					JSON.stringify({
						type: "transcript",
						sessionId: "video-inline",
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "[file: clip.mp4](/uploads/user-clip.mp4)" }],
							},
							{
								role: "assistant",
								content: [
									{
										type: "text",
										text:
											"Link: [My clip](/uploads/out-1.mp4)\n\n" +
											"Image syntax: ![Preview](/uploads/out-2.webm)\n\n" +
											"Bare path: /uploads/out-3.mov\n\n" +
											"Code stays code: `/uploads/in-code.mp4`",
									},
								],
							},
						],
					}),
				);
			});
		});
		try {
			await page.reload();
			await expect.poll(() => page.locator(".row-assistant .markdown video").count()).toBe(3);
			const assistantVideos = await page
				.locator(".row-assistant .markdown video")
				.evaluateAll((els) =>
					els.map((el) => ({
						src: el.getAttribute("src"),
						controls: el.hasAttribute("controls"),
						playsinline: el.hasAttribute("playsinline"),
						preload: el.getAttribute("preload"),
					})),
				);
			expect(assistantVideos).toEqual([
				{ src: "/uploads/out-1.mp4", controls: true, playsinline: true, preload: "metadata" },
				{ src: "/uploads/out-2.webm", controls: true, playsinline: true, preload: "metadata" },
				{ src: "/uploads/out-3.mov", controls: true, playsinline: true, preload: "metadata" },
			]);
			expect(
				await page.locator(".row-user .markdown video[src='/uploads/user-clip.mp4']").count(),
			).toBe(1);
			expect(await page.locator(".row-assistant .markdown code").innerText()).toBe(
				"/uploads/in-code.mp4",
			);
		} finally {
			await page.close();
		}
	});

	it("supports code block copy headers, image lightbox, slash button, dynamic spellcheck, smart Enter, themes, quick switcher, and mounted shell transitions", async () => {
		const { page } = await openPage("/");
		await page.route(/\/uploads\/sample\.svg$/, (route) =>
			route.fulfill({
				status: 200,
				contentType: "image/svg+xml",
				body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#2689c7"/></svg>',
			}),
		);
		const sentPrompts: string[] = [];
		let activeSession = "ux-s1";
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init" || message.type === "resumeSession") {
					if (message.type === "resumeSession") activeSession = message.sessionId;
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: activeSession,
							modelId: "glm-5.2",
							provider: "zai",
							thinkingLevel: "off",
						}),
					);
					ws.send(
						JSON.stringify({
							type: "sessions",
							sessions: [
								{
									id: "ux-s1",
									cwd: "/tmp",
									createdAt: "2026-01-01T00:00:00.000Z",
									modifiedAt: "2026-01-02T00:00:00.000Z",
									title: "First UX Chat",
									messageCount: 2,
								},
								{
									id: "ux-s2",
									cwd: "/tmp",
									createdAt: "2026-01-01T00:00:00.000Z",
									modifiedAt: "2026-01-03T00:00:00.000Z",
									title: "Second UX Chat",
									messageCount: 1,
								},
							],
						}),
					);
					ws.send(
						JSON.stringify({
							type: "transcript",
							sessionId: activeSession,
							messages:
								activeSession === "ux-s1"
									? [
											{ role: "user", content: [{ type: "text", text: "Show code and image" }] },
											{
												role: "assistant",
												content: [
													{
														type: "text",
														text: "```ts\nconst answer = 42;\n```\n\n![Sample graphic](/uploads/sample.svg)",
													},
												],
											},
										]
									: [{ role: "user", content: [{ type: "text", text: "Hello second chat" }] }],
						}),
					);
					return;
				}
				if (message.type === "prompt") {
					sentPrompts.push(message.text);
					ws.send(
						JSON.stringify({ type: "sendResult", requestId: message.requestId, accepted: true }),
					);
				}
			});
		});

		try {
			await page.reload();
			// 1. Code block language tag + Copy button
			await expect.poll(() => page.locator(".code-block .code-block-lang").innerText()).toBe("ts");
			await page.locator(".code-block .code-copy-btn").click();
			await expect
				.poll(() => page.locator(".code-block .code-copy-btn").innerText())
				.toContain("Copied");

			// 2. Click-to-zoom image lightbox
			await page.locator(".row-assistant .markdown img").click();
			const lightbox = page.locator("#image-lightbox");
			await expect.poll(() => lightbox.count()).toBe(1);
			const zoomBtn = lightbox.getByRole("button", { name: "Zoom 100%" });
			await zoomBtn.click();
			await expect.poll(() => lightbox.locator(".lightbox-img.is-zoomed").count()).toBe(1);
			await page.keyboard.press("Escape");
			await expect.poll(() => lightbox.count()).toBe(0);

			// 3. Dynamic spellcheck/autocapitalize (off for `/` commands, on for normal text)
			const input = page.locator("#input");
			expect(await page.locator("#slash-btn").count()).toBe(0);
			expect(await input.getAttribute("spellcheck")).toBe("true");
			expect(await input.getAttribute("autocapitalize")).toBe("sentences");
			await input.fill("/");
			await expect.poll(() => page.locator("#command-palette").count()).toBe(1);
			expect(await input.inputValue()).toBe("/");
			expect(await input.getAttribute("spellcheck")).toBe("false");
			expect(await input.getAttribute("autocapitalize")).toBe("off");
			await input.fill("Normal prose");
			expect(await input.getAttribute("spellcheck")).toBe("true");

			// 4. Smart Enter on desktop pointer: Shift+Enter adds newline, Enter sends
			await input.fill("Line one");
			await input.press("Shift+Enter");
			await input.type("Line two");
			expect(await input.inputValue()).toBe("Line one\nLine two");
			await input.press("Enter");
			await expect.poll(() => sentPrompts.length).toBe(1);
			expect(sentPrompts[0]).toBe("Line one\nLine two");

			// Toggle "Enter key sends" off in Settings so plain Enter inserts newline
			await page.locator(".header-overflow").click();
			const settings = page.getByRole("dialog", { name: "Settings" });
			await settings.getByRole("button", { name: /Enter key sends/ }).click();
			await settings.getByRole("button", { name: /Theme/ }).click();
			const themeDialog = page.getByRole("dialog", { name: "Theme" });
			await themeDialog.locator(".model-row", { hasText: /^Light/ }).click();
			await expect
				.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-theme")))
				.toBe("light");

			await input.fill("No auto send");
			await input.press("Enter");
			expect(await input.inputValue()).toBe("No auto send\n");
			expect(sentPrompts.length).toBe(1);

			// 5. Shell stays mounted across chat switches via Quick Switcher (Ctrl+K)
			await page.evaluate(() => {
				(window as unknown as { __sidebarRef?: Element | null }).__sidebarRef =
					document.getElementById("sidebar");
			});
			await page.keyboard.press("Control+k");
			const switcher = page.locator("#quick-switcher-modal");
			await expect.poll(() => switcher.count()).toBe(1);
			await switcher.locator(".quick-switcher-input").fill("Second UX Chat");
			await switcher.locator(".quick-switcher-input").press("Enter");
			await expect.poll(() => page.locator("#messages").innerText()).toContain("Hello second chat");
			const sameSidebarNode = await page.evaluate(
				() =>
					(window as unknown as { __sidebarRef?: Element | null }).__sidebarRef ===
					document.getElementById("sidebar"),
			);
			expect(sameSidebarNode).toBe(true);

			// 6. Ctrl+B toggles sidebar collapsed state
			const beforeCollapsed = await page.evaluate(() =>
				document.getElementById("sidebar")?.classList.contains("collapsed"),
			);
			await page.keyboard.press("Control+b");
			const afterCollapsed = await page.evaluate(() =>
				document.getElementById("sidebar")?.classList.contains("collapsed"),
			);
			expect(afterCollapsed).toBe(!beforeCollapsed);

			// 7. Theme persists across reload
			await page.reload();
			await expect
				.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-theme")))
				.toBe("light");
		} finally {
			await page.close();
		}
	});

	it("uses the 44x44 kebab button instead of cramped 20px inline actions on narrow viewports", async () => {
		const { page } = await openPage("/");
		await page.setViewportSize({ width: 390, height: 844 });
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type !== "init") return;
				ws.send(
					JSON.stringify({
						type: "ready",
						sessionId: "mob-1",
						modelId: "glm-5.2",
						provider: "zai",
						thinkingLevel: "off",
					}),
				);
				ws.send(
					JSON.stringify({
						type: "sessions",
						sessions: [
							{
								id: "mob-1",
								cwd: "/tmp",
								createdAt: "2026-01-01T00:00:00.000Z",
								modifiedAt: "2026-01-02T00:00:00.000Z",
								title: "Mobile Chat",
								messageCount: 1,
							},
						],
					}),
				);
			});
		});
		try {
			await page.reload();
			await page.getByRole("button", { name: "Open sidebar" }).click();
			const row = page.locator('.session-item[data-session-id="mob-1"]');
			await expect.poll(() => row.count()).toBe(1);
			const metrics = await row.evaluate((el) => {
				const actions = el.querySelector<HTMLElement>(".session-item-actions");
				const more = el.querySelector<HTMLElement>(".session-more");
				const rect = more?.getBoundingClientRect();
				return {
					actionsDisplay: actions ? getComputedStyle(actions).display : null,
					moreDisplay: more ? getComputedStyle(more).display : null,
					moreWidth: rect?.width ?? 0,
					moreHeight: rect?.height ?? 0,
				};
			});
			expect(metrics.actionsDisplay).toBe("none");
			expect(metrics.moreDisplay).toBe("flex");
			expect(metrics.moreWidth).toBeGreaterThanOrEqual(44);
			expect(metrics.moreHeight).toBeGreaterThanOrEqual(44);
		} finally {
			await page.close();
		}
	});

	it("supports mobile sidebar swipe, in-chat find, concentric mobile composer fit, and lightbox touch gestures", async () => {
		const { page } = await openPage("/");
		await page.setViewportSize({ width: 390, height: 844 });
		await page.route("**/demo-diagram.svg", async (route) => {
			await route.fulfill({
				contentType: "image/svg+xml",
				body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600" viewBox="0 0 1200 600"><rect width="1200" height="600" fill="#ffffff"/><text x="60" y="300" font-size="48" fill="#111">Diagram</text></svg>',
			});
		});
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type !== "init") return;
				ws.send(
					JSON.stringify({
						type: "ready",
						sessionId: "ux-touch-1",
						modelId: "glm-5.2",
						provider: "zai",
						thinkingLevel: "off",
					}),
				);
				ws.send(
					JSON.stringify({
						type: "transcript",
						sessionId: "ux-touch-1",
						messages: [
							{
								role: "user",
								content: [{ type: "text", text: "Find alpha one in this conversation." }],
							},
							{
								role: "assistant",
								content: [
									{
										type: "text",
										text: "Here is Alpha two and a screenshot:\n\n![Demo](/demo-diagram.svg)",
									},
								],
							},
						],
					}),
				);
			});
		});
		try {
			await page.reload();
			await expect.poll(() => page.locator(".row-assistant .markdown img").count()).toBe(1);

			// 1. Mobile composer fit: concentric 40px controls inside 26px pill, concise placeholder, no scrollbar
			const composerMetrics = await page.evaluate(() => {
				const composer = document.querySelector<HTMLElement>("#composer")!;
				const input = document.querySelector<HTMLTextAreaElement>("#input")!;
				const send = document.querySelector<HTMLElement>("#send-btn")!;
				const voice = document.querySelector<HTMLElement>("#voice-btn")!;
				const composerStyle = getComputedStyle(composer);
				const inputStyle = getComputedStyle(input);
				return {
					placeholder: input.placeholder,
					inputOverflowY: inputStyle.overflowY,
					composerRadius: composerStyle.borderRadius,
					sendW: Math.round(send.getBoundingClientRect().width),
					sendH: Math.round(send.getBoundingClientRect().height),
					voiceW: Math.round(voice.getBoundingClientRect().width),
					voiceH: Math.round(voice.getBoundingClientRect().height),
				};
			});
			expect(composerMetrics.placeholder).toBe("Send a message");
			expect(composerMetrics.inputOverflowY).toBe("hidden");
			expect(composerMetrics.composerRadius).toBe("26px");
			expect(composerMetrics.sendW).toBe(40);
			expect(composerMetrics.sendH).toBe(40);
			expect(composerMetrics.voiceW).toBe(40);
			expect(composerMetrics.voiceH).toBe(40);

			// 2. Left-edge swipe opens collapsed mobile sidebar; left swipe closes it
			expect(
				await page.evaluate(() =>
					document.getElementById("sidebar")?.classList.contains("collapsed"),
				),
			).toBe(true);
			await page.evaluate(() => {
				const fire = (type: string, target: EventTarget, x: number, y: number) => {
					const touch = new Touch({
						identifier: 1,
						target,
						clientX: x,
						clientY: y,
						pageX: x,
						pageY: y,
					});
					const list = type === "touchend" ? [] : [touch];
					target.dispatchEvent(
						new TouchEvent(type, {
							bubbles: true,
							cancelable: true,
							touches: list,
							targetTouches: list,
							changedTouches: [touch],
						}),
					);
				};
				const main = document.querySelector(".messages-wrap")!;
				fire("touchstart", main, 12, 300);
				fire("touchmove", main, 140, 305);
				fire("touchend", main, 140, 305);
			});
			expect(
				await page.evaluate(() =>
					document.getElementById("sidebar")?.classList.contains("collapsed"),
				),
			).toBe(false);

			await page.evaluate(() => {
				const fire = (type: string, target: EventTarget, x: number, y: number) => {
					const touch = new Touch({
						identifier: 2,
						target,
						clientX: x,
						clientY: y,
						pageX: x,
						pageY: y,
					});
					const list = type === "touchend" ? [] : [touch];
					target.dispatchEvent(
						new TouchEvent(type, {
							bubbles: true,
							cancelable: true,
							touches: list,
							targetTouches: list,
							changedTouches: [touch],
						}),
					);
				};
				const sidebar = document.getElementById("sidebar")!;
				fire("touchstart", sidebar, 220, 300);
				fire("touchmove", sidebar, 80, 304);
				fire("touchend", sidebar, 80, 304);
			});
			expect(
				await page.evaluate(() =>
					document.getElementById("sidebar")?.classList.contains("collapsed"),
				),
			).toBe(true);

			// 3. In-chat Find bar via Ctrl+F: highlights matches, steps between them, and unwraps on Esc
			await page.keyboard.press("Control+f");
			const findInput = page.locator("#chat-find-input");
			await expect.poll(() => findInput.isVisible()).toBe(true);
			await findInput.fill("alpha");
			await expect.poll(() => page.locator("mark.chat-find-hit").count()).toBe(2);
			expect(await page.locator(".chat-find-count").innerText()).toMatch(/^[12] \/ 2$/);
			const beforeIdx = await page.locator(".chat-find-count").innerText();
			await findInput.press("Enter");
			const afterIdx = await page.locator(".chat-find-count").innerText();
			expect(afterIdx).not.toBe(beforeIdx);
			await findInput.press("Escape");
			await expect.poll(() => page.locator("#chat-find-bar").isVisible()).toBe(false);
			expect(await page.locator("mark.chat-find-hit").count()).toBe(0);

			// Also reachable from Settings → Chat → Find in chat
			await page.locator(".header-overflow").click();
			await page
				.getByRole("dialog", { name: "Settings" })
				.getByRole("button", { name: /Find in chat/ })
				.click();
			await expect.poll(() => findInput.isVisible()).toBe(true);
			await page.keyboard.press("Escape");
			await expect.poll(() => page.locator("#chat-find-bar").isVisible()).toBe(false);

			// 4. Image lightbox fullscreen mobile layout, single-tap guard, double-tap, pinch-to-zoom, pan, Fit reset, swipe-down close
			await page.locator(".row-assistant .markdown img").click();
			const lightbox = page.locator("#image-lightbox");
			await expect.poll(() => lightbox.count()).toBe(1);
			const mobileBoxMetrics = await page.evaluate(() => {
				const box = document.querySelector<HTMLElement>(".lightbox-box")!.getBoundingClientRect();
				const stage = document
					.querySelector<HTMLElement>(".lightbox-stage")!
					.getBoundingClientRect();
				const close = document
					.querySelector<HTMLElement>(".lightbox-close-btn")!
					.getBoundingClientRect();
				return {
					boxW: Math.round(box.width),
					boxH: Math.round(box.height),
					stageW: Math.round(stage.width),
					stageH: Math.round(stage.height),
					closeBottom: close.bottom,
					stageTop: stage.top,
				};
			});
			expect(mobileBoxMetrics.boxW).toBe(390);
			expect(mobileBoxMetrics.boxH).toBe(844);
			expect(mobileBoxMetrics.stageW).toBe(390);
			expect(mobileBoxMetrics.stageH).toBeGreaterThan(680);
			expect(mobileBoxMetrics.closeBottom).toBeLessThanOrEqual(mobileBoxMetrics.stageTop + 1);

			// Single touch tap on the image must not jump to Zoom 100% (unlike mouse click)
			await page.evaluate(() => {
				const stage = document.querySelector(".lightbox-stage")!;
				const img = document.querySelector(".lightbox-img")!;
				const t = new Touch({
					identifier: 10,
					target: img,
					clientX: 195,
					clientY: 420,
					pageX: 195,
					pageY: 420,
				});
				stage.dispatchEvent(
					new TouchEvent("touchstart", {
						bubbles: true,
						cancelable: true,
						touches: [t],
						targetTouches: [t],
						changedTouches: [t],
					}),
				);
				stage.dispatchEvent(
					new TouchEvent("touchend", {
						bubbles: true,
						cancelable: true,
						touches: [],
						targetTouches: [],
						changedTouches: [t],
					}),
				);
				img.dispatchEvent(
					new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 195, clientY: 420 }),
				);
			});
			expect(await lightbox.locator(".lightbox-stage.is-zoomed").count()).toBe(0);

			// Double-tap zooms in crisply, and double-tap again resets to Fit
			await page.evaluate(() => {
				const stage = document.querySelector(".lightbox-stage")!;
				const tap = (id: number) => {
					const t = new Touch({
						identifier: id,
						target: stage,
						clientX: 195,
						clientY: 420,
						pageX: 195,
						pageY: 420,
					});
					stage.dispatchEvent(
						new TouchEvent("touchstart", {
							bubbles: true,
							cancelable: true,
							touches: [t],
							targetTouches: [t],
							changedTouches: [t],
						}),
					);
					stage.dispatchEvent(
						new TouchEvent("touchend", {
							bubbles: true,
							cancelable: true,
							touches: [],
							targetTouches: [],
							changedTouches: [t],
						}),
					);
				};
				tap(11);
				tap(12);
			});
			await expect.poll(() => lightbox.locator(".lightbox-stage.is-zoomed").count()).toBe(1);
			await lightbox.getByRole("button", { name: "Fit to screen" }).click();
			await expect.poll(() => lightbox.locator(".lightbox-stage.is-zoomed").count()).toBe(0);

			// Pinch-to-zoom commits crisp layout size and allows 1-finger panning
			await page.evaluate(() => {
				const stage = document.querySelector(".lightbox-stage")!;
				const mk = (id: number, x: number, y: number) =>
					new Touch({ identifier: id, target: stage, clientX: x, clientY: y, pageX: x, pageY: y });
				const t1a = mk(1, 150, 350);
				const t2a = mk(2, 240, 350);
				stage.dispatchEvent(
					new TouchEvent("touchstart", {
						bubbles: true,
						cancelable: true,
						touches: [t1a, t2a],
						targetTouches: [t1a, t2a],
						changedTouches: [t1a, t2a],
					}),
				);
				const t1b = mk(1, 80, 350);
				const t2b = mk(2, 310, 350);
				stage.dispatchEvent(
					new TouchEvent("touchmove", {
						bubbles: true,
						cancelable: true,
						touches: [t1b, t2b],
						targetTouches: [t1b, t2b],
						changedTouches: [t1b, t2b],
					}),
				);
				stage.dispatchEvent(
					new TouchEvent("touchend", {
						bubbles: true,
						cancelable: true,
						touches: [],
						targetTouches: [],
						changedTouches: [t1b, t2b],
					}),
				);
			});
			await expect.poll(() => lightbox.locator(".lightbox-stage.is-pinch-zoomed").count()).toBe(1);
			const zoomedWidth = await page.evaluate(() => {
				const img = document.querySelector<HTMLImageElement>(".lightbox-img")!;
				return Number.parseInt(img.style.width || "0", 10);
			});
			expect(zoomedWidth).toBeGreaterThan(390);
			const scrolledAfterPan = await page.evaluate(() => {
				const stage = document.querySelector<HTMLElement>(".lightbox-stage")!;
				const before = stage.scrollLeft;
				const tStart = new Touch({
					identifier: 21,
					target: stage,
					clientX: 220,
					clientY: 400,
					pageX: 220,
					pageY: 400,
				});
				const tMove = new Touch({
					identifier: 21,
					target: stage,
					clientX: 140,
					clientY: 400,
					pageX: 140,
					pageY: 400,
				});
				stage.dispatchEvent(
					new TouchEvent("touchstart", {
						bubbles: true,
						cancelable: true,
						touches: [tStart],
						targetTouches: [tStart],
						changedTouches: [tStart],
					}),
				);
				stage.dispatchEvent(
					new TouchEvent("touchmove", {
						bubbles: true,
						cancelable: true,
						touches: [tMove],
						targetTouches: [tMove],
						changedTouches: [tMove],
					}),
				);
				stage.dispatchEvent(
					new TouchEvent("touchend", {
						bubbles: true,
						cancelable: true,
						touches: [],
						targetTouches: [],
						changedTouches: [tMove],
					}),
				);
				return stage.scrollLeft - before;
			});
			expect(scrolledAfterPan).toBeGreaterThan(20);
			await lightbox.getByRole("button", { name: "Fit to screen" }).click();
			await expect.poll(() => lightbox.locator(".lightbox-stage.is-pinch-zoomed").count()).toBe(0);

			// Swipe down on unzoomed lightbox closes it
			await page.evaluate(() => {
				const stage = document.querySelector(".lightbox-stage")!;
				const fire = (type: string, x: number, y: number) => {
					const t = new Touch({
						identifier: 3,
						target: stage,
						clientX: x,
						clientY: y,
						pageX: x,
						pageY: y,
					});
					const list = type === "touchend" ? [] : [t];
					stage.dispatchEvent(
						new TouchEvent(type, {
							bubbles: true,
							cancelable: true,
							touches: list,
							targetTouches: list,
							changedTouches: [t],
						}),
					);
				};
				fire("touchstart", 195, 250);
				fire("touchmove", 195, 420);
				fire("touchend", 195, 420);
			});
			await expect.poll(() => lightbox.count()).toBe(0);
		} finally {
			await page.close();
		}
	});

	it("opens Select text modal for partial copy and deduplicates Relay image echoes", async () => {
		const { page } = await openPage("/");
		try {
			await page.setViewportSize({ width: 390, height: 844 });
			const copied: string[] = [];
			await page.exposeFunction("__recordCopied", (t: string) => copied.push(t));
			await page.addInitScript(() => {
				Object.defineProperty(navigator, "clipboard", {
					configurable: true,
					value: {
						writeText: async (text: string) => {
							(window as unknown as { __recordCopied: (t: string) => void }).__recordCopied(text);
						},
					},
				});
			});

			const tinyPng = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				"base64",
			);
			await page.route(/\/api\/upload$/, async (route) => {
				await route.fulfill({
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({
						url: "/uploads/test-shot-1.png",
						filename: "shot.png",
						mimeType: "image/png",
						size: tinyPng.length,
					}),
				});
			});
			await page.route(/\/uploads\/test-shot-1\.png$/, async (route) => {
				await route.fulfill({ status: 200, contentType: "image/png", body: tinyPng });
			});

			await page.routeWebSocket(/\/api\/chat$/, (ws) => {
				ws.onMessage((raw) => {
					const msg = JSON.parse(String(raw));
					if (msg.type === "init") {
						ws.send(
							JSON.stringify({
								type: "ready",
								sessionId: "select-relay-test",
								provider: "zai",
								modelId: "glm-5.2",
								thinkingLevel: "off",
							}),
						);
						ws.send(
							JSON.stringify({
								type: "transcript",
								sessionId: "select-relay-test",
								messages: [
									{
										role: "custom",
										customType: "acb-relay",
										details: { kind: "voice_context", id: "v0" },
									},
									{
										role: "user",
										content: [
											{
												type: "text",
												text: "![image: shot.png](upload:test-shot-1.png)\nFirst user note for selection\n\n[Image: original 1220x2712, displayed at 900x2000. Multiply coordinates by 1.36 to map to original image.]",
											},
										],
									},
									{
										role: "assistant",
										content: [
											{
												type: "text",
												text: "Alpha paragraph one.\n\nBravo target sentence here.\n\nCharlie paragraph three.",
											},
										],
									},
								],
							}),
						);
					} else if (msg.type === "prompt") {
						if (msg.requestId) {
							ws.send(
								JSON.stringify({
									type: "sendResult",
									requestId: msg.requestId,
									accepted: true,
								}),
							);
						}
						const echoed = String(msg.text)
							.replace(
								/\[image: ([^\]]+)\]\(\/uploads\/([A-Za-z0-9._-]+)\)/g,
								"[image: $1](upload:$2)",
							)
							.concat(
								"\n\n[Image: original 1220x2712, displayed at 900x2000. Multiply coordinates by 1.36 to map to original image.]",
							);
						ws.send(
							JSON.stringify({
								type: "event",
								event: {
									type: "message_start",
									message: {
										role: "user",
										content: [{ type: "text", text: echoed }],
										timestamp: Date.now(),
									},
								},
							}),
						);
					}
				});
			});
			await page.reload();
			await expect.poll(() => page.locator(".row-assistant").count()).toBe(1);

			// 1. Select text modal on assistant message: partial selection + Select all + Esc
			const assistantRow = page.locator(".row-assistant").first();
			await assistantRow.getByRole("button", { name: "Select text" }).click();
			const dialog = page.getByRole("dialog", { name: "Select text" });
			await expect.poll(() => dialog.isVisible()).toBe(true);
			const body = dialog.locator(".select-text-body");
			expect(await body.innerText()).toContain("Bravo target sentence here.");

			// Highlight just "Bravo target sentence" inside the modal body
			await body.evaluate((el) => {
				const node = el.firstChild!;
				const text = node.textContent ?? "";
				const start = text.indexOf("Bravo target sentence");
				const range = document.createRange();
				range.setStart(node, start);
				range.setEnd(node, start + "Bravo target sentence".length);
				const sel = window.getSelection()!;
				sel.removeAllRanges();
				sel.addRange(range);
			});
			await expect
				.poll(() => dialog.getByRole("button", { name: "Copy selected" }).isVisible())
				.toBe(true);
			await dialog.getByRole("button", { name: "Copy selected" }).click();
			await expect.poll(() => copied.at(-1)).toBe("Bravo target sentence");

			// Select all copies the full message
			await dialog.getByRole("button", { name: "Select all" }).click();
			await dialog.getByRole("button", { name: "Copy selected" }).click();
			await expect.poll(() => copied.at(-1)).toContain("Charlie paragraph three.");

			await page.keyboard.press("Escape");
			await expect.poll(() => dialog.count()).toBe(0);

			// 2. Replayed user photo hides Pi's [Image: original ...] line in bubble and Select text modal
			const firstUser = page.locator(".row-user").first();
			expect(await firstUser.locator(".bubble").innerText()).not.toContain("[Image: original");
			await firstUser.getByRole("button", { name: "Select text" }).click();
			await expect
				.poll(() => dialog.locator(".select-text-body").innerText())
				.toBe("![image: shot.png](upload:test-shot-1.png)\nFirst user note for selection");
			await page.keyboard.press("Escape");
			await expect.poll(() => dialog.count()).toBe(0);

			// 3. Attaching and posting an image in a Relay session renders only ONE bubble & ONE image
			await page.locator('input[type="file"]').setInputFiles({
				name: "shot.png",
				mimeType: "image/png",
				buffer: tinyPng,
			});
			await expect
				.poll(() => page.locator("#attachment-previews .attachment-preview").count())
				.toBe(1);
			await page.locator("#input").fill("Check this screenshot");
			await page.locator("#send-btn").click();

			// Wait until the echoed user message has been stamped (fork link appears)
			await expect
				.poll(() => page.locator(".row-user").last().locator('a[aria-label*="Fork"]').count())
				.toBe(1);
			expect(await page.locator(".row-user").count()).toBe(2);
			expect(
				await page
					.locator(".row-user")
					.last()
					.locator('img[src="/uploads/test-shot-1.png"]')
					.count(),
			).toBe(1);
		} finally {
			await page.close();
		}
	});

	it("reveals and toggles the expandable composer on desktop and mobile", async () => {
		const { page } = await openPage("/");
		try {
			await page.setViewportSize({ width: 1280, height: 800 });
			const input = page.locator("#input");
			const expandBtn = page.locator("#composer-expand-btn");
			const composer = page.locator("#composer");

			// Hidden for empty/short drafts
			await expect.poll(() => input.isVisible()).toBe(true);
			expect(await expandBtn.isVisible()).toBe(false);
			await input.fill("Short note");
			expect(await expandBtn.isVisible()).toBe(false);

			// Appears once draft reaches 3 lines; expanding grows textarea well past 200px on desktop
			const longDraft = Array.from({ length: 14 }, (_, i) => `Line ${i + 1} of a long prompt`).join(
				"\n",
			);
			await input.fill(longDraft);
			await expect.poll(() => expandBtn.isVisible()).toBe(true);
			const collapsedHeight = (await input.boundingBox())!.height;
			expect(collapsedHeight).toBeLessThanOrEqual(205);

			await expandBtn.click();
			expect(await composer.evaluate((el) => el.classList.contains("is-expanded"))).toBe(true);
			expect(await expandBtn.getAttribute("aria-label")).toBe("Collapse message box");
			const expandedHeight = (await input.boundingBox())!.height;
			expect(expandedHeight).toBeGreaterThan(280);

			// Collapsing restores compact auto-height
			await expandBtn.click();
			expect(await composer.evaluate((el) => el.classList.contains("is-expanded"))).toBe(false);
			expect((await input.boundingBox())!.height).toBeLessThanOrEqual(205);

			// Mobile viewport also expands cleanly and auto-collapses when cleared
			await page.setViewportSize({ width: 390, height: 844 });
			await expandBtn.click();
			expect((await input.boundingBox())!.height).toBeGreaterThan(240);
			await input.fill("");
			await expect.poll(() => expandBtn.isVisible()).toBe(false);
			expect(await composer.evaluate((el) => el.classList.contains("is-expanded"))).toBe(false);
		} finally {
			await page.close();
		}
	});

	it("switches cleanly to a new chat when another tab deletes the open session", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		let socket: WebSocketRoute | undefined;
		const sent: Array<{ type: string; sessionId?: string; preservePrevious?: boolean }> = [];
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				sent.push(message);
				if (message.type === "init") {
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: message.sessionId ?? "fresh-after-delete",
							modelId: "glm-5.2",
							provider: "zai",
							thinkingLevel: "off",
						}),
					);
				} else if (message.type === "newSession") {
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: "fresh-after-delete",
							modelId: "glm-5.2",
							provider: "zai",
							thinkingLevel: "off",
						}),
					);
				}
			});
		});
		try {
			await page.reload();
			await expect.poll(() => sent.some((entry) => entry.type === "init")).toBe(true);
			await expect.poll(() => new URL(page.url()).pathname).toBe(`/s/${SEEDED_ID}`);
			socket!.send(
				JSON.stringify({
					type: "transcript",
					sessionId: SEEDED_ID,
					messages: [
						{ role: "user", content: [{ type: "text", text: "Old message" }], timestamp: 1 },
					],
				}),
			);
			await expect.poll(() => page.locator(".row-user").count()).toBe(1);

			// Server notifies this tab that another tab deleted its open session.
			socket!.send(JSON.stringify({ type: "sessionDeleted", sessionId: SEEDED_ID }));

			await expect.poll(() => sent.some((entry) => entry.type === "newSession")).toBe(true);
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/fresh-after-delete");
			await expect.poll(() => page.locator(".row-user").count()).toBe(0);
			await expect
				.poll(() => page.locator(".composer-notice-message").textContent())
				.toContain("deleted in another tab");
			expect(await page.locator("#input").isEnabled()).toBe(true);
		} finally {
			await page.close();
		}
	});

	it("renders the Check plan usage welcome button and runs /usage-all when clicked", async () => {
		const { page } = await openPage("/");
		const sentPrompts: string[] = [];
		let socket: WebSocketRoute | undefined;
		await page.routeWebSocket(/\/api\/chat$/, (ws) => {
			socket = ws;
			ws.onMessage((raw) => {
				const message = JSON.parse(String(raw));
				if (message.type === "init") {
					ws.send(
						JSON.stringify({
							type: "ready",
							sessionId: "welcome-usage-session",
							modelId: "glm-5.2",
							provider: "zai",
							thinkingLevel: "off",
						}),
					);
				} else if (message.type === "getCapabilities") {
					ws.send(
						JSON.stringify({
							type: "capabilities",
							commands: [
								{ name: "where", source: "extension" },
								{ name: "abilities", source: "extension" },
								{ name: "infra", source: "extension" },
								{ name: "usage-all", source: "extension" },
							],
						}),
					);
				} else if (message.type === "prompt") {
					sentPrompts.push(message.text);
				}
			});
		});
		try {
			await page.reload();
			const labels = page.locator(".welcome-mode .welcome-mode-label");
			await expect
				.poll(() => labels.allTextContents())
				.toEqual([
					"Where am I working?",
					"What are my abilities?",
					"Tell me about my infrastructure",
					"Check plan usage",
				]);
			const usageButton = page.locator(".welcome-mode", { hasText: "Check plan usage" });
			await expect.poll(() => usageButton.isEnabled()).toBe(true);

			await usageButton.click();
			await expect.poll(() => sentPrompts).toEqual(["/usage-all"]);
			expect(await usageButton.isDisabled()).toBe(true);

			// Note arrival hides the welcome panel as soon as /usage-all responds.
			socket!.send(
				JSON.stringify({
					type: "event",
					event: {
						type: "message_start",
						message: {
							role: "custom",
							customType: "note",
							content: "**📊 /usage-gpt** — ChatGPT Plus",
							display: true,
							timestamp: 1,
						},
					},
				}),
			);
			await expect.poll(() => page.locator("#welcome").isVisible()).toBe(false);
			await expect.poll(() => page.locator(".row-note").textContent()).toContain("/usage-gpt");
		} finally {
			await page.close();
		}
	});

	it("runs voice-first Omni separately, executes MiniCPM tool calls directly, supports pause/resume without dropping the session, interrupts locally and speaks Pi reports once", async () => {
		const vad = join(tmp, "omni-vad.ts");
		writeFileSync(vad, `
			export const MicVAD = { new: async (options) => {
				window.omniVad = options;
				return { start: async () => {}, destroy: async () => {} };
			}};
			export const utils = { encodeWAV: () => new Uint8Array([1, 2]) };
		`);
		const { page } = await openPage("/", (await bundleClient(vad)).js);
		const chats: WebSocketRoute[] = [];
		const sessions: WebSocketRoute[] = [];
		const prompts: string[] = [];
		const inits: Array<{ n: number; sessionId?: string }> = [];
		const frames: any[] = [];
		const recognition: Route[] = [];
		let reattachMessages: object[] = [];
		const wire = (ws: WebSocketRoute, value: object) => ws.send(JSON.stringify(value));
		const pi = (details: object) => wire(chats.at(-1)!, { type: "event", event: { type: "message_end", message: { role: "custom", customType: "acb-relay", details } } });
		const bridge = (data: object) => wire(sessions.at(-1)!, data);
		const config = { system_prompt: "English fixture", tools: [{ type: "function", function: { name: "multiply" } }] };
		await page.route("**/api/transcribe", route => { recognition.push(route); });
		await page.routeWebSocket("**/api/chat", ws => {
			const n = chats.push(ws);
			ws.onMessage(raw => {
				const m = JSON.parse(String(raw));
				if (m.type === "init") {
					inits.push({ n, sessionId: m.sessionId });
					if (n === 2) expect(m.sessionId).toBeUndefined();
					if (n > 2) expect(m.sessionId).toBe("isolated");
					wire(ws, { type: "ready", sessionId: n === 1 ? "original" : "isolated", provider: "zai", modelId: "glm-5.2", thinkingLevel: "high" });
					if (n > 2 && reattachMessages.length) {
						wire(ws, { type: "transcript", sessionId: "isolated", messages: reattachMessages });
						reattachMessages = [];
					}
				} else if (m.type === "getCapabilities") wire(ws, { type: "capabilities", commands: [{ name: "relay" }] });
				else if (m.type === "prompt") {
					expect(n).toBeGreaterThanOrEqual(2);
					prompts.push(m.text);
					const [, action, id, data] = m.text.split(" ");
					if (action === "omni-start") pi({ kind: "ready", model: id, omni: config });
					if (action === "omni-call") {
						const payload = JSON.parse(Buffer.from(data, "base64url").toString());
						if (payload.name === "multiply") wire(ws, { type: "event", event: { type: "extension_ui_request", method: "setStatus", statusKey: "acb-omni-call", statusText: JSON.stringify({ id, text: "6 × 7 = 42" }) } });
						else pi({ kind: "voice_pending", id });
					}
				} else if (["abort", "setModel", "newSession"].includes(m.type)) prompts.push(m.type);
			});
		});
		await page.routeWebSocket("**/omni-live/ws", ws => {
			sessions.push(ws);
			ws.onMessage(raw => {
				const m = JSON.parse(String(raw));
				frames.push(m);
				if (m.type === "standalone_event") wire(ws, { type: "event_ack", event_id: m.event_id });
			});
		});
		const units = () => frames.filter(f => f.type === "unit");
		const results = () => frames.filter(f => f.type === "tool_result");
		const pulse = (speech = false) => page.evaluate(speech => {
			const v = (window as any).omniVad;
			if (speech) { v.onSpeechStart(); v.onSpeechRealStart(); }
			v.onFrameProcessed({ isSpeech: Number(speech) }, new Float32Array(16000).fill(speech ? 0.25 : 0));
			if (speech) v.onSpeechEnd(new Float32Array(1000));
		}, speech);
		try {
			await page.setViewportSize({ width: 390, height: 780 });
			await page.reload();
			await expect.poll(() => new URL(page.url()).pathname).toBe("/s/original");
			await page.evaluate(() => {
				const w = window as any;
				w.omni = { cameras: 0, stopped: 0, played: 0, cut: 0, micEnabled: true };
				Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async (constraints: any) => {
					if (constraints.video) {
						w.omni.cameras++;
						const canvas = document.createElement("canvas");
						canvas.getContext("2d")!.fillRect(0, 0, 300, 150);
						return canvas.captureStream(5);
					}
					const track = {
						get enabled() { return w.omni.micEnabled; },
						set enabled(v: boolean) { w.omni.micEnabled = v; },
						stop() { w.omni.stopped++; },
						addEventListener() {},
					};
					return { getTracks: () => [track] };
				} } });
				AudioContext.prototype.createBufferSource = () => ({ connect() {}, start() { w.omni.played++; }, stop() { w.omni.cut++; } }) as any;
			});
			await page.locator("#input").fill("keep this draft");
			await page.locator("#attach-btn").click();
			expect(await page.locator(".plus-menu-label").allTextContents()).toEqual([
				"Attach file",
				"Take photo",
				"Record video",
				"Relay",
				"Live camera",
				"Omni Assistant",
			]);
			await page.locator("#plus-menu-omni").click();
			const dialog = page.getByRole("dialog", { name: "Omni Assistant" });
			const button = (name: string) => dialog.getByRole("button", { name, exact: true });
			const start = async (n: number) => {
				await button("Start voice").click();
				await expect.poll(() => frames.filter(f => f.type === "start").length).toBe(n);
			};
			// Measure before Playwright can scroll clipped controls into view.
			const checkLayout = async (width: number, height: number, root = 15) => {
				await page.setViewportSize({ width, height });
				await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, root);
				const issues = await dialog.evaluate(async box => {
					await new Promise(requestAnimationFrame);
					const issues: string[] = [];
					if (box.scrollWidth > box.clientWidth) issues.push("horizontal overflow");
					for (const item of box.querySelectorAll<HTMLElement>("button,a,summary,label,[role=status],input[type=text]")) {
						if (!item.getClientRects().length) continue;
						const { x, y, width, height } = item.getBoundingClientRect();
						const hit = document.elementFromPoint(x + width / 2, y + height / 2);
						if (!item.contains(hit) || y < 0 || y + height > innerHeight + 1 ||
							(!item.matches("[role=status]") && (height < 44 || width < 44)))
							issues.push(`${item.textContent}: y=${y}, ${width}×${height}`);
					}
					return issues;
				});
				expect.soft(issues, `${width}×${height} at ${root}px`).toEqual([]);
			};
			await checkLayout(360, 740);
			await start(1);
			expect(prompts).toEqual(["/relay omni-start zai/glm-5.2 high"]);
			expect(frames[0]).toEqual({ type: "start", assistant: true, input_mode: "omni", ...config, system_prompt: expect.stringMatching(/^English fixture The camera starts off/) });
			expect(await button("Pause mic").isDisabled()).toBe(true);
			await pulse();
			bridge({ type: "ready", assistant: true, optional_video_frames: true });
			await expect.poll(() => dialog.innerText()).toContain("Listening");
			await expect.poll(() => button("Pause mic").isDisabled()).toBe(false);
			await pulse();
			await expect.poll(() => units().length).toBe(1);
			expect(units()[0].frame).toBeUndefined();
			expect(Buffer.from(units()[0].audio, "base64").equals(Buffer.alloc(64000))).toBe(true);
			const sound = { type: "audio", input_id: "u1", audio: Buffer.alloc(4096).toString("base64"), sample_rate: 24000 };
			bridge(sound);
			bridge({ type: "text", text: "Hello there", input_id: "u1" });
			bridge({ type: "unit_done", input_id: "u1", lag_ms: 1250, in_flight: 2 });
			expect(await dialog.innerText()).toContain("Hello there");
			expect(await dialog.innerText()).toContain("1.3 s lag");

			// Tool calls execute immediately from MiniCPM without calling local STT, and dedupe by tool_call_id.
			await pulse(true);
			bridge(sound); // stale input_id u1 suppressed after speech interruption
			const multiply = { type: "tool_call", input_id: "u2", tool_call_id: "calc", name: "multiply", arguments: { a: 6, b: 7 } };
			bridge(multiply); bridge(multiply);
			await expect.poll(() => results().length).toBe(1);
			expect(results()[0]).toEqual({ type: "tool_result", tool_call_id: "calc", content: "6 × 7 = 42" });
			expect(await dialog.innerText()).toContain("multiply(6, 7)");
			expect(recognition).toHaveLength(0);
			expect(await dialog.innerText()).not.toContain("Transcribing");
			expect(await page.evaluate(() => (window as any).omni)).toMatchObject({ cameras: 0, played: 1, cut: 1 });

			// Delegation uses MiniCPM's tool call message directly even with no STT.
			const delegate = { type: "tool_call", name: "delegate_task", arguments: { message: "Compare commuter bicycles" }, tool_call_id: "job", input_id: "u2" };
			bridge(delegate);
			await expect.poll(() => results().length).toBe(2);
			expect(JSON.parse(Buffer.from(prompts[2].split(" ")[3], "base64url").toString())).toEqual({
				name: "delegate_task",
				arguments: { message: "Compare commuter bicycles" },
			});
			pi({ kind: "job", job: { id: "worker", title: "Compare bicycles", status: "needs_input", summary: "Which size?" } });
			const report = { kind: "voice_result", report: true, id: "report-1", text: "Which size?" };
			pi(report); pi(report);
			await expect.poll(() => dialog.innerText()).toContain("Update received by Omni");
			expect(await dialog.getByRole("link", { name: /Compare bicycles/ }).getAttribute("href")).toBe("/s/worker");

			// Pause mic keeps the MiniCPM session alive, survives tab hide + 4001 Work chat takeover, reattaches on return, and queues missed reports until resume.
			await button("Pause mic").click();
			await expect.poll(() => dialog.innerText()).toContain("Paused · session kept alive");
			expect(await button("Resume mic").getAttribute("aria-pressed")).toBe("true");
			expect(await button("Stop speaking").isDisabled()).toBe(true);
			expect(await page.evaluate(() => (window as any).omni.micEnabled)).toBe(false);
			await pulse();
			expect(units().length).toBe(2); // no unit sent while paused
			await page.evaluate(() => {
				Object.defineProperty(document, "hidden", { configurable: true, value: true });
				document.dispatchEvent(new Event("visibilitychange"));
			});
			expect(frames.filter(f => f.type === "stop").length).toBe(0); // tab hide while paused does not stop session
			// Opening Work chat in another tab ejects the Pi WS with 4001; Omni must keep voice alive and not ping-pong while hidden.
			wire(chats.at(-1)!, { type: "error", message: "this session was opened in another tab. Reconnect there to continue, or reload here to start a fresh chat." });
			await chats.at(-1)!.close({ code: 4001, reason: "session taken over by another connection" });
			await expect.poll(() => button("Reconnect Pi").isVisible()).toBe(true);
			expect(await button("Ask Pi").isDisabled()).toBe(true);
			expect(await button("Resume mic").isDisabled()).toBe(false);
			expect(frames.filter(f => f.type === "stop").length).toBe(0);
			expect(chats.length).toBe(2);
			// Returning to the Omni tab reattaches to the same isolated Pi session and catches up missed results from transcript.
			reattachMessages = [
				{ role: "custom", customType: "acb-relay", details: report },
				{ role: "custom", customType: "acb-relay", details: { kind: "voice_result", report: true, id: "report-missed", text: "Quota check complete." } },
			];
			await page.evaluate(() => {
				Object.defineProperty(document, "hidden", { configurable: true, value: false });
				document.dispatchEvent(new Event("visibilitychange"));
			});
			await expect.poll(() => chats.length).toBe(3);
			await expect.poll(() => button("Reconnect Pi").isVisible()).toBe(false);
			expect(inits.at(-1)).toEqual({ n: 3, sessionId: "isolated" });
			expect(prompts.filter(p => p.startsWith("/relay omni-start")).length).toBe(1);
			await expect.poll(() => prompts.at(-1)).toBe("/relay status");
			await expect.poll(() => dialog.innerText()).toContain("Quota check complete.");
			expect(await button("Ask Pi").isDisabled()).toBe(false);
			pi({ kind: "voice_result", report: true, id: "report-paused", text: "Frame size is medium." });
			await expect.poll(() => dialog.innerText()).toContain("Frame size is medium.");
			expect(frames.filter(f => f.type === "standalone_event").map(f => f.content)).toEqual(["Which size?"]);
			await button("Resume mic").click();
			await expect.poll(() => dialog.innerText()).toContain("Listening");
			expect(await page.evaluate(() => (window as any).omni.micEnabled)).toBe(true);
			expect(sessions.length).toBe(1); // exact same MiniCPM WebSocket session
			await expect.poll(() => frames.filter(f => f.type === "standalone_event").map(f => f.content)).toEqual(["Which size?", "Quota check complete.", "Frame size is medium."]);
			await pulse();
			await expect.poll(() => units().length).toBe(3);

			// Side-by-side 4001 takeover while visible does not ping-pong; clicking Reconnect Pi reattaches without dropping voice.
			wire(chats.at(-1)!, { type: "error", message: "this session was opened in another tab." });
			await chats.at(-1)!.close({ code: 4001, reason: "session taken over by another connection" });
			await expect.poll(() => button("Reconnect Pi").isVisible()).toBe(true);
			expect(chats.length).toBe(3);
			await button("Reconnect Pi").click();
			await expect.poll(() => chats.length).toBe(4);
			await expect.poll(() => button("Reconnect Pi").isVisible()).toBe(false);
			expect(sessions.length).toBe(1);

			// A restored request with an unknown outcome supersedes its queued receipt.
			// Neither the original tool call nor its spoken result may be replayed twice.
			const routedId = prompts[2].split(" ")[2];
			const uncertain = { kind: "voice_result", id: routedId, error: true, text: "Previous voice request is uncertain after a restart and was not replayed." };
			reattachMessages = [
				{ role: "custom", customType: "acb-relay", details: { kind: "voice_pending", id: routedId } },
				{ role: "custom", customType: "acb-relay", details: uncertain },
			];
			// Non-4001 Pi disconnect while visible auto-reconnects to the same work chat without stopping voice.
			await chats.at(-1)!.close({ code: 1006, reason: "network drop" });
			await expect.poll(() => chats.length, { timeout: 5000 }).toBe(5);
			await expect.poll(() => button("Reconnect Pi").isVisible()).toBe(false);
			expect(sessions.length).toBe(1);

			await expect.poll(() => dialog.innerText()).toContain(uncertain.text);
			pi(uncertain);
			await expect.poll(() => frames.filter(f => f.type === "standalone_event" && f.content === uncertain.text).length).toBe(1);
			expect(prompts.filter(p => p.startsWith(`/relay omni-call ${routedId} `))).toHaveLength(1);
			expect(results().filter(r => r.tool_call_id === "job")).toHaveLength(1);
			await dialog.getByRole("textbox").fill("Small instead");
			await button("Ask Pi").click();
			await button("Stop speaking").click();
			await button("Stop voice").click();
			expect(prompts.at(-1)).toMatch(/^\/relay omni-text /);
			expect(await page.evaluate(() => (window as any).omni.stopped)).toBe(1);
			await start(2);
			bridge({ type: "ready" });
			await expect.poll(() => dialog.innerText()).toContain("Bridge lacks");
			expect.soft(await dialog.locator(".omni-dot.err").count()).toBe(1);
			expect.soft(await dialog.getByRole("status").innerText()).toContain("Start voice");
			await button("Camera off").click();
			expect(await button("Camera on").getAttribute("aria-pressed")).toBe("true");
			await start(3);
			expect(frames.at(-1).input_mode).toBe("omni");
			bridge({ type: "ready", assistant: true, optional_video_frames: true });
			await expect.poll(() => dialog.innerText()).toContain("Listening");
			await pulse();
			await expect.poll(() => units().length).toBe(4);
			expect(units().at(-1).frame).toMatch(/^\/9j/);
			pi({ kind: "voice_result", report: true, id: "report-2", text: "Birch fits best." });
			await expect.poll(() => frames.filter(f => f.type === "standalone_event").map(f => f.content)).toEqual(["Which size?", "Quota check complete.", "Frame size is medium.", uncertain.text, "Birch fits best."]);
			await checkLayout(360, 740);
			const preview = dialog.locator("video");
			const baseBox = await preview.boundingBox();
			expect(baseBox!.height).toBeGreaterThan(220);
			expect(await preview.evaluate((el) => getComputedStyle(el).objectFit)).toBe("cover");
			await preview.click();
			expect((await preview.boundingBox())!.height).toBeGreaterThan(baseBox!.height + 40);
			await preview.click();
			expect((await preview.boundingBox())!.height).toBeCloseTo(baseBox!.height, 0);
			await checkLayout(360, 420);
			await checkLayout(740, 360);
			// Toggle camera off and back on mid-session without restarting the MiniCPM WebSocket.
			await button("Camera on").click();
			await button("Camera off").waitFor();
			expect(await preview.isVisible()).toBe(false);
			expect(sessions.length).toBe(3);
			await pulse();
			await expect.poll(() => units().length).toBe(5);
			expect(units().at(-1).frame).toBeUndefined();
			await button("Camera off").click();
			await button("Camera on").waitFor();
			await expect.poll(() => button("Camera on").isEnabled()).toBe(true);
			expect(await preview.isVisible()).toBe(true);
			expect(sessions.length).toBe(3);
			await pulse();
			await expect.poll(() => units().length).toBe(6);
			expect(units().at(-1).frame).toMatch(/^\/9j/);
			// Photo button captures a real JPEG, uploads via /api/upload, stages a chip, and submits with Ask Pi.
			await button("Photo").click();
			await dialog.locator(".omni-att-chip").waitFor();
			await checkLayout(360, 740);
			const promptsBeforePhoto = prompts.length;
			await button("Ask Pi").click();
			await expect.poll(() => prompts.length).toBe(promptsBeforePhoto + 1);
			const sentPhotoText = JSON.parse(Buffer.from(prompts.at(-1)!.split(" ")[3], "base64url").toString());
			expect(sentPhotoText.attachments).toHaveLength(1);
			expect(sentPhotoText.attachments[0]).toMatchObject({ kind: "photo", mimeType: "image/jpeg" });
			expect(sentPhotoText.attachments[0].url).toMatch(/^\/uploads\/.+\.jpg$/);
			// Clip button records a real WebM clip, stops early, uploads, and voice tool_call captures/sends a photo.
			await button("Clip").click();
			const stopClip = dialog.getByRole("button", { name: /^Stop clip/ });
			await stopClip.waitFor();
			await page.waitForTimeout(300);
			await stopClip.click();
			await dialog.locator(".omni-att-chip").filter({ hasText: "Video clip" }).waitFor();
			await dialog.getByRole("button", { name: "Remove video" }).click();
			await expect.poll(() => dialog.locator(".omni-att-chip").count()).toBe(0);
			const promptsBeforeVoiceSnap = prompts.length;
			bridge({ type: "tool_call", input_id: "u3", tool_call_id: "snap-1", name: "delegate_task", arguments: { message: "Check this label", capture: "photo" } });
			await expect.poll(() => prompts.length).toBe(promptsBeforeVoiceSnap + 1);
			const voiceSnapPayload = JSON.parse(Buffer.from(prompts.at(-1)!.split(" ")[3], "base64url").toString());
			expect(voiceSnapPayload.attachments).toHaveLength(1);
			expect(voiceSnapPayload.attachments[0]).toMatchObject({ kind: "photo", mimeType: "image/jpeg" });
			await button("Pause mic").click();
			await button("Resume mic").waitFor();
			expect.soft(await preview.isVisible()).toBe(false);
			pi({ kind: "job", job: {
				id: "worker",
				title: "Compare bicycle options for a commuter riding daily across Brisbane",
				status: "needs_input",
				summary: "Long report\n".repeat(200) + "x".repeat(500),
			} });
			await dialog.locator("details p").filter({ hasText: "Long report" }).waitFor({ state: "attached" });
			await dialog.locator("summary").click();
			await checkLayout(360, 740);
			await dialog.getByRole("textbox").focus();
			expect(await dialog.locator("details").evaluate(el => {
				el.scrollTop = el.scrollHeight;
				return el.scrollTop > 0 && el.querySelector("p")!.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1;
			})).toBe(true);
			await checkLayout(360, 420);
			await checkLayout(740, 360);
			await checkLayout(1280, 900);
			await checkLayout(360, 740, 24);
			expect.soft(await button("Ask Pi").evaluate(b => parseFloat(getComputedStyle(b).fontSize))).toBeGreaterThan(18);
			// At enlarged text sizes a very long worker title can need scrolling, but the dock must stay in reach.
			pi({ kind: "job", job: { id: "worker", title: "Detailed bike comparison for a commuter in Brisbane — ".repeat(4), status: "needs_input", summary: "Please choose a frame size." } });
			await dialog.getByRole("link", { name: /Detailed bike comparison/ }).waitFor();
			await dialog.locator("details").evaluate((el: HTMLDetailsElement) => { el.open = true; });
			for (const name of ["Stop voice", "Ask Pi"]) {
				expect.soft(await button(name).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
			}
			await dialog.locator("summary").click(); // can still scroll to, and collapse, the report
			expect(await dialog.locator("details").getAttribute("open")).toBeNull();
			pi({ kind: "job", job: { id: "worker", title: "Compare bicycles", status: "working" } });
			await dialog.getByRole("link", { name: /Compare bicycles/ }).waitFor();
			await button("Stop voice").click();
			await page.evaluate(() => {
				navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("Permission denied", "NotAllowedError"); };
			});
			await button("Start voice").click();
			await button("Start voice").waitFor();
			await checkLayout(360, 420);
			expect.soft(await dialog.getByRole("status").innerText()).toMatch(/Brave.*Start voice/);
			expect.soft(await dialog.locator(".omni-dot.err").count()).toBe(1);
			await button("Cancel job").click();
			await expect.poll(() => prompts.at(-1)).toBe("/relay cancel");
			expect(await button("Cancel job").isDisabled()).toBe(true);
			// Pi republishes the actual job state even when the stop transport rejects.
			pi({ kind: "job", job: { id: "worker", title: "Compare bicycles", status: "working" } });
			pi({ kind: "error", text: "Could not stop the worker" });
			await expect.poll(() => dialog.innerText()).toContain("Could not stop the worker");
			expect(await button("Cancel job").isEnabled()).toBe(true);
			expect(prompts.filter(p => p === "/relay cancel")).toHaveLength(1);
			await button("Close Omni Assistant").click();
			await expect.poll(() => prompts.at(-1)).toBe("/relay cancel");
			expect(new URL(page.url()).pathname).toBe("/s/original");
			expect(await page.locator("#input").inputValue()).toBe("keep this draft");
		} finally { await page.close(); }
	});

	it("opens Attach file, Relay, and Live camera from the + menu and sends transcript + last camera frame to chat", async () => {
		const { page } = await openPage("/");
		await page.route("**/omni-live/api/status", (route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					server4_up: true,
					omni_active: false,
					vram_gb: 0.72,
					session_active: false,
					ncmoe: null,
				}),
			}),
		);
		await page.routeWebSocket("**/omni-live/ws", (ws) => {
			ws.onMessage((raw) => {
				const msg = JSON.parse(String(raw));
				if (msg.type === "start") {
					ws.send(JSON.stringify({ type: "ready", use_tts: true, ncmoe: 22, vram_gb: 15.0 }));
				} else if (msg.type === "unit") {
					ws.send(
						JSON.stringify({
							type: "text",
							text: "I can see a blue coffee mug on the desk.",
							response_id: "r_1",
						}),
					);
					ws.send(
						JSON.stringify({
							type: "unit_done",
							input_id: msg.input_id,
							lag_ms: 420,
							in_flight: 0,
							state: "speaking",
						}),
					);
				} else if (msg.type === "stop") {
					ws.send(JSON.stringify({ type: "stopped" }));
				}
			});
		});

		const sentPrompts: Array<{ text: string; images?: unknown[] }> = [];
		await page.routeWebSocket("**/api/chat", (ws) => {
			ws.onMessage((raw) => {
				const msg = JSON.parse(String(raw));
				if (msg.type === "init") {
					ws.send(JSON.stringify({ type: "ready", sessionId: "omni-handoff-session" }));
					ws.send(JSON.stringify({ type: "transcript", messages: [] }));
				} else if (msg.type === "getCapabilities") {
					ws.send(JSON.stringify({ type: "capabilities", commands: [] }));
				} else if (msg.type === "prompt") {
					sentPrompts.push({ text: msg.text, images: msg.images });
					ws.send(
						JSON.stringify({
							type: "prompt_accepted",
							requestId: msg.requestId,
							disposition: "started",
						}),
					);
				}
			});
		});

		try {
			await page.reload();
			await expect.poll(() => page.locator("#attach-btn").isVisible()).toBe(true);
			expect(await page.locator("#header-relay").count()).toBe(0);

			// Mock a synthetic canvas camera stream so Start works in headless Chromium without real hardware.
			await page.evaluate(() => {
				const c = document.createElement("canvas");
				c.width = 320;
				c.height = 240;
				const g = c.getContext("2d")!;
				g.fillStyle = "#1d4ed8";
				g.fillRect(0, 0, 320, 240);
				const fakeStream = (
					c as HTMLCanvasElement & { captureStream(fps?: number): MediaStream }
				).captureStream(5);
				Object.defineProperty(navigator, "mediaDevices", {
					configurable: true,
					value: { getUserMedia: async () => fakeStream },
				});
			});

			// Existing actions remain independently available in the `+` menu.
			await page.locator("#attach-btn").click();
			await expect.poll(() => page.locator("#plus-menu").isVisible()).toBe(true);
			expect(await page.locator("#plus-menu-attach").innerText()).toContain("Attach file");
			expect(await page.locator("#plus-menu-relay").innerText()).toContain("Relay");
			expect(await page.locator("#plus-menu-live").innerText()).toContain("Live camera");

			// Open Live camera sheet, start stream, receive transcript + frame, stop, and Send to chat.
			await page.locator("#plus-menu-live").click();
			const dialog = page.getByRole("dialog", { name: "Live camera", exact: true });
			await expect.poll(() => dialog.isVisible()).toBe(true);
			await expect.poll(() => dialog.locator(".omni-pill").innerText()).toContain("Server4 ready");

			await dialog.getByRole("button", { name: "Start", exact: true }).click();
			await expect
				.poll(() => dialog.locator(".omni-transcript").innerText())
				.toContain("I can see a blue coffee mug on the desk.");

			await dialog.getByRole("button", { name: "Stop", exact: true }).click();
			const sendBtn = dialog.getByRole("button", { name: "Send to chat", exact: true });
			await expect.poll(() => sendBtn.isEnabled()).toBe(true);
			await sendBtn.click();

			await expect.poll(() => dialog.count()).toBe(0);
			await expect.poll(() => sentPrompts.length).toBe(1);
			expect(sentPrompts[0].text).toContain("Live camera transcript (MiniCPM-o 5.5):");
			expect(sentPrompts[0].text).toContain("I can see a blue coffee mug on the desk.");
			expect(Array.isArray(sentPrompts[0].images)).toBe(true);
			expect(sentPrompts[0].images!.length).toBe(1);
		} finally {
			await page.close();
		}
	});

	it("opens camera photo and video capture inputs from the + menu and attaches both", async () => {
		const { page } = await openPage(`/s/${SEEDED_ID}`);
		try {
			await expect.poll(() => messages(page).innerText()).toContain("stored answer");
			expect(await page.locator("#photo-input").getAttribute("accept")).toBe("image/*");
			expect(await page.locator("#photo-input").getAttribute("capture")).toBe("environment");
			expect(await page.locator("#photo-input").getAttribute("multiple")).toBeNull();
			expect(await page.locator("#video-input").getAttribute("accept")).toBe("video/*");
			expect(await page.locator("#video-input").getAttribute("capture")).toBe("environment");
			expect(await page.locator("#video-input").getAttribute("multiple")).toBeNull();

			await page.locator("#attach-btn").click();
			await expect.poll(() => page.locator("#plus-menu").isVisible()).toBe(true);
			const [photoChooser] = await Promise.all([
				page.waitForEvent("filechooser"),
				page.locator("#plus-menu-photo").click(),
			]);
			expect(await page.locator("#plus-menu").isVisible()).toBe(false);
			expect(await photoChooser.element().getAttribute("id")).toBe("photo-input");
			await photoChooser.setFiles({
				name: "camera-shot.png",
				mimeType: "image/png",
				buffer: PNG_1X1,
			});
			await page.getByRole("button", { name: "Remove camera-shot.png", exact: true }).waitFor();

			await page.locator("#attach-btn").click();
			await expect.poll(() => page.locator("#plus-menu").isVisible()).toBe(true);
			const [videoChooser] = await Promise.all([
				page.waitForEvent("filechooser"),
				page.locator("#plus-menu-video").click(),
			]);
			expect(await page.locator("#plus-menu").isVisible()).toBe(false);
			expect(await videoChooser.element().getAttribute("id")).toBe("video-input");
			await videoChooser.setFiles({
				name: "camera-clip.mp4",
				mimeType: "video/mp4",
				buffer: Buffer.from("fake-mp4-video"),
			});
			await page.getByRole("button", { name: "Remove camera-clip.mp4", exact: true }).waitFor();

			await page.locator("#input").fill("Check these");
			await page.locator("#send-btn").click();
			await expect.poll(() => page.locator(".row-assistant").count()).toBe(2);
			expect(lastPrompt().message).toContain("[file: camera-clip.mp4]");
			expect(lastPrompt().images).toHaveLength(1);
		} finally {
			await page.close();
		}
	});
});
