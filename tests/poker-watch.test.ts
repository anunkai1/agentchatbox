import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { Frame, StartFeed, Turn } from "../extensions/poker-watch/feed.js";
import { registerPokerWatch } from "../extensions/poker-watch/index.js";

const turn: Turn = {
	table: "3",
	id: "123:preflop:2:100",
	age: 100,
	cards: ["Qs", "3c"],
	spot: { toCallCents: 100 },
};

function harness() {
	let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	let shutdown!: () => void;
	let readFrame!: (frame: Frame) => void;
	let endFeed!: (reason: string) => void;
	const notes: string[] = [];
	const close = vi.fn();
	const start: StartFeed = (onFrame, onEnd) => {
		readFrame = onFrame;
		endFeed = onEnd;
		return close;
	};
	const replies: Array<{ signal: AbortSignal; send: (text: string) => void }> = [];
	const ctx = {
		model: { id: "test-model" },
		ui: { notify: vi.fn() },
		modelRegistry: {
			hasConfiguredAuth: () => true,
			streamSimple(_model: unknown, _context: unknown, { signal }: { signal: AbortSignal }) {
				return {
					result: () =>
						new Promise((resolve) =>
							replies.push({
								signal,
								send: (text) => resolve({ stopReason: "stop", content: [{ type: "text", text }] }),
							}),
						),
				};
			},
		},
	} as unknown as ExtensionCommandContext;
	const api = {
		on(_event: string, cb: () => void) {
			shutdown = cb;
		},
		registerCommand(_name: string, params: { handler: typeof handler }) {
			handler = params.handler;
		},
		sendMessage(message: { content: string }, opts: unknown) {
			expect(opts).toEqual({ triggerTurn: false });
			notes.push(message.content);
		},
	} as unknown as ExtensionAPI;
	registerPokerWatch(api, start);
	return {
		command: (action: string) => handler(action, ctx),
		frame: (...turns: Turn[]) => readFrame({ state: "live", turns }),
		disconnect: () => endFeed("disconnected"),
		shutdown: () => shutdown(),
		close,
		notes,
		replies,
	};
}

const suggestion = "FOLD\nToo weak to call the raise.";

describe("poker watcher", () => {
	it("advises once per decision with the action first, including simultaneous tables", async () => {
		const h = harness();
		await h.command("start");
		await h.command("start");
		const other = { ...turn, table: "4" };
		h.frame(turn, other);
		h.frame(turn, other);
		expect(h.replies).toHaveLength(2);
		h.replies[0].send(suggestion);
		h.replies[1].send("RAISE TO $3.50\nYou have position.");
		await Promise.resolve();
		expect(h.notes).toEqual([
			"**FOLD.** Q♠3♣ — Too weak to call the raise.",
			"**RAISE TO $3.50.** Q♠3♣ — You have position.",
		]);
		h.frame(turn, { ...other, id: "125:preflop:4:200" });
		expect(h.replies).toHaveLength(3);
		h.shutdown();
	});

	it("tags flagged bot-like opponents in the live advice note", async () => {
		const h = harness();
		await h.command("start");
		h.frame({
			...turn,
			spot: {
				toCallCents: 100,
				seats: [
					{ position: "BB", hero: true, botLike: true },
					{ position: "BTN", hero: false, botLike: true },
					{ position: "CO", hero: false },
				],
			},
		});
		h.replies[0].send("CALL\nGood price in position.");
		await Promise.resolve();
		expect(h.notes).toEqual(["**CALL.** Q♠3♣ [BTN Bot?] — Good price in position."]);
		h.shutdown();
	});

	it("skips stale snapshots and discards unfinished advice when the turn changes", async () => {
		const h = harness();
		await h.command("start");
		h.frame({ ...turn, age: 4001 });
		expect(h.replies).toHaveLength(0);
		h.frame(turn);
		h.frame();
		expect(h.replies[0].signal.aborted).toBe(true);
		h.replies[0].send(suggestion);
		await Promise.resolve();
		expect(h.notes).toEqual([]);
		h.shutdown();
	});

	it("drops malformed or impossible model advice", async () => {
		const h = harness();
		await h.command("start");
		h.frame(turn, { ...turn, table: "4" });
		h.replies[0].send("CHECK\nSee a free flop.");
		h.replies[1].send("Consider either calling or folding.");
		await Promise.resolve();
		expect(h.notes).toEqual([]);
		h.shutdown();
	});

	it.each([
		"stop",
		"shutdown",
		"disconnect",
	] as const)("aborts outstanding work on %s", async (ending) => {
		const h = harness();
		await h.command("start");
		h.frame(turn);
		if (ending === "stop") await h.command("stop");
		else h[ending]();
		expect(h.close).toHaveBeenCalledOnce();
		expect(h.replies[0].signal.aborted).toBe(true);
		h.replies[0].send(suggestion);
		await Promise.resolve();
		expect(h.notes).toEqual([]);
	});
});
