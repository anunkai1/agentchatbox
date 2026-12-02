import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatClaudeUsage, readClaudeCredential } from "../extensions/plan-usage/claude.js";

describe("formatClaudeUsage", () => {
	it("shows windows that exist, skips null ones, and flags heavy use", () => {
		const now = Date.parse("2026-12-02T00:00:00Z") / 1000;
		const lines = formatClaudeUsage(
			{
				five_hour: { utilization: 85, resets_at: "2026-12-02T02:00:00+00:00" },
				seven_day: { utilization: 3, resets_at: "2026-12-07T04:00:00+00:00" },
				seven_day_opus: null,
			},
			"pro",
			now,
		);
		expect(lines[0]).toBe("**📊 /usage-claude** — Claude Pro");
		expect(lines[1]).toBe("5-hour window: 85% used ⚠️ · resets 02/12 12:00 AEST (in 2h 0m)");
		expect(lines[2]).toContain("Weekly window: 3% used · resets 07/12 14:00 AEST");
		expect(lines).toHaveLength(3);
	});
});

describe("readClaudeCredential", () => {
	it("returns the token, and refuses an expired or missing sign-in", () => {
		const dir = mkdtempSync(join(tmpdir(), "acb-claude-cred-"));
		try {
			const file = join(dir, "c.json");
			writeFileSync(
				file,
				JSON.stringify({
					claudeAiOauth: { accessToken: "t", expiresAt: 2000, subscriptionType: "pro" },
				}),
			);
			expect(readClaudeCredential(file, 1000)).toEqual({ token: "t", plan: "pro" });
			expect(() => readClaudeCredential(file, 3000)).toThrow(/expired/);
			expect(() => readClaudeCredential(join(dir, "none.json"))).toThrow(/no Claude Code sign-in/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
