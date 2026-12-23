import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AcbSessions } from "../extensions/delegate/lib.js";
import registerLongSummary, {
	ASK_AGAIN_GROWTH_CHARS,
	BACKUP_LIMIT_WARNING_CHARS,
	LONG_SUMMARY_CHARS,
	longSummaryCard,
	trimMiddle,
} from "../extensions/fast-compaction/long-summary.js";
import { CHOICE_CARD_STATUS_KEY, parseChoiceCard } from "../src/shared/choice-card.js";

vi.mock("../extensions/delegate/lib.js", async (original) => ({
	...(await original<object>()),
	readDelegation: (id: string) => (id === "worker" ? { id } : null),
}));

const SHORT = `## Goal
Ship it.

## Constraints & Preferences
- Keep the prices.

## Progress
### Done
- [x] Most of it.

### In Progress
- (none)

### Blocked
- (none)

## Key Decisions
- (none)

## Next Steps
1. Finish.

## Critical Context
- (none)`;

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

function setup({ sessionId = "main", available = true, reply = SHORT, input = "" } = {}) {
	const handlers = new Map<string, Handler>();
	const entries: SessionEntry[] = [];
	const notes: string[] = [];
	const prompts: string[] = [];
	const notify = vi.fn();
	let status: string | undefined;
	let command: (args: string, ctx: unknown) => Promise<void> = async () => {};
	const acb = {
		available,
		create: vi.fn(async () => "new-chat"),
		prompt: vi.fn(async () => {}),
	};
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerCommand: (_name: string, options: { handler: typeof command }) => {
			command = options.handler;
		},
		appendEntry: (customType: string, data: unknown) =>
			entries.push({ type: "custom", id: `c${entries.length}`, customType, data } as never),
		sendMessage: (message: { content: string }) => notes.push(message.content),
		getThinkingLevel: () => "high",
		getSessionName: () => "Shop work",
	};
	registerLongSummary(pi as unknown as ExtensionAPI, acb as unknown as AcbSessions);
	const ctx = {
		cwd: "/work",
		model: { provider: "openai", id: "gpt", reasoning: false, contextWindow: 272_000 },
		waitForIdle: async () => {},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => "/sessions/main.jsonl",
			getBranch: () => entries,
			buildSessionProjection: () => ({
				messages: [{ role: "user", content: "latest request", timestamp: 1 }],
			}),
		},
		modelRegistry: {
			streamSimple: (_model: unknown, context: unknown) => ({
				result: async () => {
					prompts.push(JSON.stringify(context));
					return { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" };
				},
			}),
		},
		ui: {
			input: vi.fn(async (): Promise<string | undefined> => input),
			notify,
			setStatus: (key: string, text?: string) => {
				if (key === CHOICE_CARD_STATUS_KEY) status = text;
			},
		},
	};
	return {
		acb,
		ctx,
		entries,
		notes,
		notify,
		prompts,
		card: () => parseChoiceCard(status),
		raw: () => status,
		run: (args: string) => command(args, ctx),
		fire: (name: string, event: Record<string, unknown> = {}) => handlers.get(name)?.(event, ctx),
		compact(chars: number, id = `cmp${entries.length}`) {
			entries.push({ type: "compaction", id, summary: "x".repeat(chars) } as never);
			return handlers.get("session_compact")?.({}, ctx);
		},
	};
}

