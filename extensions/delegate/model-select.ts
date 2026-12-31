/**
 * Dynamic worker model resolution shared by `delegate` and `relay_job`.
 * Reads Pi's live configured model registry (`getAvailable()`) plus Claude Code
 * modes so newly added or renamed models work automatically without maintaining
 * a separate Omni model list.
 */
import { readModelThinking } from "../../src/server/model-thinking.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../../src/shared/thinking.js";
import { DELEGATION_MODES, parseDelegationMode } from "../claude-delegate/lib.js";
import { type ModelChoice, resolveModelToken } from "./lib.js";
import { ROUTES, type RouteId } from "./routing.js";

export interface ModelLike {
	provider: string;
	id: string;
}

export interface ModelLookup {
	find(provider: string, id: string): ModelLike | undefined;
	getAvailable?(): readonly ModelLike[];
}

export type ResolvedWorkerTarget = { model: ModelChoice } | { claude: string };

export function validateThinkingLevel(level: string): ThinkingLevel {
	if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
		throw new Error(`unknown thinking level "${level}"`);
	}
	return level as ThinkingLevel;
}

const CLAUDE_ROOT_ALIASES = new Set(["claude", "claude-code", "claude code", "cc"]);
const CLAUDE_MODE_RE = /^(?:claude[- ]?code|claude|cc)[/\s]+([a-z0-9_-]+)$/;

const PROVIDER_ALIASES: Record<string, { route?: RouteId; providers: string[] }> = {
	openai: { route: "gpt", providers: ["openai", "openai-codex"] },
	"openai-codex": { route: "gpt", providers: ["openai-codex", "openai"] },
	chatgpt: { route: "gpt", providers: ["openai", "openai-codex"] },
	gpt: { route: "gpt", providers: ["openai", "openai-codex"] },
	codex: { route: "gpt", providers: ["openai-codex", "openai"] },
	antigravity: { route: "gemini", providers: ["antigravity-acp"] },
	"antigravity-acp": { route: "gemini", providers: ["antigravity-acp"] },
	gemini: { route: "gemini", providers: ["antigravity-acp"] },
	venice: { route: "venice", providers: ["venice"] },
	local: { route: "local", providers: ["local"] },
	server4: { route: "local", providers: ["local"] },
};

const FILLER_TOKENS = new Set([
	"a",
	"an",
	"for",
	"model",
	"models",
	"on",
	"provider",
	"the",
	"to",
	"use",
	"using",
	"via",
	"with",
]);

function dedupeModels(models: readonly ModelLike[]): ModelLike[] {
	const seen = new Set<string>();
	const unique: ModelLike[] = [];
	for (const m of models) {
		const key = `${m.provider}/${m.id}`.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(m);
	}
	return unique;
}

function buildChoice(
	model: ModelLike,
	fallbackThinking: string,
	explicitThinking?: string,
): ModelChoice {
	return {
		provider: model.provider,
		modelId: model.id,
		thinkingLevel: explicitThinking
			? validateThinkingLevel(explicitThinking)
			: (readModelThinking(model.provider, model.id) ?? fallbackThinking),
	};
}

function tokenMatchesModel(token: string, model: ModelLike): boolean {
	const provider = model.provider.toLowerCase();
	const id = model.id.toLowerCase();
	const combined = `${provider}/${id}`;
	if (combined.includes(token)) return true;
	if (token === "chatgpt" || token === "openai") {
		return provider === "openai" || provider === "openai-codex" || id.includes("gpt");
	}
	if (token === "antigravity") return provider === "antigravity-acp";
	if (token === "server4") return provider === "local";
	return false;
}

/** Compact dynamic summary of live configured Pi models + Claude Code modes. */
export function formatAvailableModelsSummary(available: readonly ModelLike[]): string {
	const byProvider = new Map<string, string[]>();
	for (const m of dedupeModels(available)) {
		const list = byProvider.get(m.provider) ?? [];
		list.push(m.id);
		byProvider.set(m.provider, list);
	}
	const parts = [`claude-code: ${DELEGATION_MODES.join(", ")}`];
	for (const [provider, ids] of byProvider) {
		if (ids.length <= 15) {
			parts.push(`${provider}: ${ids.join(", ")}`);
		} else {
			parts.push(`${provider}: ${ids.slice(0, 8).join(", ")} (+${ids.length - 8} more)`);
		}
	}
	return parts.join("; ");
}

/**
 * Resolve a requested worker model or Claude Code mode dynamically against Pi's
 * live model registry. Ambiguous or unknown requests fail closed with live
 * matching options rather than guessing silently.
 */
