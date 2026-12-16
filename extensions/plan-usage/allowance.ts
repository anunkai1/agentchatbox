/**
 * Allowances as numbers, for routing decisions and the `plan_usage` tool.
 *
 * `/usage-*` render the same readings as chat text. This module keeps only what
 * a decision needs: percent left per window and when it resets. It never holds
 * credentials, raw terminal output or per-key labels, so a snapshot is safe to
 * show a model or write to disk.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../src/shared/file-state.js";
import { fetchBalance, formatBalance, readVeniceKeys } from "../venice-key-pool/keys.js";
import { loadClaudeAllowance } from "./claude.js";
import { type QuotaSummary, requestQuota } from "./gemini.js";
import { fetchFirstUsage, type UsageReport } from "./gpt.js";

export const ALLOWANCE_PROVIDERS = ["gpt", "gemini", "claude", "venice"] as const;
export type AllowanceProvider = (typeof ALLOWANCE_PROVIDERS)[number];

export interface AllowanceWindow {
	name: "5h" | "weekly";
	leftPercent: number;
	/** Epoch seconds; absent while a window has not started. */
	resetsAt?: number;
}

export interface Allowance {
	provider: AllowanceProvider;
	/** ok = readable; blocked = the provider refuses requests; unavailable = could not be read. */
	status: "ok" | "blocked" | "unavailable";
	windows: AllowanceWindow[];
	detail?: string;
	/** Epoch seconds of the reading. */
	fetchedAt: number;
}

const clampLeft = (usedPercent: number) =>
	Math.max(0, Math.min(100, 100 - Math.round(usedPercent)));

/** Short, credential-free reason text safe to show to a model. */
export function sanitiseDetail(text: string): string {
	return text
		.replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}

export function gptAllowance(report: UsageReport, now: number): Allowance {
	const limits = report.rate_limit;
	const windows: AllowanceWindow[] = [];
	for (const [index, window] of [limits?.primary_window, limits?.secondary_window].entries()) {
		if (!window || typeof window.used_percent !== "number") continue;
		const seconds = window.limit_window_seconds;
		const name =
			seconds === undefined
				? index === 0
					? "5h"
					: "weekly"
				: seconds <= 6 * 3600
					? "5h"
					: "weekly";
		windows.push({
			name,
			leftPercent: clampLeft(window.used_percent),
			...(window.reset_at ? { resetsAt: window.reset_at } : {}),
		});
	}
	const blocked = limits?.limit_reached === true || limits?.allowed === false;
	return {
		provider: "gpt",
		status: blocked ? "blocked" : windows.length > 0 ? "ok" : "unavailable",
		windows,
		...(blocked ? { detail: "ChatGPT plan limit reached" } : {}),
		fetchedAt: now,
	};
}

const WINDOW_SECONDS = { "5h": 5 * 3600, weekly: 7 * 86400 } as const;
const PLACEHOLDER_TOLERANCE_SECONDS = 120;

/** Only Antigravity's Gemini group is routable; its other groups are not usable here. */
export function geminiAllowance(summary: QuotaSummary, now: number): Allowance {
	const group = summary.groups.find((entry) => /gemini/i.test(entry.displayName));
	const windows: AllowanceWindow[] = [];
	for (const bucket of group?.buckets ?? []) {
		if (bucket.window !== "5h" && bucket.window !== "weekly") continue;
		const left = Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100)));
		const parsed = bucket.resetTime ? Date.parse(bucket.resetTime) / 1000 : Number.NaN;
		const resetsAt = Number.isNaN(parsed) ? undefined : parsed;
		const notStarted =
			left >= 100 &&
			(resetsAt === undefined ||
				Math.abs(resetsAt - now - WINDOW_SECONDS[bucket.window]) <= PLACEHOLDER_TOLERANCE_SECONDS);
		windows.push({
			name: bucket.window,
			leftPercent: left,
			...(resetsAt === undefined || notStarted ? {} : { resetsAt }),
		});
	}
	return {
		provider: "gemini",
		status: windows.length > 0 ? "ok" : "unavailable",
		windows,
		...(group ? {} : { detail: "no Gemini allowance group reported" }),
		fetchedAt: now,
	};
}