describe("long summary choices", () => {
	let chat: ReturnType<typeof setup>;
	beforeEach(() => {
		chat = setup();
	});

	it("asks only once the summary passes the limit", () => {
		chat.compact(LONG_SUMMARY_CHARS);
		expect(chat.card()).toBeNull();
		chat.compact(52_000);
		expect(chat.card()?.message).toContain("52,000 characters, or 5% of this AI's memory");
		expect(chat.card()?.choices.map((choice) => choice.command)).toEqual([
			"/summary fresh",
			"/summary shorten",
			"/summary keep",
		]);
	});

	it("warns about the backup summariser only when close to its limit", () => {
		expect(longSummaryCard(BACKUP_LIMIT_WARNING_CHARS - 1, 272_000).message).not.toContain("backup");
		expect(longSummaryCard(BACKUP_LIMIT_WARNING_CHARS, 272_000).message).toContain("backup");
	});

	it("stays quiet after Keep going until it has grown a lot, including after a restart", async () => {
		chat.compact(52_000);
		await chat.run("keep");
		expect(chat.card()).toBeNull();
		chat.compact(52_000 + ASK_AGAIN_GROWTH_CHARS);
		expect(chat.card()).toBeNull();
		chat.fire("session_start");
		expect(chat.card()).toBeNull();
		chat.compact(52_001 + ASK_AGAIN_GROWTH_CHARS);
		expect(chat.card()).not.toBeNull();
	});

	it("never asks in a worker's chat or outside ACB", () => {
		for (const other of [setup({ sessionId: "worker" }), setup({ available: false })]) {
			other.compact(90_000);
			expect(other.raw()).toBeUndefined();
		}
	});

	it("uses the shortened summary for replies and the next compaction, keeping the original", async () => {
		chat.ctx.ui.input.mockResolvedValue("the supplier prices");
		chat.compact(60_000);
		await chat.run("shorten");
		expect(chat.prompts[0]).toContain("the supplier prices");
		expect(chat.card()).toBeNull();
		expect((chat.entries[0] as { summary: string }).summary).toHaveLength(60_000);

		const user = { role: "user", content: "hi" };
		const result = chat.fire("context", {
			messages: [{ role: "compactionSummary", summary: "x" }, user],
		});
		expect(result).toEqual({ messages: [{ role: "compactionSummary", summary: SHORT }, user] });

		const preparation = { previousSummary: "x" };
		chat.fire("session_before_compact", { preparation });
		expect(preparation.previousSummary).toBe(SHORT);

		// The next compaction has its own summary; the old short one must not replace it.
		chat.compact(10_000);
		expect(chat.fire("context", { messages: [] })).toBeUndefined();
	});

	it("changes nothing when shortening is cancelled or gives an unusable answer", async () => {
		chat.compact(60_000);
		const first = chat.raw();
		chat.ctx.ui.input.mockResolvedValue(undefined);
		await chat.run("shorten");
		expect(chat.prompts).toHaveLength(0);
		expect(chat.card()?.choices).toHaveLength(3);
		expect(chat.raw()).not.toBe(first); // A new revision re-enables the buttons.

		const bad = setup({ reply: "Sorry, no." });
		bad.compact(60_000);
		await bad.run("shorten");
		expect(bad.entries).toHaveLength(1);
		expect(bad.notify).toHaveBeenCalledWith(expect.stringContaining("didn't work"), "error");
		expect(bad.card()?.choices).toHaveLength(3);
	});

	it("shows the handover first and starts the new chat only when told to", async () => {
		chat = setup({ reply: "## What we're doing\nThe shop." });
		chat.compact(60_000);
		await chat.run("fresh");
		expect(chat.notes[0]).toContain("The shop.");
		expect(chat.acb.create).not.toHaveBeenCalled();
		expect(chat.card()?.choices[0].command).toBe("/summary start");

		chat.ctx.ui.input.mockResolvedValue("the invoice is unpaid");
		await chat.run("change");
		expect(chat.prompts[1]).toContain("the invoice is unpaid");

		await chat.run("start");
		const choice = { provider: "openai", modelId: "gpt", thinkingLevel: "high" };
		expect(chat.acb.create).toHaveBeenCalledWith("/work", choice);
		const [id, message] = chat.acb.prompt.mock.calls[0] as unknown as [string, string];
		expect(id).toBe("new-chat");
		expect(message).toContain("[Shop work](/s/main)");
		expect(message).toContain("The shop.");
		expect(chat.card()?.choices[0].href).toBe("/s/new-chat");
		expect(chat.notes.at(-1)).toContain("(/s/new-chat)");
		chat.fire("session_start");
		expect(chat.card()).toBeNull();
	});

	it("keeps the handover when the new chat cannot be started", async () => {
		chat.compact(60_000);
		await chat.run("fresh");
		chat.acb.create.mockRejectedValueOnce(new Error("live session limit"));
		await chat.run("start");
		expect(chat.notify).toHaveBeenCalledWith(expect.stringContaining("live session limit"), "error");
		expect(chat.card()?.choices[0].command).toBe("/summary start");
	});
});

describe("trimMiddle", () => {
	it("keeps the start and the end within the budget without broken characters", () => {
		const text = `START${"é".repeat(5_000)}END`;
		const trimmed = trimMiddle(text, 1_001);
		expect(trimmed.startsWith("START")).toBe(true);
		expect(trimmed.endsWith("END")).toBe(true);
		expect(trimmed).not.toContain("\uFFFD");
		expect(trimMiddle("short", 100)).toBe("short");
	});
});

describe("parseChoiceCard", () => {
	it("drops buttons that are neither a slash command nor a chat link", () => {
		const card = parseChoiceCard(
			JSON.stringify({
				title: "T",
				message: "M",
				choices: [
					{ label: "ok", command: "/summary keep" },
					{ label: "chat", href: "/s/abc-1" },
					{ label: "text", command: "delete everything" },
					{ label: "away", href: "https://example.com" },
					{ label: "script", href: "javascript:alert(1)" },
				],
			}),
		);
		expect(card?.choices.map((choice) => choice.label)).toEqual(["ok", "chat"]);
		expect(parseChoiceCard("{")).toBeNull();
		expect(parseChoiceCard(undefined)).toBeNull();
	});
});
