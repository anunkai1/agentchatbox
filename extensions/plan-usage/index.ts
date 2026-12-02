/**
 * plan-usage — pi extension
 *
 * Allowance commands for the providers with a plan or balance, so what is
 * left is visible from chat instead of in each vendor's own UI. Every command
 * is named `/usage-<provider>`:
 *
 *  - `/usage-gpt`     ChatGPT plan windows and credits (see gpt.ts).
 *  - `/usage-gemini`  Antigravity's five-hour and weekly Gemini/Claude allowance
 *                     (see gemini.ts).
 *  - `/usage-claude`  Claude Code subscription windows (see claude.ts).
 *  - `/usage-venice`  Live balance of every pooled Venice key (the loader lives
 *                     with the key pool, see ../venice-key-pool/usage.ts).
 *  - `/usage-all`     All of the above in one note; a provider that fails shows
 *                     its own error without hiding the others.
 *
 * Each command is one note, so nothing extra reaches the model. To add a
 * provider, add one entry to PROVIDERS below.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AccountPool } from "../antigravity-account-pool/pool.js";
import { KeyPool } from "../venice-key-pool/pool.js";
import { loadVeniceUsage } from "../venice-key-pool/usage.js";
import { fetchClaudeUsage, formatClaudeUsage } from "./claude.js";
import { fetchQuota, formatQuota } from "./gemini.js";
import { fetchFirstUsage, formatUsage } from "./gpt.js";

interface UsageProvider {
	name: string;
	description: string;
	/** Chat lines for this provider; the first is its heading. Throws when unavailable. */
	load: () => Promise<string[]>;
}

async function loadGemini(): Promise<string[]> {
	const pool = new AccountPool();
	const accounts = pool.orderedAccounts();
	if (accounts.length <= 1) {
		return formatQuota(await fetchQuota(accounts[0]?.tokenFile));
	}
	const active = pool.activeAccount();
	const sections = await Promise.all(
		accounts.map(async (account) => {
			const tag = account.label === active?.label ? " (in use)" : "";
			try {
				const lines = formatQuota(await fetchQuota(account.tokenFile));
				lines[0] = `**${account.label}${tag}** — ${lines[0]!.replace(/^\*\*📊 \/usage-gemini\*\*\s*—\s*/, "")}`;
				return lines.join("\n\n");
			} catch (error) {
				return `**${account.label}${tag}** — ${(error as Error).message}`;
			}
		}),
	);
	return ["**📊 /usage-gemini**", ...sections];
}

const PROVIDERS: UsageProvider[] = [
	{
		name: "gpt",
		description: "Show ChatGPT (GPT/Codex) plan usage: 5-hour and weekly allowance, credits",
		load: async () => formatUsage(await fetchFirstUsage()),
	},
	{
		name: "gemini",
		description: "Show Antigravity (Gemini) usage: 5-hour and weekly allowance",
		load: loadGemini,
	},
	{
		name: "claude",
		description: "Show Claude plan usage: 5-hour and weekly allowance",
		load: async () => {
			const { report, plan } = await fetchClaudeUsage();
			return formatClaudeUsage(report, plan);
		},
	},
	{
		name: "venice",
		description: "Show live Venice balance for every pooled key",
		load: () => loadVeniceUsage(new KeyPool()),
	},
];

/** One provider's note text: its lines, or its heading and the reason it failed. */
async function section(provider: UsageProvider): Promise<string> {
	try {
		return (await provider.load()).join("\n\n");
	} catch (error) {
		return `**📊 /usage-${provider.name}** — ${(error as Error).message}`;
	}
}

export default function registerPlanUsage(pi: ExtensionAPI): void {
	const note = (content: string) =>
		pi.sendMessage({ customType: "note", content, display: true }, { triggerTurn: false });

	for (const provider of PROVIDERS) {
		pi.registerCommand(`usage-${provider.name}`, {
			description: provider.description,
			handler: async () => note(await section(provider)),
		});
	}

	pi.registerCommand("usage-all", {
		description: "Show every provider's usage: GPT, Gemini, Claude and Venice",
		handler: async () => {
			const sections = await Promise.all(PROVIDERS.map(section));
			note(sections.join("\n\n---\n\n"));
		},
	});
}
