import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { AccountPool } from "../extensions/antigravity-account-pool/pool.js";
import {
	MANAGED_AUTH_MARKER,
	patchAntigravityRuntimeForPool,
} from "../extensions/antigravity-account-pool/runtime-hook.js";
import { patchAntigravityRuntime } from "../extensions/antigravity-thinking/index.js";
import type {
	AcpSessionLike,
	AntigravityConnectionLike,
	AntigravityRuntimeLike,
	StreamModelLike,
} from "../extensions/shared/antigravity-runtime.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function writeToken(homeDir: string, refreshToken: string): void {
	const dir = join(homeDir, "antigravity-acp");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "acp_token.json"), JSON.stringify({ refresh_token: refreshToken }));
}

function makeMessage(
	model: StreamModelLike,
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "antigravity-acp" as AssistantMessage["api"],
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("shared Antigravity runtime adapter (load-order independence)", () => {
	for (const order of ["thinking-first", "pool-first"] as const) {
		it(`composes thinking and account-pool plugins identically when loaded ${order}`, async () => {
			const root = mkdtempSync(join(tmpdir(), "acb-agy-runtime-"));
			cleanups.push(() => rmSync(root, { recursive: true, force: true }));
			const primaryHome = join(root, "primary");
			const accountsDir = join(root, "accounts");
			const pro2Home = join(accountsDir, "pro2");
			writeToken(primaryHome, "tok-primary");
			writeToken(pro2Home, "tok-pro2");

			const pool = new AccountPool({
				primaryHome,
				accountsDir,
				stateFile: join(accountsDir, "state.json"),
			});

			const rawAvailable = [
				{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
				{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
				{ modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
			];
			const synthesizedFallback = rawAvailable.filter((m) => !m.modelId.endsWith("-xhigh"));

			const spawnedHomes: Array<string | undefined> = [];
			const setModelCalls: string[] = [];
			const closedConnections: number[] = [];
			let connCounter = 0;

			const state: AcpSessionLike = {
				models: { currentModelId: "gemini-3.8-flash-high", availableModels: rawAvailable },
				configOptions: [
					{
						id: "model",
						type: "select",
						category: "model",
						currentValue: "gemini-3.8-flash",
						options: [
							{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
							{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
						],
					},
					{
						id: "thinking_level",
						type: "select",
						category: "thought_level",
						currentValue: "high",
						options: [{ value: "high", name: "High" }],
					},
				],
			};

			const runtime: AntigravityRuntimeLike = {
				connectionFactory(opts = {}) {
					const id = ++connCounter;
					spawnedHomes.push(opts.env?.GEMINI_HOME);
					const conn: AntigravityConnectionLike = {
						closed: false,
						async close() {
							conn.closed = true;
							closedConnections.push(id);
						},
						newSession: async () => state,
						getSessionState: () => state,
						setModel: async (_sessionId, modelId) => {
							setModelCalls.push(modelId);
							if (modelId === "gemini-4-neon") {
								state.configOptions![0]!.currentValue = "gemini-4-neon";
								state.configOptions![1]!.options = [
									{ value: "high", name: "High" },
									{ value: "xhigh", name: "Extra" },
								];
							} else if (modelId === "gemini-4-neon-xhigh") {
								const optsList = state.configOptions![1]!.options as Array<{ value: string }>;
								if (!optsList.some((o) => o.value === "xhigh")) {
									throw new Error("xhigh not available");
								}
							}
						},
					};
					return conn;
				},
				async discoverModels() {
					const conn = runtime.connectionFactory!({});
					await conn.newSession!();
					return synthesizedFallback;
				},
				stream(model) {
					const conn = runtime.connectionFactory!({});
					const home = spawnedHomes.at(-1);
					const s = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const p = makeMessage(model);
						s.push({ type: "start", partial: p });
						if (home === primaryHome) {
							s.push({
								type: "error",
								reason: "error",
								error: makeMessage(model, {
									stopReason: "error",
									errorMessage: "Usage Limit Reached",
								}),
							});
						} else {
							s.push({ type: "text_start", contentIndex: 0, partial: p });
							s.push({
								type: "text_delta",
								contentIndex: 0,
								delta: `ok:${conn.closed ? "closed" : "open"}`,
								partial: p,
							});
							s.push({
								type: "done",
								reason: "stop",
								message: makeMessage(model, { content: [{ type: "text", text: "ok:open" }] }),
							});
						}
						s.end();
					});
					return { stream: s };
				},
			};

			let poolHandle: ReturnType<typeof patchAntigravityRuntimeForPool>;
			if (order === "thinking-first") {
				expect(patchAntigravityRuntime(runtime)).toBe(true);
				poolHandle = patchAntigravityRuntimeForPool(runtime, pool);
			} else {
				poolHandle = patchAntigravityRuntimeForPool(runtime, pool);
				expect(patchAntigravityRuntime(runtime)).toBe(true);
			}
			expect(poolHandle).toBeDefined();

			// 1. discoverModels preserves xhigh AND uses primary's GEMINI_HOME.
			const discovered = await runtime.discoverModels!();
			expect(discovered.map((m) => m.modelId)).toContain("gemini-4-neon-xhigh");
			expect(spawnedHomes[0]).toBe(primaryHome);

			// 2. setModel pre-switches to base model before xhigh on the wrapped connection.
			const conn = runtime.connectionFactory!({});
			await conn.setModel!("sid-1", "gemini-4-neon-xhigh");
			expect(setModelCalls).toEqual(["gemini-4-neon", "gemini-4-neon-xhigh"]);

			// 3. stream fails over from primary -> pro2 under each account's GEMINI_HOME.
			const writer = runtime.stream!(
				{ id: "gemini-4-neon-xhigh", provider: "antigravity-acp" },
				{},
				{ apiKey: MANAGED_AUTH_MARKER, sessionId: "chat-1" },
			);
			const events: AssistantMessageEvent[] = [];
			for await (const ev of writer.stream) events.push(ev);
			expect(events.at(-1)?.type).toBe("done");
			expect(spawnedHomes.slice(2)).toEqual([primaryHome, pro2Home]);

			// 4. invalidateAllSessions closes all tracked connections created via the adapter.
			await poolHandle!.invalidateAllSessions();
			expect(closedConnections).toEqual([1, 2, 3, 4]);
		});
	}
});
