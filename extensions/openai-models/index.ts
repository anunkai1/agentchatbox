import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Keep only GPT-6 and later. This drops every older text model (GPT-4.x,
 * GPT-5.x, o-series) and the models a ChatGPT login is refused
 * (gpt-daybreak-*, gpt-realtime-*), while future gpt-7+ stay visible.
 */
export function keepOpenAIModel(id: string): boolean {
	const major = /^gpt-(\d+)/.exec(id)?.[1];
	return major !== undefined && Number(major) >= 6;
}

export function keepMiniMaxModel(provider: string, id: string): boolean {
	const slug = id.toLowerCase().split("/").at(-1) ?? "";
	const isMiniMax = provider === "minimax" || /^minimax\//i.test(id) || slug.startsWith("minimax-");
	return !isMiniMax || /^minimax-m4(?:$|[-:])/.test(slug);
}

/**
 * Read the composed registry after extensions have loaded, so this trims
 * OpenRouter's ranked list rather than restoring its full built-in catalogue.
 */
export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		const registry = ctx.modelRegistry;
		for (const provider of ["openai", "openrouter", "minimax", "venice"]) {
			const chat = registry.getModelsOfType("chat", provider);
			const kept = chat.filter(({ id }) =>
				provider === "openai" ? keepOpenAIModel(id) : keepMiniMaxModel(provider, id),
			);
			if (kept.length === chat.length || (provider === "openai" && kept.length === 0)) continue;
			pi.registerProvider(provider, {
				models: [
					...kept,
					...registry.getModelsOfType("image", provider),
					...registry.getModelsOfType("classifier", provider),
				],
			});
		}
	});
}