async function loadVeniceAllowance(now: number): Promise<Allowance> {
	const keys = readVeniceKeys();
	if (keys.length === 0) {
		return {
			provider: "venice",
			status: "unavailable",
			windows: [],
			detail: "no keys",
			fetchedAt: now,
		};
	}
	const results = await Promise.all(
		keys.map(async (key): Promise<"usable" | "blocked" | "error"> => {
			try {
				return formatBalance(key.label, await fetchBalance(key.key)).ok ? "usable" : "blocked";
			} catch {
				return "error";
			}
		}),
	);
	const usable = results.filter((r) => r === "usable").length;
	const status = usable > 0 ? "ok" : results.includes("blocked") ? "blocked" : "unavailable";
	return {
		provider: "venice",
		status,
		windows: [],
		detail: `${usable} of ${keys.length} keys usable (pay-per-use credits, not a plan window)`,
		fetchedAt: now,
	};
}

// ---- snapshot cache --------------------------------------------------------

export function cacheFile(): string {
	return (
		process.env.ACB_PLAN_USAGE_CACHE?.trim() ||
		join(homedir(), ".config", "acb", "plan-usage", "snapshot.json")
	);
}

function readCache(file = cacheFile()): Partial<Record<AllowanceProvider, Allowance>> {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<
			Record<AllowanceProvider, Allowance>
		>;
		return raw && typeof raw === "object" ? raw : {};
	} catch {
		return {};
	}
}

function writeCache(entries: Allowance[], file = cacheFile()): void {
	try {
		const merged = { ...readCache(file) };
		for (const entry of entries) {
			if (entry.status !== "unavailable") merged[entry.provider] = entry;
		}
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileAtomic(file, JSON.stringify(merged));
	} catch {
		// A cache that cannot be written only costs a live read next time.
	}
}

// ---- snapshot --------------------------------------------------------------

/** A reading this old is never used for a decision. */
export const MAX_DECISION_AGE_SECONDS = 15 * 60;
/** Within this age a cached reading saves a live read (parallel dispatches share one). */
export const REUSE_AGE_SECONDS = 3 * 60;

export interface SnapshotOptions {
	/** Pi's event bus: the only way to ask the Antigravity provider. Absent in the CLI. */
	events?: Parameters<typeof requestQuota>[0];
	now?: number;
	/** Providers to read; default all. */
	only?: readonly AllowanceProvider[];
	/** false = use cached readings only, never a live lookup (tests, offline). */
	live?: boolean;
	/** Test seams. */
	loaders?: Partial<Record<AllowanceProvider, () => Promise<Allowance>>>;
	cache?: string;
}

function unavailable(provider: AllowanceProvider, detail: string, now: number): Allowance {
	return {
		provider,
		status: "unavailable",
		windows: [],
		detail: sanitiseDetail(detail),
		fetchedAt: now,
	};
}

function liveLoaders(options: SnapshotOptions, now: number) {
	const loaders: Partial<Record<AllowanceProvider, () => Promise<Allowance>>> = {
		gpt: async () => gptAllowance(await fetchFirstUsage(), now),
		claude: loadClaudeAllowance,
		venice: () => loadVeniceAllowance(now),
	};
	const events = options.events;
	if (events) loaders.gemini = async () => geminiAllowance(await requestQuota(events), now);
	return { ...loaders, ...options.loaders };
}

/**
 * One reading per provider. A fresh cached reading is reused; otherwise it is read
 * live. A failed live read is `unavailable`, never the last good value. Without a
 * live loader (Gemini outside Pi) a cached reading is accepted only while recent.
 */
export async function loadAllowances(options: SnapshotOptions = {}): Promise<Allowance[]> {
	const now = options.now ?? Date.now() / 1000;
	const cached = readCache(options.cache);
	const loaders = options.live === false ? {} : liveLoaders(options, now);
	const providers = options.only ?? ALLOWANCE_PROVIDERS;
	const readings = await Promise.all(
		providers.map(async (provider): Promise<Allowance> => {
			const hit = cached[provider];
			const age = hit ? now - hit.fetchedAt : Number.POSITIVE_INFINITY;
			const load = loaders[provider];
			if (
				hit &&
				age >= 0 &&
				(age <= REUSE_AGE_SECONDS || (!load && age <= MAX_DECISION_AGE_SECONDS))
			) {
				return hit;
			}
			if (!load) {
				return unavailable(
					provider,
					options.live === false ? "no recent reading" : "cannot be read from this process",
					now,
				);
			}
			try {
				return await load();
			} catch (error) {
				return unavailable(provider, (error as Error).message, now);
			}
		}),
	);
	writeCache(readings, options.cache);
	return readings;
}
