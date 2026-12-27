import { describe, expect, it } from "vitest";
import { fetchUsage, formatUsage } from "../extensions/plan-usage/gpt.js";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0) / 1000;

/** A stand-in for `codex app-server` that answers the usage request with `reply`. */
const fakeCodex = (reply: object) =>
	[
		process.execPath,
		"-e",
		`require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
			const { id } = JSON.parse(line);
			if (id === 1) console.log('{"id":1,"result":{}}\\n{"method":"configWarning"}');
			if (id === 2) console.log(JSON.stringify({ id, ...${JSON.stringify(reply)} }));
		});`,
	] as const;

describe("ChatGPT usage through Codex", () => {
	it("reads the reply among Codex's other messages", async () => {
		const result = { rateLimits: { primary: { usedPercent: 32 } } };
		expect(await fetchUsage(fakeCodex({ result }))).toEqual(result);
	});

	it("says how to sign in again when Codex has no usable login", async () => {
		const error = { message: "codex account authentication required to read rate limits" };
		await expect(fetchUsage(fakeCodex({ error }))).rejects.toThrow(/run `codex login`/);
	});

	it("fails clearly when Codex is missing, exits early or hangs", async () => {
		await expect(fetchUsage(["/nonexistent/codex"])).rejects.toThrow("not installed");
		await expect(fetchUsage([process.execPath, "-e", ""])).rejects.toThrow("exited without");
		await expect(
			fetchUsage([process.execPath, "-e", "setInterval(() => {}, 1000)"], 200),
		).rejects.toThrow("in time");
	});

	it("formats windows, credits and a reached limit", () => {
		const lines = formatUsage(
			{
				ordinaryUsageAllowed: false,
				rateLimits: {
					primary: { usedPercent: 100, resetsAt: NOW + 3600 },
					secondary: { usedPercent: 13, resetsAt: NOW + 86400 },
					credits: { hasCredits: false, unlimited: false, balance: "0" },
					planType: "plus",
				},
				rateLimitResetCredits: { availableCount: 0 },
			},
			NOW,
		);
		expect(lines).toEqual([
			"**📊 /usage-gpt** — ChatGPT Plus",
			"5-hour window: 100% used 🚫 · resets 27/12 19:00 AEST (in 1h 0m)",
			"Weekly window: 13% used · resets 28/12 18:00 AEST (in 1d 0h)",
			"**Limit reached** — requests are refused until the window resets.",
			"Credits: 0 (no top-up)",
			"Reset credits available: 0",
		]);
	});
});
