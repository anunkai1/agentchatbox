import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { Frame, StartFeed, Turn } from "../extensions/poker-watch/feed.js";
import { registerPokerWatch } from "../extensions/poker-watch/index.js";
import {
	buildPokerBenchPrompt,
	formatPokerBenchAdvice,
	POKERBENCH_SYSTEM,
} from "../extensions/poker-watch/pokerbench.js";

const turn: Turn = {
	table: "3",
	id: "123:preflop:2:100",
	age: 100,
	cards: ["Qs", "3c"],
	spot: { toCallCents: 100 },
};

const turnSpot: Turn = {
	...turn,
	cards: ["Qs", "Ac"],
	spot: {
		street: "turn",
		position: "BTN",
		board: ["5c", "Td", "2h", "Ks"],
		bigBlindCents: 40,
		smallBlindCents: 20,
		potCents: 662,
		toCallCents: 160,
		equityPct: 55,
		seats: [
			{ position: "BTN", hero: true, remainingCents: 500, streetBetCents: 80 },
			{ position: "BB", remainingCents: 3430, botLike: true },
			{ position: "SB", remainingCents: 4200 },
		],
		actionLine: [
			["preflop", "BTN", "RAISE", 100, 100],
			["preflop", "SB", "CALL", 80, 100],
			["preflop", "BB", "CALL", 60, 100],
			["flop", "SB", "BET", 47, 47],
			["flop", "BB", "CALL", 47, 47],
			["flop", "BTN", "CALL", 47, 47],
			["turn", "SB", "CHECK", 0, 0],
			["turn", "BB", "BET", 80, 80],
			["turn", "BTN", "CALL", 80, 80],
			["turn", "SB", "RAISE", 240, 240],
			["turn", "BB", "CALL", 160, 240],
		],
	},
};

