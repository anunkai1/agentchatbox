import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import registerFastCompaction from "../extensions/fast-compaction/index.js";
import {
	computePromptBudgetBytes,
	DEFAULT_MAX_CONCURRENCY,
	FastCompactionError,
	fastSummarize,
	getConcurrencyForModel,
	MAX_CARRIED_FILES,
	MAX_PROMPT_BYTES,
	mergeFileOps,
	resolveCompactionThinkingLevel,
	shouldUseFastCompaction,
	splitConversationChunks,
	stripFileOperationTags,
} from "../extensions/fast-compaction/lib.js";

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		...overrides,
	};
}

function makeUsage(input = 100, output = 50, costTotal = 0.01): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		reasoning: 10,
		totalTokens: input + output,
		cost: {
			input: costTotal * 0.4,
			output: costTotal * 0.6,
			cacheRead: 0,
			cacheWrite: 0,
			total: costTotal,
		},
	};
}

const VALID_CHECKPOINT = `## Goal
Build and verify the fast compaction extension.

## Constraints & Preferences
- Keep Pi checkpoint format intact.

## Progress
### Done
- [x] Implemented budget sizing and parallel map-reduce.

### In Progress
- [ ] Running final test suite.

### Blocked
- (none)

## Key Decisions
- **Map-reduce**: Summarize chunks independently in parallel, then merge once.

## Next Steps
1. Commit and push changes.

## Critical Context
- File: extensions/fast-compaction/lib.ts`;

const VALID_TURN_PREFIX = `## Original Request
Improve compaction speed for large-context models.

## Progress So Far
- Designed single-pass and parallel map-reduce compaction.

## Context Needed to Continue
- Finish verification and report results.`;

