import { describe, expect, it } from "vitest";
import {
	formatQuota,
	QUOTA_REQUEST_CHANNEL,
	type QuotaSummary,
	requestQuota,
} from "../extensions/plan-usage/gemini.js";

type Reply = (result: unknown) => void;

function bus(answer?: (reply: Reply) => void) {
	const channels: string[] = [];
	return {
		channels,
		emit(channel: string, data: unknown) {
			channels.push(channel);
			answer?.((data as { reply: Reply }).reply);
		},
	};
}

describe("requestQuota", () => {
	it("asks the provider on its quota channel and returns its snapshot", async () => {
		const quota: QuotaSummary = { groups: [] };
		const events = bus((reply) => queueMicrotask(() => reply({ ok: true, quota })));
		await expect(requestQuota(events)).resolves.toBe(quota);
		expect(events.channels).toEqual([QUOTA_REQUEST_CHANNEL]);
	});

	it("surfaces the provider's error, such as a missing sign-in", async () => {
		const events = bus((reply) =>
			reply({ ok: false, error: "Sign in with /login antigravity-acp" }),
		);
		await expect(requestQuota(events)).rejects.toThrow("Sign in with /login antigravity-acp");
	});

	it("fails clearly when no provider answers", async () => {
		await expect(requestQuota(bus(), 10)).rejects.toThrow("did not answer");
	});
});

describe("formatQuota", () => {
	const now = Date.parse("2026-11-15T03:20:00Z") / 1000;

	it("renders each group's windows in AEST and marks unstarted and exhausted windows", () => {
		const summary: QuotaSummary = {
			groups: [
				{
					displayName: "Gemini Models",
					buckets: [
						{ window: "weekly", resetTime: "2026-11-21T00:14:00Z", remainingFraction: 0.9 },
						{ window: "5h", resetTime: "2026-11-15T06:18:00Z", remainingFraction: 0.15 },
					],
				},
				{
					displayName: "Claude and GPT models",
					buckets: [
						{ window: "weekly", remainingFraction: 1 },
						{ window: "5h", resetTime: "2026-11-15T08:20:00Z", remainingFraction: 1 },
					],
				},
				{
					displayName: "Gemini 4 Argon",
					buckets: [
						{
							window: "Argon Weekly Limit",
							resetTime: "2026-11-21T12:00:00Z",
							remainingFraction: 0,
						},
					],
				},
			],
		};

		expect(formatQuota(summary, now)).toEqual([
			"**📊 /usage-gemini** — Antigravity (Gemini)",
			"_Gemini Models_",
			"Weekly window: 90% left · resets 21/11 10:14 AEST (in 5d 20h)",
			"5-hour window: 15% left ⚠️ · resets 15/11 16:18 AEST (in 2h 58m)",
			"_Claude and GPT models_",
			"Weekly window: 100% left · window starts on use",
			"5-hour window: 100% left · window starts on use",
			"_Gemini 4 Argon_",
			"Argon Weekly Limit: 0% left 🚫 · resets 21/11 22:00 AEST (in 6d 8h)",
		]);
	});

	it("says so when the account reports no allowance", () => {
		expect(formatQuota({ groups: [] }, now)).toEqual([
			"**📊 /usage-gemini** — Antigravity (Gemini)",
			"No allowance reported for this account.",
		]);
	});
});