export function resolveWorkerModel(
	registry: ModelLookup,
	name: string,
	opts: { fallbackThinking: string; explicitThinking?: string; chatClaude?: string },
): ResolvedWorkerTarget {
	const raw = name.trim();
	if (!raw) throw new Error('unknown model ""');
	const lower = raw.toLowerCase().replace(/\s+/g, " ");

	// 1. Explicit Claude Code requests (works from any chat, not only /cc chats).
	if (CLAUDE_ROOT_ALIASES.has(lower)) {
		return { claude: ROUTES.claude.claude ?? "sonnet" };
	}
	const claudeMatch = lower.match(CLAUDE_MODE_RE);
	if (claudeMatch) {
		const mode = parseDelegationMode(claudeMatch[1]);
		if (mode) return { claude: mode };
		throw new Error(
			`unknown Claude Code model "${raw}". Valid Claude Code modes: ${DELEGATION_MODES.join(", ")}.`,
		);
	}
	if (opts.chatClaude) {
		const mode = parseDelegationMode(lower);
		if (mode) return { claude: mode };
	}

	const available = dedupeModels(registry.getAvailable?.() ?? []);

	// 2. Exact provider/model-id lookup.
	const slash = raw.indexOf("/");
	if (slash > 0) {
		const provider = raw.slice(0, slash);
		const modelId = raw.slice(slash + 1);
		const exact =
			registry.find(provider, modelId) ??
			available.find(
				(m) =>
					m.provider.toLowerCase() === provider.toLowerCase() &&
					m.id.toLowerCase() === modelId.toLowerCase(),
			);
		if (exact) {
			return { model: buildChoice(exact, opts.fallbackThinking, opts.explicitThinking) };
		}
	}

	// 3. Exact model id or single unambiguous substring token in Pi's live registry.
	const byToken = resolveModelToken(raw, available);
	if (byToken) {
		return { model: buildChoice(byToken, opts.fallbackThinking, opts.explicitThinking) };
	}

	// 4. Bare Claude Code mode (sonnet/opus/haiku/fable) when no Pi model matched.
	const bareClaude = parseDelegationMode(lower);
	if (bareClaude) return { claude: bareClaude };

	// 5. Broad provider or route alias (e.g. "openai", "gemini", "antigravity", "venice", "local", or any live provider name).
	const tokens = lower
		.split(/[^a-z0-9.]+/)
		.filter((token) => token.length > 0 && !FILLER_TOKENS.has(token));
	const providerKey =
		PROVIDER_ALIASES[lower] || available.some((m) => m.provider.toLowerCase() === lower)
			? lower
			: tokens.length === 1
				? tokens[0]
				: lower;
	const alias = PROVIDER_ALIASES[providerKey];
	const providerMatches = available.filter((m) =>
		alias
			? alias.providers.includes(m.provider.toLowerCase())
			: m.provider.toLowerCase() === providerKey,
	);
	if (alias || providerMatches.length > 0) {
		const routeDefault = alias?.route ? ROUTES[alias.route].model : undefined;
		if (routeDefault) {
			const liveDefault =
				available.length > 0
					? available.find(
							(m) => m.provider === routeDefault.provider && m.id === routeDefault.modelId,
						)
					: registry.find(routeDefault.provider, routeDefault.modelId);
			if (liveDefault) {
				return { model: buildChoice(liveDefault, opts.fallbackThinking, opts.explicitThinking) };
			}
		}
		if (providerMatches.length === 1) {
			return {
				model: buildChoice(providerMatches[0], opts.fallbackThinking, opts.explicitThinking),
			};
		}
		if (providerMatches.length > 1) {
			const choices = providerMatches
				.slice(0, 10)
				.map((m) => `${m.provider}/${m.id}`)
				.join(", ");
			const more = providerMatches.length > 10 ? ` (+${providerMatches.length - 10} more)` : "";
			throw new Error(
				`Multiple models are available for "${raw}": ${choices}${more}. Specify provider/model-id.`,
			);
		}
	}

	// 6. Multi-word fuzzy token match across live available models (e.g. "gemini neon", "antigravity neon").
	if (tokens.length > 0 && available.length > 0) {
		const matches = available.filter((m) => tokens.every((token) => tokenMatchesModel(token, m)));
		if (matches.length === 1) {
			return { model: buildChoice(matches[0], opts.fallbackThinking, opts.explicitThinking) };
		}
		if (matches.length > 1) {
			const choices = matches
				.slice(0, 8)
				.map((m) => `${m.provider}/${m.id}`)
				.join(", ");
			const more = matches.length > 8 ? ` (+${matches.length - 8} more)` : "";
			throw new Error(
				`Multiple models match "${raw}": ${choices}${more}. Specify provider/model-id.`,
			);
		}
	}

	const summary = formatAvailableModelsSummary(available);
	throw new Error(`unknown model "${raw}". Available: ${summary}`);
}
