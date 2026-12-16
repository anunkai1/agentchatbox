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
 *  - `/usage-claude`  Claude subscription windows from Claude Code's own CLI.
 *  - `/usage-venice`  Live balance of every pooled Venice key (the loader lives
 *                     with the key pool, see ../venice-key-pool/usage.ts).
 *  - `/usage-all`     All of the above in one note; a provider that fails shows
 *                     its own error without hiding the others.
 *
 * Each command is one note, so nothing extra reaches the model. To add a
 * provider, add one entry to usageProviders below.
 *
 * `plan_usage` is the model-callable, read-only version: sanitised numbers for
 * every provider plus the coordinator's own allowance, used to plan delegation.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import { usageReport } from "../delegate/dispatch.js";
import { KeyPool } from "../venice-key-pool/pool.js";
import { loadVeniceUsage } from "../venice-key-pool/usage.js";
import { loadAllowances } from "./allowance.js";
import { loadClaudeUsage } from "./claude.js";
import { formatQuota, requestQuota } from "./gemini.js";
import { fetchFirstUsage, formatUsage } from "./gpt.js";

interface UsageProvider {
	name: string;
	description: string;
	/** Chat lines for this provider; the first is its heading. Throws when unavailable. */
	load: () => Promise<string[]>;
}

function usageProviders(pi: ExtensionAPI): UsageProvider[] {
	return [
		{
			name: "gpt",
			description: "Show ChatGPT (GPT/Codex) plan usage: 5-hour and weekly allowance, credits",
			load: async () => formatUsage(await fetchFirstUsage()),
		},
		{
			name: "gemini",
			description: "Show Antigravity (Gemini) usage: 5-hour and weekly allowance",
			load: async () => formatQuota(await requestQuota(pi.events)),
		},
		{
			name: "claude",
			description: "Show Claude Code subscription usage: 5-hour and weekly allowance",
			load: loadClaudeUsage,
		},
		{
			name: "venice",
			description: "Show live Venice balance for every pooled key",
			load: () => loadVeniceUsage(new KeyPool()),
		},
	];
}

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

	const providers = usageProviders(pi);
	for (const provider of providers) {
		pi.registerCommand(`usage-${provider.name}`, {
			description: provider.description,
			handler: async () => note(await section(provider)),
		});
	}

	pi.registerCommand("usage-all", {
		description: "Show usage for every configured provider",
		handler: async () => {
			const sections = await Promise.all(providers.map(section));
			note(sections.join("\n\n---\n\n"));
		},
	});

	pi.registerTool({
		name: "plan_usage",
		label: "Plan usage",
		exposure: "deferred",
		description:
			"Read-only allowance check: percent left in each provider's 5-hour and weekly windows with reset times (Australia/Brisbane), plus the coordinator's (openai/gpt-6.3-astra) own allowance and what to do about it, and which workers are counted as running. Use before planning delegation or when the owner asks about usage. Contains no credentials. Never wakes Server4.",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
		parameters: Type.Object({}),
		async execute() {
			const now = Date.now() / 1000;
			const data = usageReport(await loadAllowances({ events: pi.events, now }), now);
			return {
				content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
				details: data,
			};
		},
	});
}
