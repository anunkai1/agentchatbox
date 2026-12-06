/**
 * Antigravity (Gemini) allowance reporting.
 *
 * The Antigravity provider (`pi-antigravity-acp-provider`) answers quota
 * requests on Pi's event bus, reading them from its own agent's `/usage`. ACB
 * asks it there instead of reading the provider's Google credential, so where
 * and how the provider stores its sign-in stays the provider's business.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { remainingFlag, resetAt } from "./format.js";

/** The provider's documented request channel (its README, "quota snapshot"). */
export const QUOTA_REQUEST_CHANNEL = "antigravity-acp:quota:request";
/** A cold read starts the provider's agent, which can take tens of seconds. */
const REPLY_TIMEOUT_MS = 90_000;

export interface QuotaBucket {
	/** "5h", "weekly", or the agent's own label for any other window. */
	window: string;
	remainingFraction: number;
	resetTime?: string;
}

export interface QuotaGroup {
	displayName: string;
	buckets: QuotaBucket[];
}

export interface QuotaSummary {
	groups: QuotaGroup[];
}

type QuotaReply = { ok: true; quota: QuotaSummary } | { ok: false; error: string };

export function requestQuota(
	events: Pick<ExtensionAPI["events"], "emit">,
	timeoutMs = REPLY_TIMEOUT_MS,
): Promise<QuotaSummary> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("The Antigravity provider did not answer (is it loaded?).")),
			timeoutMs,
		);
		events.emit(QUOTA_REQUEST_CHANNEL, {
			reply(result: QuotaReply) {
				clearTimeout(timer);
				if (result.ok) resolve(result.quota);
				else reject(new Error(result.error));
			},
		});
	});
}

const WINDOWS: Record<string, { label: string; seconds: number }> = {
	"5h": { label: "5-hour window", seconds: 5 * 3600 },
	weekly: { label: "Weekly window", seconds: 7 * 86400 },
};
const PLACEHOLDER_TOLERANCE_SECONDS = 120;

/** A full bucket with no reset, or one exactly a window away, has not started yet. */
function notStarted(bucket: QuotaBucket, left: number, resetSec: number | undefined, now: number) {
	if (left < 100) return false;
	if (resetSec === undefined) return true;
	const window = WINDOWS[bucket.window];
	return (
		window !== undefined &&
		Math.abs(resetSec - now - window.seconds) <= PLACEHOLDER_TOLERANCE_SECONDS
	);
}

export function formatQuota(summary: QuotaSummary, now = Date.now() / 1000): string[] {
	const lines = ["**📊 /usage-gemini** — Antigravity (Gemini)"];
	for (const group of summary.groups) {
		lines.push(`_${group.displayName}_`);
		for (const bucket of group.buckets) {
			const left = Math.round(bucket.remainingFraction * 100);
			const parsed = bucket.resetTime ? Date.parse(bucket.resetTime) / 1000 : Number.NaN;
			const resetSec = Number.isNaN(parsed) ? undefined : parsed;
			const reset = notStarted(bucket, left, resetSec, now)
				? "window starts on use"
				: `resets ${resetAt(resetSec, now)}`;
			const name = WINDOWS[bucket.window]?.label ?? bucket.window;
			lines.push(`${name}: ${left}% left${remainingFlag(left)} · ${reset}`);
		}
	}
	if (lines.length === 1) lines.push("No allowance reported for this account.");
	return lines;
}
