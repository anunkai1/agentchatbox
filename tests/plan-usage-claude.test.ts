import { describe, expect, it } from "vitest";
import { isHomeTrustPrompt, parseClaudeUsage } from "../extensions/plan-usage/claude.js";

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

	it("parses reset lines with elapsed-time progress suffixes", () => {
		const screen = `
Current session
25% used
Resets 1:40pm (Australia/Brisbane) · 1h 17m of 5h
Current week (all models)
23% used
Resets Dec 14, 2pm (Australia/Brisbane) · day 2 of 7
`;
		expect(parseClaudeUsage(screen)).toEqual([
			"**📊 /usage-claude** — Claude Code",
			"5-hour window: 25% used · resets 13:40 AEST",
			"Weekly window: 23% used · resets 14/12 14:00 AEST",
		]);
	});

	it("parses window headers with promotional multiplier suffixes", () => {
		const screen = `
Current session · 2x
0% used
Resets 1:40pm (Australia/Brisbane) · 10m of 5h
Current week (all models) · Up to 2x
4% used
Resets Dec 28, 2pm (Australia/Brisbane) · day 1 of 7
Current week (Sonnet only) · Up to 2x
12% used
Resets Dec 28, 2pm (Australia/Brisbane) · day 1 of 7
`;
		expect(parseClaudeUsage(screen)).toEqual([
			"**📊 /usage-claude** — Claude Code",
			"5-hour window: 0% used · resets 13:40 AEST",
			"Weekly window: 4% used · resets 28/12 14:00 AEST",
			"Weekly Sonnet: 12% used · resets 28/12 14:00 AEST",
		]);
	});

	it("waits while Claude Code is still refreshing cached usage", () => {
		const screen = `
Current session
0% used
Resets 1:40pm (Australia/Brisbane) · 48m of 5h
Current week (all models)
21% used
Resets Dec 14, 2pm (Australia/Brisbane) · day 2 of 7
Refreshing usage…
`;
		expect(parseClaudeUsage(screen)).toBeUndefined();
	});

	it("marks cached fallback output when live refresh fails", () => {
		const screen = `
Current session
0% used
Resets 1:40pm (Australia/Brisbane) · 48m of 5h
Current week (all models)
21% used
Resets Dec 14, 2pm (Australia/Brisbane) · day 2 of 7
Showing last-known usage as of 9:27am (couldn't refresh)
`;
		expect(parseClaudeUsage(screen)).toEqual([
			"**📊 /usage-claude** — Claude Code",
			"5-hour window: 0% used · resets 13:40 AEST",
			"Weekly window: 21% used · resets 14/12 14:00 AEST",
			"_Cached snapshot — Claude Code could not refresh live usage._",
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

	it("recognises both legacy and 2.1.354 home-folder trust prompts and rejects other paths", () => {
		expect(
			isHomeTrustPrompt(
				"Permission Required: Accessing workspace:\n/home/example\ny. Yes, I trust this folder",
				"/home/example",
			),
		).toBe(true);
		expect(
			isHomeTrustPrompt(
				"Permission Required: Trust this folder?\n> /home/example\nThis is your home folder\ny. Yes, I trust this folder",
				"/home/example",
			),
		).toBe(true);
		expect(
			isHomeTrustPrompt(
				"Permission Required: Trust this folder?\n> /tmp/other\ny. Yes, I trust this folder",
				"/home/example",
			),
		).toBe(false);
	});
});