function makeResponse(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-6.2-sol",
		usage: makeUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("fast-compaction helpers", () => {
	it("selects eligible models and skips local / small-context models", () => {
		expect(shouldUseFastCompaction(undefined)).toBe(false);
		expect(shouldUseFastCompaction(makeModel({ provider: "local", contextWindow: 262_144 }))).toBe(
			false,
		);
		expect(shouldUseFastCompaction(makeModel({ contextWindow: 98_304 }))).toBe(false);
		expect(shouldUseFastCompaction(makeModel({ contextWindow: 128_000 }))).toBe(true);
		expect(shouldUseFastCompaction(makeModel({ contextWindow: 272_000 }))).toBe(true);
	});

	it("scales prompt budget with context window and respects max ceiling", () => {
		const b128 = computePromptBudgetBytes(128_000);
		const b272 = computePromptBudgetBytes(272_000);
		const b1m = computePromptBudgetBytes(1_000_000);
		expect(b128).toBeGreaterThan(240_000);
		expect(b272).toBeGreaterThan(530_000);
		expect(b272).toBeGreaterThan(b128);
		expect(b1m).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
	});

	it("limits concurrency for antigravity-acp and uses parallel default elsewhere", () => {
		expect(getConcurrencyForModel({ provider: "antigravity-acp" })).toBe(1);
		expect(getConcurrencyForModel({ provider: "openai" })).toBe(DEFAULT_MAX_CONCURRENCY);
		expect(getConcurrencyForModel({ provider: "venice" })).toBe(DEFAULT_MAX_CONCURRENCY);
	});

	it("caps compaction reasoning effort at low without raising off/minimal", () => {
		const reasoningModel = makeModel({ reasoning: true });
		const plainModel = makeModel({ reasoning: false });
		expect(resolveCompactionThinkingLevel(plainModel, "high")).toBeUndefined();
		expect(resolveCompactionThinkingLevel(reasoningModel, "off")).toBeUndefined();
		expect(resolveCompactionThinkingLevel(reasoningModel, "minimal")).toBe("minimal");
		expect(resolveCompactionThinkingLevel(reasoningModel, "low")).toBe("low");
		expect(resolveCompactionThinkingLevel(reasoningModel, "high")).toBe("low");
		expect(resolveCompactionThinkingLevel(reasoningModel, "max")).toBe("low");
	});

	it("splits UTF-8 conversation into balanced chunks without breaking multi-byte characters", () => {
		const paragraph = `${"🚀".repeat(1200)} — 日本語テスト\n\n`;
		const text = paragraph.repeat(10);
		const chunks = splitConversationChunks(text, 20_000);
		expect(chunks.length).toBeGreaterThanOrEqual(3);
		for (const chunk of chunks) {
			expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(20_000);
			// No replacement characters from split UTF-8 bytes
			expect(chunk).not.toContain("\uFFFD");
		}
		expect(chunks.join("")).toBe(text);
	});

	it("carries cumulative file ops across fromHook compactions and strips duplicate XML tags", () => {
		const prevEntry = {
			type: "compaction",
			id: "cmp-1",
			parentId: null,
			timestamp: new Date().toISOString(),
			summary: "old\n\n<read-files>\nfrom-tag.ts\n</read-files>",
			firstKeptEntryId: "m-1",
			tokensBefore: 1000,
			fromHook: true,
			details: {
				readFiles: ["a.ts", "b.ts"],
				modifiedFiles: ["b.ts", "c.ts"],
			},
		} as unknown as SessionEntry;

		const merged = mergeFileOps(
			{
				read: new Set(["d.ts", "c.ts"]),
				written: new Set(["e.ts"]),
				edited: new Set(),
			},
			[prevEntry],
			"old\n\n<read-files>\nfrom-tag.ts\n</read-files>\n\n<modified-files>\nmod-tag.ts\n</modified-files>",
		);

		expect(merged.modifiedFiles).toEqual(["mod-tag.ts", "b.ts", "c.ts", "e.ts"]);
		expect(merged.readFiles).toEqual(["from-tag.ts", "a.ts", "d.ts"]);

		const cleaned = stripFileOperationTags(
			`${VALID_CHECKPOINT}\n\n<read-files>\na.ts\n</read-files>\n\n<modified-files>\nb.ts\n</modified-files>`,
		);
		expect(cleaned).toBe(VALID_CHECKPOINT);
	});
});

describe("carried file lists", () => {
	it("keeps only the most recently touched files, newest last", () => {
		const old = Array.from({ length: 300 }, (_, i) => `old-${i}.ts`);
		const previous = {
			type: "compaction",
			id: "cmp-1",
			details: { readFiles: old, modifiedFiles: [] },
		} as unknown as SessionEntry;
		const { readFiles } = mergeFileOps(
			{ read: new Set(["old-0.ts", "a-new.ts"]), written: new Set(), edited: new Set() },
			[previous],
		);
		expect(readFiles).toHaveLength(MAX_CARRIED_FILES);
		expect(readFiles.slice(-3)).toEqual(["old-299.ts", "old-0.ts", "a-new.ts"]);
		expect(readFiles).not.toContain("old-1.ts");
	});
});

describe("fastSummarize", () => {
	it("summarizes in a single pass when the transcript fits in the model budget", async () => {
		const calls: string[] = [];
		const result = await fastSummarize({
			conversation: "[User]: Hi\n\n[Assistant]: Hello!",
			previousSummary: "## Goal\nOld goal",
			promptBudgetBytes: 500_000,
			concurrency: 4,
			mode: "history",
			signal: new AbortController().signal,
			complete: async (prompt) => {
				calls.push(prompt);
				return makeResponse(VALID_CHECKPOINT, { usage: makeUsage(200, 100, 0.05) });
			},
		});

		expect(calls).toHaveLength(1);
		expect(calls[0]).toContain("<previous-summary>");
		expect(result.text).toBe(VALID_CHECKPOINT);
		expect(result.usage?.input).toBe(200);
		expect(result.usage?.output).toBe(100);
	});

	it("maps oversized conversations in parallel with bounded concurrency and merges once", async () => {
		const unit = "[User]: Implement feature\n\n[Assistant]: Updated files and ran tests.\n\n";
		const conversation = unit.repeat(900); // ~60 KB
		let inFlight = 0;
		let peakInFlight = 0;
		const mapPrompts: string[] = [];
		const reducePrompts: string[] = [];

		const result = await fastSummarize({
			conversation,
			previousSummary: "## Goal\nExisting goal",
			promptBudgetBytes: 24_000,
			concurrency: 3,
			mode: "history",
			signal: new AbortController().signal,
			complete: async (prompt) => {
				inFlight++;
				peakInFlight = Math.max(peakInFlight, inFlight);
				await new Promise((r) => setTimeout(r, 15));
				inFlight--;
				if (prompt.includes("<conversation-excerpt ")) {
					mapPrompts.push(prompt);
					return makeResponse(`Chunk summary #${mapPrompts.length}`, {
						usage: makeUsage(1000, 100, 0.01),
					});
				}
				reducePrompts.push(prompt);
				return makeResponse(VALID_CHECKPOINT, { usage: makeUsage(500, 200, 0.02) });
			},
		});

		expect(mapPrompts.length).toBeGreaterThanOrEqual(3);
		expect(reducePrompts).toHaveLength(1);
		// Previous summary must NOT be sent on map calls — only on the merge call.
		for (const p of mapPrompts) {
			expect(p).not.toContain("<previous-summary>");
		}
		expect(reducePrompts[0]).toContain("<previous-summary>");
		expect(reducePrompts[0]).toContain("### Part 1 of");
		expect(peakInFlight).toBeGreaterThan(1);
		expect(peakInFlight).toBeLessThanOrEqual(3);
		expect(result.text).toBe(VALID_CHECKPOINT);
		expect(result.usage?.input).toBe(mapPrompts.length * 1000 + 500);
	});

	it("falls back from single-pass context overflow to parallel map-reduce", async () => {
		const conversation = `${"x".repeat(4000)}\n\n`.repeat(8); // ~32 KB
		let attempt = 0;
		const result = await fastSummarize({
			conversation,
			promptBudgetBytes: 100_000,
			concurrency: 4,
			mode: "history",
			signal: new AbortController().signal,
			complete: async (prompt) => {
				attempt++;
				if (attempt === 1) {
					return makeResponse("", {
						stopReason: "error",
						errorMessage: "Your input exceeds the context window of this model",
					});
				}
				if (prompt.includes("<conversation-excerpt ")) {
					return makeResponse("Concise excerpt note");
				}
				return makeResponse(VALID_CHECKPOINT);
			},
		});

		expect(attempt).toBeGreaterThanOrEqual(3); // 1 failed single-pass + >=2 map + 1 reduce
		expect(result.text).toBe(VALID_CHECKPOINT);
	});

	it("splits only the overflowing map chunk recursively", async () => {
		const chunkA = `${"A".repeat(4000)}\n\n`.repeat(5); // ~20 KB
		const chunkB = `${"B".repeat(4000)}\n\n`.repeat(5); // ~20 KB
		const conversation = chunkA + chunkB;
		let bOverflowed = false;
		const seenPrompts: string[] = [];

		const result = await fastSummarize({
			conversation,
			promptBudgetBytes: 24_000,
			concurrency: 2,
			mode: "history",
			signal: new AbortController().signal,
			complete: async (prompt) => {
				seenPrompts.push(prompt);
				if (prompt.includes("<conversation-excerpt ")) {
					if (prompt.includes("BBBB") && !bOverflowed) {
						bOverflowed = true;
						return makeResponse("", {
							stopReason: "error",
							errorMessage: "prompt is too long: maximum context length exceeded",
						});
					}
					return makeResponse(prompt.includes("AAAA") ? "Notes A" : "Notes B-sub");
				}
				return makeResponse(VALID_CHECKPOINT);
			},
		});

		expect(bOverflowed).toBe(true);
		// Chunk A should only be summarized once; Chunk B failed once then split into 2 halves.
		const aMapCalls = seenPrompts.filter(
			(p) => p.includes("<conversation-excerpt ") && p.includes("AAAA") && !p.includes("BBBB"),
		);
		expect(aMapCalls).toHaveLength(1);
		expect(result.text).toBe(VALID_CHECKPOINT);
	});

	it("reduces oversized chunk notes hierarchically before final merge", async () => {
		const conversation = `${"line of conversation text\n\n".repeat(40)}`.repeat(50); // ~54 KB
		let batchReduceCalls = 0;
		let finalMergeCalls = 0;

		const result = await fastSummarize({
			conversation,
			promptBudgetBytes: 20_000,
			concurrency: 4,
			mode: "history",
			signal: new AbortController().signal,
			complete: async (prompt) => {
				if (prompt.includes("<conversation-excerpt ")) {
					// Return verbose ~7 KB notes per chunk so combined notes exceed 20 KB budget
					return makeResponse(`Note ${"z".repeat(7000)}`);
				}
				if (prompt.includes("Consolidate the chronological excerpt summaries")) {
					batchReduceCalls++;
					return makeResponse("Tightened batch note");
				}
				finalMergeCalls++;
				return makeResponse(VALID_CHECKPOINT);
			},
		});

		expect(batchReduceCalls).toBeGreaterThanOrEqual(1);
		expect(finalMergeCalls).toBe(1);
		expect(result.text).toBe(VALID_CHECKPOINT);
	});

	it("retries final merge once when a required heading is missing", async () => {
		let calls = 0;
		const result = await fastSummarize({
			conversation: "[User]: short chat",
			promptBudgetBytes: 500_000,
			concurrency: 4,
			mode: "history",
			signal: new AbortController().signal,
			complete: async () => {
				calls++;
				if (calls === 1) {
					return makeResponse("## Goal\nOnly a partial heading");
				}
				return makeResponse(VALID_CHECKPOINT);
			},
		});

		expect(calls).toBe(2);
		expect(result.text).toBe(VALID_CHECKPOINT);
	});

	it("aborts sibling parallel map calls when one chunk fails fatally", async () => {
		const conversation = `${"M".repeat(4000)}\n\n`.repeat(15); // ~60 KB
		let siblingAborted = false;
		let callCount = 0;

		await expect(
			fastSummarize({
				conversation,
				promptBudgetBytes: 20_000,
				concurrency: 4,
				mode: "history",
				signal: new AbortController().signal,
				complete: async (_prompt, signal) => {
					const idx = ++callCount;
					if (idx === 1) {
						return makeResponse("", {
							stopReason: "error",
							errorMessage: "invalid api key",
						});
					}
					await new Promise<void>((resolve) => {
						if (signal.aborted) {
							siblingAborted = true;
							resolve();
							return;
						}
						signal.addEventListener(
							"abort",
							() => {
								siblingAborted = true;
								resolve();
							},
							{ once: true },
						);
						setTimeout(resolve, 200);
					});
					return makeResponse("", { stopReason: "aborted" });
				},
			}),
		).rejects.toBeInstanceOf(FastCompactionError);

		expect(siblingAborted).toBe(true);
	});
});

describe("registerFastCompaction extension integration", () => {
	function setupExtension() {
		let compactHandler:
			| ((event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>)
			| undefined;
		const pi = {
			on: vi.fn((eventName: string, handler: typeof compactHandler) => {
				// The last registration is the one that builds the summary.
				if (eventName === "session_before_compact") compactHandler = handler;
			}),
			registerCommand: vi.fn(),
			getThinkingLevel: vi.fn(() => "high"),
		} as unknown as ExtensionAPI;

		registerFastCompaction(pi);
		expect(compactHandler).toBeDefined();
		return { pi, handler: compactHandler! };
	}

	it("returns undefined for local provider so local-qwen-compaction stays in charge", async () => {
		const { handler } = setupExtension();
		const res = await handler(
			{
				type: "session_before_compact",
				preparation: {
					firstKeptEntryId: "k1",
					messagesToSummarize: [{ role: "user", content: "hi", timestamp: 1 }],
					turnPrefixMessages: [],
					isSplitTurn: false,
					tokensBefore: 50_000,
					fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				},
				branchEntries: [],
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
			},
			{
				model: makeModel({ provider: "local", contextWindow: 98_304 }),
				modelRegistry: { streamSimple: vi.fn() },
				ui: { setStatus: vi.fn(), notify: vi.fn() },
			},
		);
		expect(res).toBeUndefined();
	});

	it("compacts split turns concurrently, tracks cumulative files, and clears UI status", async () => {
		const { handler } = setupExtension();
		const statuses: Array<string | undefined> = [];
		let inFlight = 0;
		let peakInFlight = 0;

		const streamSimple = vi.fn((_model, context) => ({
			result: async () => {
				inFlight++;
				peakInFlight = Math.max(peakInFlight, inFlight);
				await new Promise((r) => setTimeout(r, 15));
				inFlight--;
				const text = JSON.stringify(context);
				if (text.includes("## Original Request")) {
					return makeResponse(VALID_TURN_PREFIX, { usage: makeUsage(150, 60, 0.02) });
				}
				return makeResponse(
					`${VALID_CHECKPOINT}\n\n<read-files>\nignored-duplicate.ts\n</read-files>`,
					{ usage: makeUsage(400, 120, 0.05) },
				);
			},
		}));

		const result = (await handler(
			{
				type: "session_before_compact",
				preparation: {
					firstKeptEntryId: "entry-99",
					messagesToSummarize: [{ role: "user", content: "Earlier work", timestamp: 1 }],
					turnPrefixMessages: [{ role: "user", content: "Current split turn", timestamp: 2 }],
					isSplitTurn: true,
					tokensBefore: 243_400,
					previousSummary: "## Goal\nPrevious",
					fileOps: {
						read: new Set(["read-only.ts", "edited.ts"]),
						written: new Set(["written.ts"]),
						edited: new Set(["edited.ts"]),
					},
				},
				branchEntries: [
					{
						type: "compaction",
						id: "prev-cmp",
						parentId: null,
						timestamp: new Date().toISOString(),
						summary: "old",
						firstKeptEntryId: "e0",
						tokensBefore: 1000,
						fromHook: true,
						details: { readFiles: ["carried.ts"], modifiedFiles: ["old-mod.ts"] },
					},
				],
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
			},
			{
				model: makeModel({ contextWindow: 272_000 }),
				modelRegistry: { streamSimple },
				ui: {
					setStatus: (_key: string, text: string | undefined) => statuses.push(text),
					notify: vi.fn(),
				},
			},
		)) as {
			compaction: {
				summary: string;
				firstKeptEntryId: string;
				tokensBefore: number;
				usage: Usage;
				details: { readFiles: string[]; modifiedFiles: string[] };
			};
		};

		expect(peakInFlight).toBe(2);
		expect(result.compaction.firstKeptEntryId).toBe("entry-99");
		expect(result.compaction.tokensBefore).toBe(243_400);
		expect(result.compaction.usage.input).toBe(550);
		expect(result.compaction.usage.output).toBe(180);
		expect(result.compaction.summary).toContain("**Turn Context (split turn):**");
		expect(result.compaction.summary).toContain("## Original Request");
		expect(result.compaction.summary).not.toContain("ignored-duplicate.ts");
		expect(result.compaction.details).toEqual({
			readFiles: ["carried.ts", "read-only.ts"],
			modifiedFiles: ["old-mod.ts", "written.ts", "edited.ts"],
		});
		// Status cleared in finally
		expect(statuses[statuses.length - 1]).toBeUndefined();
	});

	it("cancels cleanly on abort without falling back to default compaction", async () => {
		const { handler } = setupExtension();
		const abort = new AbortController();
		abort.abort();

		const res = await handler(
			{
				type: "session_before_compact",
				preparation: {
					firstKeptEntryId: "entry-1",
					messagesToSummarize: [{ role: "user", content: "Hi", timestamp: 1 }],
					turnPrefixMessages: [],
					isSplitTurn: false,
					tokensBefore: 200_000,
					fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				},
				branchEntries: [],
				reason: "manual",
				willRetry: false,
				signal: abort.signal,
			},
			{
				model: makeModel(),
				modelRegistry: { streamSimple: vi.fn() },
				ui: { setStatus: vi.fn(), notify: vi.fn() },
			},
		);

		expect(res).toEqual({ cancel: true });
	});

	it("falls back to Pi default compaction with a warning on unexpected failure", async () => {
		const { handler } = setupExtension();
		const notify = vi.fn();
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const streamSimple = vi.fn(() => ({
			result: async () =>
				makeResponse("", {
					stopReason: "error",
					errorMessage: "insufficient_quota",
				}),
		}));

		try {
			const res = await handler(
				{
					type: "session_before_compact",
					preparation: {
						firstKeptEntryId: "entry-1",
						messagesToSummarize: [{ role: "user", content: "Hi", timestamp: 1 }],
						turnPrefixMessages: [],
						isSplitTurn: false,
						tokensBefore: 200_000,
						fileOps: { read: new Set(), written: new Set(), edited: new Set() },
					},
					branchEntries: [],
					reason: "manual",
					willRetry: false,
					signal: new AbortController().signal,
				},
				{
					model: makeModel(),
					modelRegistry: { streamSimple },
					ui: { setStatus: vi.fn(), notify },
				},
			);

			expect(res).toBeUndefined();
			expect(notify).toHaveBeenCalledWith(
				expect.stringContaining("falling back to default"),
				"warning",
			);
		} finally {
			warnSpy.mockRestore();
		}
	});
});
