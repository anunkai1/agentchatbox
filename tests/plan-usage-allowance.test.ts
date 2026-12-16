import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Allowance,
	geminiAllowance,
	gptAllowance,
	loadAllowances,
	sanitiseDetail,
} from "../extensions/plan-usage/allowance.js";
import { parseClaudeAllowance, resetEpoch } from "../extensions/plan-usage/claude.js";

// 17/12/2026 02:00 AEST (Brisbane is UTC+10 all year).
const NOW = Date.UTC(2026, 11, 16, 16, 0, 0) / 1000;

describe("allowance readings", () => {
	it("reads the ChatGPT plan's two windows from the owner's real shape", () => {
		const reading = gptAllowance(
			{
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: { used_percent: 97, limit_window_seconds: 18000, reset_at: NOW + 9000 },
					secondary_window: {
						used_percent: 65,
						limit_window_seconds: 604800,
						reset_at: NOW + 99999,
					},
				},
			},
			NOW,
		);
		expect(reading).toMatchObject({ provider: "gpt", status: "ok" });
		expect(reading.windows).toEqual([
			{ name: "5h", leftPercent: 3, resetsAt: NOW + 9000 },
			{ name: "weekly", leftPercent: 35, resetsAt: NOW + 99999 },
		]);
		expect(
			gptAllowance(
				{ rate_limit: { limit_reached: true, primary_window: { used_percent: 100 } } },
				NOW,
			).status,
		).toBe("blocked");
		expect(gptAllowance({}, NOW).status).toBe("unavailable");
	});

	it("uses only Antigravity's Gemini group and treats unstarted windows as having no reset", () => {
		const reading = geminiAllowance(
			{
				groups: [
					{
						displayName: "Claude and GPT",
						buckets: [{ window: "5h", remainingFraction: 1 }],
					},
					{
						displayName: "Gemini 4",
						buckets: [
							{
								window: "5h",
								remainingFraction: 0.65,
								resetTime: new Date((NOW + 600) * 1000).toISOString(),
							},
							{ window: "weekly", remainingFraction: 1 },
							{ window: "monthly", remainingFraction: 0.1 },
						],
					},
				],
			},
			NOW,
		);
		expect(reading.windows).toEqual([
			{ name: "5h", leftPercent: 65, resetsAt: NOW + 600 },
			{ name: "weekly", leftPercent: 100 },
		]);
		expect(geminiAllowance({ groups: [] }, NOW).status).toBe("unavailable");
	});

	it("turns Claude Code's panel into numbers with absolute Brisbane resets", () => {
		const panel = `
Current session
55% used
Resets 3:00am (Australia/Brisbane) · 1h of 5h
Current week (all models)
32% used
Resets Dec 21, 12am (Australia/Brisbane) · day 2 of 7
`;
		const reading = parseClaudeAllowance(panel, NOW) as Allowance;
		expect(reading.windows).toEqual([
			{ name: "5h", leftPercent: 45, resetsAt: Date.UTC(2026, 11, 16, 17, 0) / 1000 },
			{ name: "weekly", leftPercent: 68, resetsAt: Date.UTC(2026, 11, 20, 14, 0) / 1000 },
		]);
		// A cached snapshot is not a live reading, so it can never justify a decision.
		const cached = `${panel}\nShowing last-known usage as of 9:27am (couldn't refresh)`;
		expect(parseClaudeAllowance(cached, NOW)?.status).toBe("unavailable");
		expect(parseClaudeAllowance("nothing here", NOW)).toBeUndefined();
	});

	it("rolls a past clock time to tomorrow and a past date to next year", () => {
		expect(resetEpoch("Resets 1:00am (Australia/Brisbane)", NOW)).toBe(
			Date.UTC(2026, 11, 17, 15, 0) / 1000,
		);
		expect(resetEpoch("Resets Jan 2, 9am (Australia/Brisbane)", NOW)).toBe(
			Date.UTC(2027, 0, 1, 23, 0) / 1000,
		);
		expect(resetEpoch("garbage", NOW)).toBeUndefined();
	});

	it("redacts anything that looks like a secret from error text", () => {
		expect(sanitiseDetail(`failed ${"x".repeat(50)}\n\nretry`)).toBe("failed [redacted] retry");
	});
});

describe("loading a snapshot", () => {
	let dir: string;
	let cache: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "acb-allowance-"));
		cache = join(dir, "snapshot.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const ok = (provider: Allowance["provider"], now: number, left = 80): Allowance => ({
		provider,
		status: "ok",
		windows: [
			{ name: "5h", leftPercent: left },
			{ name: "weekly", leftPercent: left },
		],
		fetchedAt: now,
	});

	it("reads each provider once and reuses a fresh reading for parallel dispatches", async () => {
		const claude = vi.fn(async () => ok("claude", NOW));
		const options = { now: NOW, cache, only: ["claude"] as const, loaders: { claude } };
		await loadAllowances(options);
		await loadAllowances({ ...options, now: NOW + 100 });
		expect(claude).toHaveBeenCalledTimes(1);
		await loadAllowances({ ...options, now: NOW + 400 });
		expect(claude).toHaveBeenCalledTimes(2);
	});

	it("reports a failed read as unavailable, never as the last good value", async () => {
		const claude = vi
			.fn()
			.mockResolvedValueOnce(ok("claude", NOW, 90))
			.mockRejectedValueOnce(new Error("panel unreadable"));
		const options = { now: NOW, cache, only: ["claude"] as const, loaders: { claude } };
		await loadAllowances(options);
		const [later] = await loadAllowances({ ...options, now: NOW + 1000 });
		expect(later).toMatchObject({ status: "unavailable", detail: "panel unreadable" });
		expect(later.windows).toEqual([]);
	});

	it("keeps one provider's failure from hiding the others", async () => {
		const readings = await loadAllowances({
			now: NOW,
			cache,
			only: ["gpt", "claude"],
			loaders: {
				gpt: async () => {
					throw new Error("gpt credential refused: HTTP 401");
				},
				claude: async () => ok("claude", NOW),
			},
		});
		expect(readings.map((r) => [r.provider, r.status])).toEqual([
			["gpt", "unavailable"],
			["claude", "ok"],
		]);
	});

	it("cannot read Antigravity outside Pi, except from a recent cached reading", async () => {
		await loadAllowances({
			now: NOW,
			cache,
			only: ["gemini"],
			loaders: { gemini: async () => ok("gemini", NOW) },
		});
		const outside = (now: number) =>
			loadAllowances({ now, cache, only: ["gemini"], loaders: {} }).then((r) => r[0]);
		expect((await outside(NOW + 600)).status).toBe("ok");
		const old = await outside(NOW + 16 * 60);
		expect(old.status).toBe("unavailable");
	});

	it("offline mode never looks anything up", async () => {
		const gpt = vi.fn();
		const [reading] = await loadAllowances({
			now: NOW,
			cache,
			only: ["gpt"],
			live: false,
			loaders: { gpt },
		});
		expect(gpt).not.toHaveBeenCalled();
		expect(reading.status).toBe("unavailable");
	});

	it("stores only sanitised numbers", async () => {
		await loadAllowances({
			now: NOW,
			cache,
			only: ["claude"],
			loaders: { claude: async () => ok("claude", NOW) },
		});
		const raw = readFileSync(cache, "utf8");
		expect(Object.keys(JSON.parse(raw))).toEqual(["claude"]);
		expect(raw).not.toMatch(/token|key|secret|Bearer/i);
	});
});
