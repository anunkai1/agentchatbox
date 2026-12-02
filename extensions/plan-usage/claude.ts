/**
 * Claude subscription allowance reporting.
 *
 * `GET /api/oauth/usage` is what Claude Code's own `/usage` panel reads: the
 * rolling five-hour session and weekly windows (plus per-model weekly caps and
 * extra-usage spend when the plan has them). The token is the Claude Code
 * sign-in (`~/.claude/.credentials.json`, refreshed by any Claude Code run); it
 * is only ever sent as an Authorization header — never printed, never argv.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resetAt } from "./format.js";

export const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_AUTH_FILE = join(homedir(), ".claude", ".credentials.json");

export interface ClaudeWindow {
	utilization?: number | null;
	resets_at?: string | null;
}

export interface ClaudeUsageReport {
	five_hour?: ClaudeWindow | null;
	seven_day?: ClaudeWindow | null;
	seven_day_opus?: ClaudeWindow | null;
	seven_day_sonnet?: ClaudeWindow | null;
	extra_usage?: {
		is_enabled?: boolean;
		monthly_limit?: number | null;
		used_credits?: number | null;
		currency?: string | null;
		spend_limit_reached?: boolean;
	} | null;
}

export interface ClaudeCredential {
	token: string;
	plan?: string;
}

/** The stored sign-in, or an error saying how to get a fresh one. */
export function readClaudeCredential(file = CLAUDE_AUTH_FILE, now = Date.now()): ClaudeCredential {
	let oauth: { accessToken?: string; expiresAt?: number; subscriptionType?: string } | undefined;
	try {
		oauth = JSON.parse(readFileSync(file, "utf8"))?.claudeAiOauth;
	} catch {
		// fall through to the error below
	}
	if (!oauth?.accessToken) {
		throw new Error("no Claude Code sign-in found — run `claude` once to log in");
	}
	if (oauth.expiresAt && oauth.expiresAt <= now) {
		throw new Error("Claude Code token expired — send any message via Claude Code to refresh it");
	}
	return { token: oauth.accessToken, plan: oauth.subscriptionType };
}

export async function fetchClaudeUsage(
	credential: ClaudeCredential = readClaudeCredential(),
	signal: AbortSignal = AbortSignal.timeout(15000),
): Promise<{ report: ClaudeUsageReport; plan?: string }> {
	const response = await fetch(USAGE_URL, {
		headers: {
			Authorization: `Bearer ${credential.token}`,
			"anthropic-beta": "oauth-2025-04-20",
			"User-Agent": "claude-code",
			Accept: "application/json",
		},
		signal,
	});
	if (!response.ok) throw new Error(`Claude usage request refused: HTTP ${response.status}`);
	return { report: (await response.json()) as ClaudeUsageReport, plan: credential.plan };
}

function windowLine(name: string, window: ClaudeWindow, now: number): string {
	const used = Math.round(window.utilization ?? 0);
	const flag = used >= 95 ? " 🚫" : used >= 80 ? " ⚠️" : "";
	const reset = window.resets_at ? Date.parse(window.resets_at) / 1000 : undefined;
	return `${name}: ${used}% used${flag} · resets ${resetAt(reset, now)}`;
}

export function formatClaudeUsage(
	report: ClaudeUsageReport,
	plan?: string,
	now = Date.now() / 1000,
): string[] {
	const label = plan ? plan.replace(/^./, (c) => c.toUpperCase()) : "unknown plan";
	const lines = [`**📊 /claude-usage** — Claude ${label}`];
	const windows: [string, ClaudeWindow | null | undefined][] = [
		["5-hour window", report.five_hour],
		["Weekly window", report.seven_day],
		["Weekly Opus", report.seven_day_opus],
		["Weekly Sonnet", report.seven_day_sonnet],
	];
	for (const [name, window] of windows) if (window) lines.push(windowLine(name, window, now));
	const extra = report.extra_usage;
	if (extra?.is_enabled) {
		const unit = extra.currency ?? "";
		const limit = extra.monthly_limit != null ? ` of ${extra.monthly_limit}` : "";
		const hit = extra.spend_limit_reached ? ", limit reached" : "";
		lines.push(`Extra usage this month: ${extra.used_credits ?? 0}${limit} ${unit}${hit}`.trim());
	}
	return lines;
}
