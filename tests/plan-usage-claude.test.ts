import { describe, expect, it } from "vitest";
import { parseClaudeUsage } from "../extensions/plan-usage/claude.js";

describe("Claude Code quota panel", () => {
	it("reads quota windows and reset times without copying other terminal text", () => {
		const screen = `
Claude Code v2.1.331
/home/example/private-workspace
Settings  Status   Config   Usage   Stats
Session
Estimated cost: $0.0000
Current session
69% 69% used
Resets 11:29pm (Australia/Brisbane)
Current week (all models)
0% used
Resets Dec 7, 12am (Australia/Brisbane)
Current week (Sonnet only)
80% 80% used
Resets Dec 8, 12pm (Australia/Brisbane)
What's contributing to your usage?
68% Start fresh when you switch tasks · run /clear
Usage credits
Usage credits are off · /usage-credits to turn them on
`;
		expect(parseClaudeUsage(screen)).toEqual([
			"**📊 /usage-claude** — Claude Code",
			"5-hour window: 69% used · resets 23:29 AEST",
			"Weekly window: 0% used · resets 07/12 00:00 AEST",
			"Weekly Sonnet: 80% used ⚠️ · resets 08/12 12:00 AEST",
		]);
	});

	it("does not treat insights, absent or malformed quota data as a successful lookup", () => {
		expect(
			parseClaudeUsage("Session\nEstimated cost: $0.0000\nUsage: 0 input, 0 output"),
		).toBeUndefined();
		expect(
			parseClaudeUsage("Current session\n5% used\nCurrent week (all models)\n105% used"),
		).toBeUndefined();
	});
});
