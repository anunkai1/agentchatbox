/**
 * ChatGPT plan allowance, read through the Codex CLI.
 *
 * `codex app-server` answers `account/rateLimits/read` without a model prompt.
 * Codex owns the login and renews it when it has expired, so this never touches
 * a token. (Reading the token file directly broke whenever Codex had been idle
 * for ten days, and pi's own OpenAI login is refused by the usage endpoint.)
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { resetAt } from "./format.js";

const TIMEOUT_MS = 20_000;
const READ_ID = 2;

export interface RateLimitWindow {
	usedPercent: number;
	windowDurationMins?: number | null;
	/** Epoch seconds. */
	resetsAt?: number | null;
}

/** The parts of Codex's `GetAccountRateLimitsResponse` used here. */
export interface UsageReport {
	/** false = the plan refuses requests; null = not reported. */
	ordinaryUsageAllowed?: boolean | null;
	rateLimits: {
		primary?: RateLimitWindow | null;
		secondary?: RateLimitWindow | null;
		credits?: { hasCredits: boolean; unlimited: boolean; balance?: string | null } | null;
		planType?: string | null;
		rateLimitReachedType?: string | null;
	};
	rateLimitResetCredits?: { availableCount: number } | null;
}

export function limitReached(report: UsageReport): boolean {
	return report.ordinaryUsageAllowed === false || Boolean(report.rateLimits.rateLimitReachedType);
}

/** One live reading. `command` is a test seam. */
export function fetchUsage(
	command: readonly [string, ...string[]] = ["codex", "app-server"],
	timeoutMs = TIMEOUT_MS,
): Promise<UsageReport> {
	const [file, ...args] = command;
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, { cwd: homedir(), stdio: ["pipe", "pipe", "ignore"] });
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error("Codex did not report usage in time"));
		}, timeoutMs);
		child.on("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			reject(error.code === "ENOENT" ? new Error("Codex CLI is not installed") : error);
		});
		child.on("close", () => {
			clearTimeout(timer);
			reject(new Error("Codex exited without reporting usage"));
		});
		// A child that dies early surfaces through "close", not as a write error.
		child.stdin.on("error", () => {});
		createInterface({ input: child.stdout }).on("line", (line) => {
			let message: { id?: number; result?: UsageReport; error?: { message?: string } };
			try {
				message = JSON.parse(line);
			} catch {
				return;
			}
			if (message.id !== READ_ID) return;
			if (message.result?.rateLimits) resolve(message.result);
			else {
				const reason = message.error?.message ?? "no usage in reply";
				const hint = /auth|log ?in|token/i.test(reason) ? " — run `codex login`" : "";
				reject(new Error(`Codex could not read usage: ${reason}${hint}`));
			}
			// Codex exits by itself once its input closes; the timer covers a hang.
			child.stdin.end();
		});
		const requests = [
			{
				id: 1,
				method: "initialize",
				params: { clientInfo: { name: "acb-plan-usage", version: "1" } },
			},
			{ method: "initialized" },
			{ id: READ_ID, method: "account/rateLimits/read" },
		];
		child.stdin.write(requests.map((request) => `${JSON.stringify(request)}\n`).join(""));
	});
}

function windowLine(name: string, window: RateLimitWindow, now: number): string {
	const used = Math.round(window.usedPercent);
	const flag = used >= 95 ? " 🚫" : used >= 80 ? " ⚠️" : "";
	return `${name}: ${used}% used${flag} · resets ${resetAt(window.resetsAt ?? undefined, now)}`;
}

export function formatUsage(report: UsageReport, now = Date.now() / 1000): string[] {
	const { planType, primary, secondary, credits } = report.rateLimits;
	const plan = planType ? planType.replace(/^./, (c) => c.toUpperCase()) : "unknown plan";
	const lines = [`**📊 /usage-gpt** — ChatGPT ${plan}`];
	if (primary) lines.push(windowLine("5-hour window", primary, now));
	if (secondary) lines.push(windowLine("Weekly window", secondary, now));
	if (limitReached(report))
		lines.push("**Limit reached** — requests are refused until the window resets.");
	if (credits) {
		const balance = credits.unlimited ? "unlimited" : (credits.balance ?? "0");
		lines.push(`Credits: ${balance}${credits.hasCredits ? "" : " (no top-up)"}`);
	}
	const reset = report.rateLimitResetCredits;
	if (reset) lines.push(`Reset credits available: ${reset.availableCount}`);
	return lines;
}
