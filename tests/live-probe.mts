// Manual integration check against the already-running Server4 poker model.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Turn } from "../extensions/poker-watch/feed.ts";
import {
	buildPokerBenchPrompt,
	formatPokerBenchAdvice,
	POKERBENCH_SYSTEM,
} from "../extensions/poker-watch/pokerbench.ts";

const preflop: Turn = {
	table: "synthetic",
	id: "preflop",
	age: 0,
	cards: ["Qs", "Js"],
	spot: {
		street: "preflop",
		position: "BB",
		board: [],
		smallBlindCents: 20,
		bigBlindCents: 40,
		potCents: 180,
		toCallCents: 80,
		actionLine: [
			["preflop", "UTG", "FOLD", 0, 0],
			["preflop", "HJ", "FOLD", 0, 0],
			["preflop", "CO", "RAISE", 120, 120],
			["preflop", "BTN", "FOLD", 0, 0],
			["preflop", "SB", "FOLD", 0, 20],
		],
		seats: [
			{ position: "CO", hero: false, remainingCents: 4000, streetBetCents: 120 },
			{ position: "BB", hero: true, remainingCents: 4000, streetBetCents: 40 },
		],
	},
};

const turn: Turn = {
	table: "synthetic",
	id: "turn",
	age: 0,
	cards: ["Qs", "Ts"],
	spot: {
		street: "turn",
		position: "CO",
		board: ["Js", "9s", "6d", "Td"],
		smallBlindCents: 20,
		bigBlindCents: 40,
		potCents: 900, // 15 BB before BB's 7.5 BB turn bet.
		toCallCents: 300,
		actionLine: [
			["preflop", "CO", "RAISE", 120, 120],
			["preflop", "BB", "CALL", 80, 120],
			["flop", "BB", "CHECK", 0, 0],
			["flop", "CO", "BET", 170, 170],
			["flop", "BB", "CALL", 170, 170],
			["turn", "BB", "BET", 300, 300],
		],
		seats: [
			{ position: "BB", hero: false, remainingCents: 4000, streetBetCents: 300 },
			{ position: "CO", hero: true, remainingCents: 4000, streetBetCents: 0 },
		],
	},
};

const samples = [preflop, turn].map((fixture) => {
	const user = buildPokerBenchPrompt(fixture);
	assert.ok(user, `No prompt for ${fixture.id}`);
	return { fixture, prompt: { system: POKERBENCH_SYSTEM, user } };
});
const key = (await readFile("/home/lepton/.secrets/services/server4-qwen/api-key", "utf8")).trim();
assert.ok(key, "Missing Server4 API key");

for (const { fixture, prompt } of samples) {
	const started = performance.now();
	let raw: string | null = null;
	let advice: string | null = null;
	let rejected: string | undefined;
	try {
		const response = await fetch("http://127.0.0.1:8088/v1/chat/completions", {
			method: "POST",
			headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
			body: JSON.stringify({
				model: "qwen4-35b-a3b-ud-q3",
				messages: [
					{ role: "system", content: prompt.system },
					{ role: "user", content: prompt.user },
				],
				temperature: 0,
				max_tokens: 48,
				chat_template_kwargs: { enable_thinking: false, reasoning_effort: "off" },
			}),
		});
		if (!response.ok) {
			rejected = `HTTP ${response.status}`;
		} else {
			const choice = (await response.json())?.choices?.[0];
			raw = typeof choice?.message?.content === "string" ? choice.message.content : null;
			if (!raw) rejected = "No text in the completion";
			else if (choice.finish_reason !== "stop") rejected = "Completion did not finish normally";
			else {
				advice = formatPokerBenchAdvice(raw, fixture) ?? null;
				if (!advice) rejected = "PokerBench parser rejected the action or size";
			}
		}
	} catch (error) {
		// Never print request details or error strings that could contain headers.
		rejected =
			error instanceof Error && error.name === "TimeoutError"
				? "Request timed out after 10 s"
				: "Request failed or response was not JSON";
	}
	const ms = Math.round(performance.now() - started);
	console.log(JSON.stringify({ name: fixture.id, prompt, raw, ms, advice, rejected }));
	if (rejected) process.exitCode = 1;
}
