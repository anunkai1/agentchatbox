import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Allowance, AllowanceWindow } from "./allowance.js";
import { remainingFlag } from "./format.js";

const exec = promisify(execFile);
const ZONE = "Australia/Brisbane";
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

const RESET_LINE =
	/^Resets (?:(\w{3}) (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?(am|pm) \(Australia\/Brisbane\)(?:\s+·.*)?$/;
const BRISBANE_OFFSET_SECONDS = 10 * 3600;

function resetParts(line: string | undefined) {
	const reset = line?.match(RESET_LINE);
	if (!reset) return undefined;
	const [, month, day, hour, minute, meridiem] = reset;
	const monthNumber = month ? MONTHS.indexOf(month) + 1 : 0;
	if (month && !monthNumber) return undefined;
	return {
		month: monthNumber || undefined,
		day: day ? Number(day) : undefined,
		hours: (Number(hour) % 12) + (meridiem === "pm" ? 12 : 0),
		minutes: Number(minute ?? 0),
	};
}

function resetText(line: string | undefined): string {
	const parts = resetParts(line);
	if (!parts) return "";
	const date = parts.day
		? `${String(parts.day).padStart(2, "0")}/${String(parts.month).padStart(2, "0")} `
		: "";
	return ` · resets ${date}${String(parts.hours).padStart(2, "0")}:${String(parts.minutes).padStart(2, "0")} AEST`;
}

/** Epoch seconds of the next occurrence of a panel reset line (Brisbane has no DST). */
export function resetEpoch(line: string | undefined, now: number): number | undefined {
	const parts = resetParts(line);
	if (!parts) return undefined;
	const local = new Date((now + BRISBANE_OFFSET_SECONDS) * 1000);
	const at = (year: number, month: number, day: number) =>
		Date.UTC(year, month, day, parts.hours, parts.minutes) / 1000 - BRISBANE_OFFSET_SECONDS;
	let epoch: number;
	if (parts.day && parts.month) {
		epoch = at(local.getUTCFullYear(), parts.month - 1, parts.day);
		if (epoch < now - 86_400) {
			epoch = at(local.getUTCFullYear() + 1, parts.month - 1, parts.day);
		}
	} else {
		epoch = at(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
		if (epoch <= now) epoch += 86_400;
	}
	return epoch;
}

export interface ClaudeWindowRow {
	label: string;
	session: boolean;
	week: boolean;
	percentUsed: number;
	resetLine?: string;
}

/** Recognised quota rows only, never the raw terminal or local usage insights. */
export function parseClaudeScreen(
	screen: string,
): { rows: ClaudeWindowRow[]; cached: boolean } | undefined {
	const rows = screen
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	// Claude Code paints its persisted cache first while fetching live quota in the background.
	if (rows.some((row) => /^Refreshing usage(?:\.\.\.|…)$/.test(row))) return undefined;
	const found: ClaudeWindowRow[] = [];
	for (const [i, row] of rows.entries()) {
		const model = row.match(
			/^Current week \(([A-Za-z][A-Za-z0-9 .-]{0,30}) only\)(?:\s+·.*)?$/,
		)?.[1];
		const session = /^Current session(?:\s+·.*)?$/.test(row);
		const week = /^Current week(?: \(all models\))?(?:\s+·.*)?$/.test(row);
		if (!session && !week && !model) continue;
		// Screen-reader mode can show the percentage twice: "69% 69% used".
		const percent = rows[i + 1]?.match(/^(?:\d+%\s+)?(\d{1,3})% used$/)?.[1];
		if (percent === undefined || Number(percent) > 100) continue;
		found.push({
			label: session ? "5-hour window" : week ? "Weekly window" : `Weekly ${model}`,
			session,
			week,
			percentUsed: Number(percent),
			resetLine: rows[i + 2],
		});
	}
	if (!found.some((row) => row.session) || !found.some((row) => row.week)) return undefined;
	const cached = rows.some((row) =>
		/^(?:Showing last-known usage\b|Couldn't refresh usage data$)/.test(row),
	);
	return { rows: found, cached };
}

export function parseClaudeUsage(screen: string): string[] | undefined {
	const parsed = parseClaudeScreen(screen);
	if (!parsed) return undefined;
	const lines = ["**📊 /usage-claude** — Claude Code"];
	for (const row of parsed.rows) {
		lines.push(
			`${row.label}: ${row.percentUsed}% used${remainingFlag(100 - row.percentUsed)}${resetText(row.resetLine)}`,
		);
	}
	if (parsed.cached) {
		lines.push("_Cached snapshot — Claude Code could not refresh live usage._");
	}
	return lines;
}

/** The two windows routing needs. A cached snapshot is not a live reading, so it is refused. */
export function parseClaudeAllowance(
	screen: string,
	now = Date.now() / 1000,
): Allowance | undefined {
	const parsed = parseClaudeScreen(screen);
	if (!parsed) return undefined;
	if (parsed.cached) {
		return {
			provider: "claude",
			status: "unavailable",
			windows: [],
			detail: "Claude Code could not refresh live usage",
			fetchedAt: now,
		};
	}
	const windows: AllowanceWindow[] = [];
	for (const [name, row] of [
		["5h", parsed.rows.find((r) => r.session)],
		["weekly", parsed.rows.find((r) => r.week)],
	] as const) {
		if (!row) continue;
		const resetsAt = resetEpoch(row.resetLine, now);
		windows.push({
			name,
			leftPercent: 100 - row.percentUsed,
			...(resetsAt === undefined ? {} : { resetsAt }),
		});
	}
	return { provider: "claude", status: "ok", windows, fetchedAt: now };
}

/** True only when the trust prompt is asking about our own home directory. */
export function isHomeTrustPrompt(screen: string, home: string): boolean {
	if (!screen.includes("y. Yes, I trust this folder")) return false;
	return (
		screen.includes(`Permission Required: Accessing workspace:\n${home}\n`) ||
		screen.includes(`Permission Required: Trust this folder?\n> ${home}\n`)
	);
}

/** Open only the official CLI's /usage panel in a disposable, private terminal. */
export const loadClaudeUsage = (): Promise<string[]> => readClaudePanel(parseClaudeUsage);

/** Same read, as numbers for routing decisions. */
export const loadClaudeAllowance = (): Promise<Allowance> => readClaudePanel(parseClaudeAllowance);

async function readClaudePanel<T>(parse: (screen: string) => T | undefined): Promise<T> {
	const home = homedir();
	const dir = await mkdtemp(join(tmpdir(), "acb-claude-usage-"));
	const socket = join(dir, "tmux");
	// Use the CLI's own subscription sign-in, not API keys or provider overrides
	// inherited from ACB. Safe mode disables workspace hooks and custom commands.
	const env = {
		HOME: home,
		PATH: process.env.PATH,
		LANG: "C.UTF-8",
		TZ: ZONE,
		DISABLE_AUTOUPDATER: "1",
	};
	const tmux = async (...args: string[]) =>
		(
			await exec("tmux", ["-S", socket, ...args], {
				env,
				timeout: 2_000,
				maxBuffer: 64 * 1024,
			})
		).stdout;
	try {
		await tmux(
			"-f",
			"/dev/null",
			"new-session",
			"-d",
			"-x",
			"120",
			"-y",
			"60",
			"-c",
			home,
			"--",
			"timeout",
			"-k",
			"2s",
			"22s",
			"claude",
			"--safe-mode",
			"--ax-screen-reader",
			"--tools",
			"",
			"--no-chrome",
			"--permission-mode",
			"plan",
		);
		let confirmedHome = false;
		let sentUsage = false;
		const deadline = performance.now() + 18_000;
		while (performance.now() < deadline) {
			const screen = await tmux("capture-pane", "-p");
			if (!confirmedHome && isHomeTrustPrompt(screen, home)) {
				// Only our own home folder, only for this CLI session, with tools off.
				await tmux("send-keys", "y", "Enter");
				confirmedHome = true;
			} else if (!sentUsage && /^\$\s*$/m.test(screen)) {
				await tmux("send-keys", "/usage", "Enter");
				sentUsage = true;
			} else if (sentUsage) {
				const result = parse(screen);
				if (result) return result;
				if (
					/failed to load usage|couldn't load usage data|limiting requests to the usage page|usage page is rate limited/i.test(
						screen,
					)
				) {
					break;
				}
			}
			await delay(250);
		}
	} catch {
		// Never echo execFile errors: they can contain the entire screen.
	} finally {
		await tmux("kill-server").catch(() => {});
		await rm(dir, { recursive: true, force: true });
	}
	throw new Error(
		"Could not read Claude Code’s quota panel. Check `/usage` in the Claude Code terminal.",
	);
}