const pokerModel = { id: "qwen4-35b-a3b-ud-q3", provider: "local" };
const cloudModel = { id: "test-model", provider: "cloud" };
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(model = cloudModel, qwenAvailable = true) {
	let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	let shutdown!: () => void;
	let readFrame!: (frame: Frame) => void;
	let endFeed!: (reason: string) => void;
	const notes: string[] = [];
	const close = vi.fn();
	const notify = vi.fn();
	const start: StartFeed = (onFrame, onEnd) => {
		readFrame = onFrame;
		endFeed = onEnd;
		return close;
	};
	const replies: Array<{
		model: unknown;
		context: { systemPrompt: string; messages: [{ content: string }] };
		options: { signal: AbortSignal; maxTokens: number };
		signal: AbortSignal;
		send: (text: string) => void;
		fail: () => void;
	}> = [];
	const ctx = {
		model,
		ui: { notify },
		modelRegistry: {
			hasConfiguredAuth: () => true,
			find: (provider: string, id: string) =>
				qwenAvailable && provider === pokerModel.provider && id === pokerModel.id
					? pokerModel
					: undefined,
			streamSimple(
				model: unknown,
				context: (typeof replies)[number]["context"],
				options: { signal: AbortSignal; maxTokens: number },
			) {
				return {
					result: () =>
						new Promise((resolve, reject) =>
							replies.push({
								model,
								context,
								options,
								signal: options.signal,
								send: (text) => resolve({ stopReason: "stop", content: [{ type: "text", text }] }),
								fail: () => reject(new Error("provider unavailable")),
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
		notify,
		notes,
		replies,
	};
}

const suggestion = "FOLD\nToo weak to call the raise.";

describe("PokerBench prompt and advice", () => {
	const seat = (bigBlinds: number, extra = {}) => ({ remainingCents: bigBlinds * 40, ...extra });
	it.each([
		["the hero is the short one", [seat(15, { hero: true }), seat(100)], "15.0"],
		[
			"one opponent is all in and another is deep",
			[seat(80, { hero: true }), seat(0, { allIn: true }), seat(90)],
			"80.0",
		],
		[
			"the only opponent is all in for 50",
			[seat(80, { hero: true }), seat(0, { allIn: true, streetBetCents: 2000 })],
			"50.0",
		],
		[
			"bets are already in front",
			[seat(98, { hero: true, streetBetCents: 80 }), seat(120)],
			"100.0",
		],
	])("gives the effective stack when %s", (_, seats, chips) => {
		const prompt = buildPokerBenchPrompt({ ...turnSpot, spot: { ...turnSpot.spot, seats } });
		expect(prompt).toContain(`The effective stack is ${chips} chips.`);
	});

	it("serialises chronological streets, card words, raise-to totals and BB units without HUD stats", () => {
		const prompt = buildPokerBenchPrompt(turnSpot);
		expect(prompt).toContain("The effective stack is 14.5 chips. This is a short stack");
		expect(prompt).toContain(
			"your position is BTN, and your holding is [Queen of Spade and Ace of Club]",
		);
		expect(prompt).toContain(
			"Before the flop, BTN raise 2.5 chips, SB call, and BB call. Assume that all other players not mentioned folded.",
		);
		expect(prompt).toContain(
			"The flop comes Five Of Club, Ten Of Diamond, and Two Of Heart, then SB bet 1.18 chips, BB call, and BTN call.",
		);
		expect(prompt).toContain(
			"The turn comes King Of Spade, then SB check, BB bet 2.0 chips, BTN call, SB raise 6.0 chips, and BB call.",
		);
		expect(prompt).toContain("the current pot size is 16.55 chips");
		expect(prompt).not.toMatch(/equity|botLike|vpip|river/);
		expect(prompt?.endsWith("Do not explain your answer.\nYour optimal action is:")).toBe(true);
	});

	it("calls out short opponents and does not invent folds for players yet to act", () => {
		const prompt = buildPokerBenchPrompt({
			...turnSpot,
			spot: {
				...turnSpot.spot,
				street: "preflop",
				board: [],
				actionLine: [],
				smallBlindCents: 16,
				seats: [{ position: "BB", remainingCents: 400 }],
			},
		});
		expect(prompt).toContain("The small blind is 0.4 chips");
		expect(prompt).toContain("The effective stack is 10.0 chips. This is a short stack");
		expect(prompt).toContain(
			"Before the flop, there has been no action yet. BB is still in the hand.",
		);
		expect(prompt).not.toContain("The flop comes");
	});

	it("formats raise-to and bet totals without adding the hero's earlier bet", () => {
		expect(formatPokerBenchAdvice('```json\n{"action":"raise","size":12.5}\n```', turnSpot)).toBe(
			"**RAISE TO 12.5 BB.** Q♠A♣",
		);
		const free = { ...turnSpot, spot: { ...turnSpot.spot, toCallCents: 0, seats: [] } };
		expect(formatPokerBenchAdvice('{"action":"bet","size":2.75}', free)).toBe(
			"**BET 2.75 BB.** Q♠A♣",
		);
		expect(formatPokerBenchAdvice('{"action":"check"}', free)).toBe("**CHECK.** Q♠A♣");
		expect(formatPokerBenchAdvice('{"action":"call"}', turnSpot)).toBe("**CALL.** Q♠A♣");
		expect(formatPokerBenchAdvice('{"action":"call"}', free)).toBeUndefined();
	});

	it("takes the first object and appends additional model output as-is", () => {
		const raw =
			'Decision: {"action":"fold","detail":{"text":"Nothing } extra"}}\n{"action":"call"}';
		expect(formatPokerBenchAdvice(raw, turnSpot)).toBe(`**FOLD.** Q♠A♣\n\n${raw}`);
	});

	it.each([
		"not JSON",
		'{junk} {"action":"fold"}',
		'{"action":"all-in"}',
		'{"action":"raise"}',
		'{"action":"raise","size":"12.5"}',
		'{"action":"raise","size":1e999}',
		'{"action":"bet","size":-2}',
		'{"action":"raise","size":5.9}',
		'{"action":"bet","size":3}',
		'{"action":"check"}',
	])("rejects junk or impossible advice: %s", (text) => {
		expect(formatPokerBenchAdvice(text, turnSpot)).toBeUndefined();
	});
});

describe("poker watcher", () => {
	it("uses the PokerBench builder and parser only for the exact local model", async () => {
		const local = harness(pokerModel);
		const cloud = harness({ ...pokerModel, provider: "cloud" });
		for (const h of [local, cloud]) {
			await h.command("start");
			h.frame(turnSpot);
		}
		expect(local.replies[0].context).toMatchObject({
			systemPrompt: POKERBENCH_SYSTEM,
			messages: [{ role: "user", content: buildPokerBenchPrompt(turnSpot) }],
		});
		expect(local.replies[0].options).toMatchObject({
			maxTokens: 48,
			temperature: 0,
		});
		expect(cloud.replies[0].context).toMatchObject({
			systemPrompt: expect.stringContaining("two plain-text lines"),
		});
		expect(cloud.replies[0].options.maxTokens).toBe(160);
		local.replies[0].send('{"action":"fold"}');
		cloud.replies[0].send(suggestion);
		await settle();
		expect(local.notes).toEqual(["**FOLD.** Q♠A♣"]);
		expect(cloud.notes[0]).toContain("Too weak to call the raise.");
		local.shutdown();
		cloud.shutdown();
	});
	it("advises once per decision with the action first, including simultaneous tables", async () => {
		const h = harness();
		await h.command("start");
		await h.command("start");
		const nl50 = { ...turn, spot: { ...turn.spot, bigBlindCents: 50 } };
		const nl100 = { ...turn, table: "4", spot: { ...turn.spot, bigBlindCents: 100 } };
		h.frame(nl50, nl100);
		h.frame(nl50, nl100);
		expect(h.replies).toHaveLength(2);
		for (const reply of h.replies) reply.send("RAISE TO $3.50\nYou have position.");
		await settle();
		expect(h.notes).toEqual([
			"**RAISE TO 7 BB.** Q♠3♣ — You have position.",
			"**RAISE TO 3.5 BB.** Q♠3♣ — You have position.",
		]);
		h.frame(nl50, { ...nl100, id: "125:preflop:4:200" });
		expect(h.replies).toHaveLength(3);
		h.shutdown();
	});

	it("skips sized advice when the table's blind is missing", async () => {
		const h = harness();
		await h.command("start");
		h.frame(turn);
		h.replies[0].send("RAISE TO $3.50\nYou have position.");
		await settle();
		expect(h.notes).toEqual([]);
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
		await settle();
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
		await settle();
		expect(h.notes).toEqual([]);
		h.shutdown();
	});

	it("drops malformed or impossible model advice", async () => {
		const h = harness();
		await h.command("start");
		h.frame(turn, { ...turn, table: "4" });
		h.replies[0].send("CHECK\nSee a free flop.");
		h.replies[1].send("Consider either calling or folding.");
		await settle();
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
		await settle();
		expect(h.notes).toEqual([]);
	});
});

describe("hybrid poker watcher", () => {
	it("sends the cloud a clean Qwen action and the same spot, and publishes only the final pick", async () => {
		const h = harness();
		await h.command("start hybrid");
		await h.command("status");
		expect(h.notify).toHaveBeenLastCalledWith(
			expect.stringContaining("Hybrid: Qwen Poker → test-model"),
			"info",
		);
		h.frame(turnSpot);
		expect(h.replies).toHaveLength(1);
		expect(h.replies[0].model).toBe(pokerModel);
		h.replies[0].send('Extra raw text {"action":"raise","size":12.5,"private":"not sent"}');
		await settle();
		expect(h.notes).toEqual([]);
		const review = h.replies[1];
		expect(review.model).toBe(cloudModel);
		expect(review.context.systemPrompt).toContain("agree or override");
		expect(JSON.parse(review.context.messages[0].content)).toEqual({
			cards: turnSpot.cards,
			...turnSpot.spot,
			qwenRecommendation: "RAISE TO 12.5 BB",
		});
		review.send("CALL\nRaising folds out worse hands.");
		await settle();
		expect(h.notes).toEqual(["**CALL.** Q♠A♣ [BB Bot?] — Raising folds out worse hands."]);
		h.shutdown();
	});

	it.each(["error", "invalid"])("falls back to Qwen on %s cloud advice", async (failure) => {
		const h = harness();
		await h.command("start hybrid");
		h.frame(turnSpot);
		h.replies[0].send('{"action":"call"}');
		await settle();
		if (failure === "error") h.replies[1].fail();
		else h.replies[1].send("CHECK\nSee a free card.");
		await settle();
		expect(h.notes).toEqual(["**CALL.** Q♠A♣ — Qwen only"]);
		h.shutdown();
	});

	it("uses one 6.5-second budget even if the cloud ignores the abort", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			const h = harness();
			await h.command("start hybrid");
			h.frame(turnSpot);
			vi.advanceTimersByTime(1700);
			h.frame(turnSpot);
			h.replies[0].send('{"action":"fold"}');
			await settle();
			vi.advanceTimersByTime(4600);
			h.frame(turnSpot);
			expect(h.notes).toEqual([]);
			vi.advanceTimersByTime(200);
			expect(h.replies[1].signal.aborted).toBe(true);
			expect(h.notes).toEqual(["**FOLD.** Q♠A♣ — Qwen only"]);
			h.replies[1].send("CALL\nGetting a good price.");
			await settle();
			expect(h.notes).toHaveLength(1);
			h.shutdown();
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels both stages for overtaken decisions without posting a fallback", async () => {
		const h = harness();
		await h.command("start hybrid");
		const other = { ...turnSpot, table: "5" };
		h.frame(turnSpot, other);
		h.replies[0].send('{"action":"fold"}');
		await settle();
		h.frame();
		expect(h.replies.every((reply) => reply.signal.aborted)).toBe(true);
		h.replies[1].send('{"action":"call"}');
		h.replies[2].send(suggestion);
		await settle();
		expect(h.replies).toHaveLength(3);
		expect(h.notes).toEqual([]);
		h.shutdown();
	});

	it("requires both a configured Qwen and a selected cloud model", async () => {
		const local = harness(pokerModel);
		await local.command("start hybrid");
		expect(local.notify).toHaveBeenCalledWith(
			expect.stringContaining("Select a cloud model"),
			"warning",
		);
		const missing = harness(cloudModel, false);
		await missing.command("start hybrid");
		expect(missing.notify).toHaveBeenCalledWith(
			expect.stringContaining("configured Server4 Qwen"),
			"warning",
		);
	});
});
