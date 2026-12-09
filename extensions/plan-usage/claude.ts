import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { remainingFlag } from "./format.js";

const exec = promisify(execFile);
const ZONE = "Australia/Brisbane";
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

function resetText(line: string | undefined): string {
	const reset = line?.match(
		/^Resets (?:(\w{3}) (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?(am|pm) \(Australia\/Brisbane\)(?:\s+·.*)?$/,
	);
	if (!reset) return "";
	const [, month, day, hour, minute, meridiem] = reset;
	const monthNumber = month ? MONTHS.indexOf(month) + 1 : 0;
	if (month && !monthNumber) return "";
	const date = day ? `${day.padStart(2, "0")}/${String(monthNumber).padStart(2, "0")} ` : "";
	const hours = (Number(hour) % 12) + (meridiem === "pm" ? 12 : 0);
	return ` · resets ${date}${String(hours).padStart(2, "0")}:${minute ?? "00"} AEST`;
}

/** Only publish recognised quota fields, never the raw terminal or local usage insights. */
export function parseClaudeUsage(screen: string): string[] | undefined {
	const rows = screen
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	// Claude Code paints its persisted cache first while fetching live quota in the background.
	if (rows.some((row) => /^Refreshing usage(?:\.\.\.|…)$/.test(row))) return undefined;
	const lines = ["**📊 /usage-claude** — Claude Code"];
	let hasSession = false;
	let hasWeek = false;
	for (const [i, row] of rows.entries()) {
		const model = row.match(/^Current week \(([A-Za-z][A-Za-z0-9 .-]{0,30}) only\)$/)?.[1];
		const session = row === "Current session";
		const week = row === "Current week (all models)" || row === "Current week";
		if (!session && !week && !model) continue;
		// Screen-reader mode can show the percentage twice: "69% 69% used".
		const percent = rows[i + 1]?.match(/^(?:\d+%\s+)?(\d{1,3})% used$/)?.[1];
		if (percent === undefined || Number(percent) > 100) continue;
		hasSession ||= session;
		hasWeek ||= week;
		const label = session ? "5-hour window" : week ? "Weekly window" : `Weekly ${model}`;
		lines.push(
			`${label}: ${percent}% used${remainingFlag(100 - Number(percent))}${resetText(rows[i + 2])}`,
		);
	}
	if (!hasSession || !hasWeek) return undefined;
	if (
		rows.some((row) => /^(?:Showing last-known usage\b|Couldn't refresh usage data$)/.test(row))
	) {
		lines.push("_Cached snapshot — Claude Code could not refresh live usage._");
	}
	return lines;
}

/** Open only the official CLI's /usage panel in a disposable, private terminal. */
export async function loadClaudeUsage(): Promise<string[]> {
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
			if (
				!confirmedHome &&
				screen.includes(`Permission Required: Accessing workspace:\n${home}\n`) &&
				screen.includes("y. Yes, I trust this folder")
			) {
				// Only our own home folder, only for this CLI session, with tools off.
				await tmux("send-keys", "y", "Enter");
				confirmedHome = true;
			} else if (!sentUsage && /^\$\s*$/m.test(screen)) {
				await tmux("send-keys", "/usage", "Enter");
				sentUsage = true;
			} else if (sentUsage) {
				const result = parseClaudeUsage(screen);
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
