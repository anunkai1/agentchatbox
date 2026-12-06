import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	ANTIGRAVITY_PROVIDER_ID,
	readAntigravityModelsCache,
	resolveModelsCachePath,
	toAntigravityModels,
	writeAntigravityModelsCache,
} from "./models-cache.js";
import { type CcpaThinkingProxy, startCcpaThinkingProxy } from "./proxy.js";
import {
	type AcpConfigOption,
	type AcpModelInfo,
	type AcpSessionLike,
	ANTIGRAVITY_SHARED_RUNTIME_SYMBOL,
	type AntigravityConnectionLike,
	type AntigravityRuntimeLike,
	type AntigravitySharedSlot,
	getSharedAntigravitySlot,
} from "./runtime.js";

export const CCPA_BASE_URL_ENV = "AGY_ACP_CCPA_BASE_URL";
export const CCPA_PROXY_MANAGED_ENV = "AGY_ACP_CCPA_PROXY_MANAGED";
export const MODELS_REFRESH_PROBE_ENV = "ACB_REFRESH_MODEL_CATALOG";
export const DISABLE_MODELS_CACHE_ENV = "PI_ANTIGRAVITY_DISABLE_MODELS_CACHE";

export interface RegisterAntigravityThinkingOptions {
	env?: NodeJS.ProcessEnv;
	startProxy?: typeof startCcpaThinkingProxy;
	cachePath?: string;
}

export async function registerAntigravityThinking(
	pi: ExtensionAPI,
	options: RegisterAntigravityThinkingOptions = {},
): Promise<CcpaThinkingProxy> {
	const env = options.env ?? process.env;
	const startProxy = options.startProxy ?? startCcpaThinkingProxy;

	const previousBaseUrl = env[CCPA_BASE_URL_ENV];
	const previousManaged = env[CCPA_PROXY_MANAGED_ENV];
	const externalUpstream = previousBaseUrl && previousManaged !== "1" ? previousBaseUrl : undefined;

	const proxy = await startProxy(externalUpstream ? { upstreamBaseUrl: externalUpstream } : {});

	env[CCPA_BASE_URL_ENV] = proxy.url;
	env[CCPA_PROXY_MANAGED_ENV] = "1";

	pi.on("session_shutdown", async () => {
		if (env[CCPA_BASE_URL_ENV] === proxy.url) {
			if (previousBaseUrl === undefined) {
				delete env[CCPA_BASE_URL_ENV];
			} else {
				env[CCPA_BASE_URL_ENV] = previousBaseUrl;
			}
			if (previousManaged === undefined) {
				delete env[CCPA_PROXY_MANAGED_ENV];
			} else {
				env[CCPA_PROXY_MANAGED_ENV] = previousManaged;
			}
		}
		await proxy.close();
	});

	return proxy;
}

export interface LazyAntigravityThinkingHandle {
	isStarted(): boolean;
	ensureStarted(): Promise<CcpaThinkingProxy>;
}

export {
	type AcpModelInfo,
	type AcpSessionLike,
	ANTIGRAVITY_SHARED_RUNTIME_SYMBOL,
	type AntigravityConnectionLike,
	type AntigravityRuntimeLike,
};

const WRAPPED_NATIVE_MARKER = Symbol.for("acb:antigravity-thinking:wrapped-native");
const PATCHED_RUNTIME_MARKER = Symbol.for("acb:antigravity-thinking:patched-runtime");

const discoverySessionStore = new AsyncLocalStorage<{ session?: AcpSessionLike }>();

function findSelectValues(
	configOptions: AcpConfigOption[] | null | undefined,
	category: "model" | "thought_level",
): { currentValue: string | undefined; values: string[] } | undefined {
	const opt = configOptions?.find(
		(item) =>
			item.type === "select" &&
			(item.category === category ||
				item.id === category ||
				(category === "thought_level" && item.id === "thinking_level")),
	);
	if (!opt || !Array.isArray(opt.options)) return undefined;
	const values: string[] = [];
	for (const entry of opt.options) {
		if ("options" in entry && Array.isArray(entry.options)) {
			for (const sub of entry.options) values.push(sub.value);
		} else if ("value" in entry && typeof entry.value === "string") {
			values.push(entry.value);
		}
	}
	return {
		currentValue: typeof opt.currentValue === "string" ? opt.currentValue : undefined,
		values,
	};
}

function splitAgainstModelSelector(
	modelValues: readonly string[],
	modelId: string,
): { base: string; effort: string } | undefined {
	if (modelValues.includes(modelId)) return undefined;
	let bestBase: string | undefined;
	for (const base of modelValues) {
		if (modelId.startsWith(`${base}-`) && (!bestBase || base.length > bestBase.length)) {
			bestBase = base;
		}
	}
	if (!bestBase) return undefined;
	const effort = modelId.slice(bestBase.length + 1);
	return effort ? { base: bestBase, effort } : undefined;
}

/**
 * Antigravity ACP's initial `configOptions.thinking_level` reflects only the
 * server's default model (`gemini-3.8-flash`), whereas `models.availableModels`
 * enumerates the true per-model variants (including `xhigh` on Neon/Hydrogen).
 * Preserve `models.availableModels` when it matches the live `model` selector.
 */
export function selectAuthoritativeAcpModels(
	session: AcpSessionLike | undefined,
	fallback: AcpModelInfo[],
): AcpModelInfo[] {
	const raw = session?.models?.availableModels;
	if (!Array.isArray(raw) || raw.length === 0) return fallback;
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item.modelId !== "string" || !item.modelId.trim()) return fallback;
		if (seen.has(item.modelId)) return fallback;
		seen.add(item.modelId);
	}
	const modelSelector = findSelectValues(session?.configOptions, "model");
	if (!modelSelector || modelSelector.values.length === 0) return fallback;
	const baseValues = modelSelector.values;
	const matchesBase = (modelId: string, base: string): boolean =>
		modelId === base || modelId.startsWith(`${base}-`);
	if (!baseValues.every((base) => raw.some((m) => matchesBase(m.modelId, base)))) {
		return fallback;
	}
	if (!raw.every((m) => baseValues.some((base) => matchesBase(m.modelId, base)))) {
		return fallback;
	}
	return raw;
}

export function patchAntigravityRuntime(runtime: AntigravityRuntimeLike | undefined): boolean {
	if (
		!runtime ||
		typeof runtime.connectionFactory !== "function" ||
		typeof runtime.discoverModels !== "function"
	) {
		return false;
	}
	const patched = runtime as AntigravityRuntimeLike & { [PATCHED_RUNTIME_MARKER]?: true };
	if (patched[PATCHED_RUNTIME_MARKER]) return false;
	patched[PATCHED_RUNTIME_MARKER] = true;

	const baseFactory = runtime.connectionFactory.bind(runtime);
	runtime.connectionFactory = (options) => {
		const connection = baseFactory(options);
		if (connection) wrapConnection(connection);
		return connection;
	};
	const baseDiscover = runtime.discoverModels.bind(runtime);
	runtime.discoverModels = async (apiKey, signal) => {
		const box: { session?: AcpSessionLike } = {};
		const fallback = await discoverySessionStore.run(box, () => baseDiscover(apiKey, signal));
		return selectAuthoritativeAcpModels(box.session, fallback);
	};
	return true;
}

function wrapConnection(connection: AntigravityConnectionLike): void {
	if (typeof connection.newSession === "function") {
		const origNewSession = connection.newSession.bind(connection);
		connection.newSession = async (...args: unknown[]) => {
			const session = await origNewSession(...args);
			const store = discoverySessionStore.getStore();
			if (store) store.session = session;
			return session;
		};
	}
	if (typeof connection.setModel === "function") {
		const origSetModel = connection.setModel.bind(connection);
		connection.setModel = async (sessionId, modelId, signal) => {
			const state = connection.getSessionState?.(sessionId);
			const modelSel = findSelectValues(state?.configOptions, "model");
			const thoughtSel = findSelectValues(state?.configOptions, "thought_level");
			if (modelSel && thoughtSel) {
				const split = splitAgainstModelSelector(modelSel.values, modelId);
				if (
					split &&
					modelSel.currentValue !== split.base &&
					!thoughtSel.values.includes(split.effort)
				) {
					// Switch to the base model first so ACP refreshes `thought_level`
					// options for that model (exposing `xhigh` for Neon/Hydrogen).
					await origSetModel(sessionId, split.base, signal);
				}
			}
			return origSetModel(sessionId, modelId, signal);
		};
	}
}

function wrapNativeProviderWithCachedModels(
	provider: AntigravitySharedSlot["provider"],
	cachedModels: ReturnType<typeof toAntigravityModels>,
): (AntigravitySharedSlot["provider"] & { [WRAPPED_NATIVE_MARKER]?: boolean }) | null {
	if (!provider || provider.id !== ANTIGRAVITY_PROVIDER_ID || cachedModels.length === 0) {
		return null;
	}
	if ((provider as Record<symbol, unknown>)[WRAPPED_NATIVE_MARKER]) {
		return null;
	}
	const baseGetModels =
		typeof provider.getModels === "function" ? provider.getModels.bind(provider) : undefined;
	const initialModels = baseGetModels ? baseGetModels() : undefined;
	const wrapped = {
		...provider,
		[WRAPPED_NATIVE_MARKER]: true,
		getModels: () => {
			if (baseGetModels) {
				const current = baseGetModels();
				// If refreshModels published a new array since wrap time, prefer the live list.
				if (current !== initialModels && Array.isArray(current) && current.length > 0) {
					return current;
				}
			}
			return cachedModels;
		},
	};
	return wrapped;
}

/**
 * Serves cached antigravity-acp models through the native provider wrapper and
 * defers starting the CCPA thinking proxy until a session actually selects or
 * runs an `antigravity-acp` model. Non-Gemini sessions pay zero proxy startup
 * or open-socket overhead.
 */
export function registerLazyAntigravityThinking(
	pi: ExtensionAPI,
	options: RegisterAntigravityThinkingOptions = {},
): LazyAntigravityThinkingHandle {
	const env = options.env ?? process.env;
	const cachePath = options.cachePath ?? resolveModelsCachePath(env);
	const isRefreshProbe = env[MODELS_REFRESH_PROBE_ENV] === "1";
	const cacheDisabled = env[DISABLE_MODELS_CACHE_ENV] === "1";

	patchAntigravityRuntime(getSharedAntigravitySlot()?.runtime);

	let cachedNativeApplied = false;
	const applyCachedModelsAtLoad = (): void => {
		if (isRefreshProbe || cacheDisabled || typeof pi.registerProvider !== "function") return;
		const cached = toAntigravityModels(readAntigravityModelsCache(cachePath));
		if (cached.length === 0) return;
		const slot = getSharedAntigravitySlot();
		const wrapped = wrapNativeProviderWithCachedModels(slot?.provider, cached);
		if (wrapped) {
			(pi.registerProvider as (provider: unknown) => void)(wrapped);
			cachedNativeApplied = true;
		}
	};
	applyCachedModelsAtLoad();

	let inflight: Promise<CcpaThinkingProxy> | null = null;
	let startedProxy: CcpaThinkingProxy | null = null;

	const ensureStarted = (): Promise<CcpaThinkingProxy> => {
		if (!inflight) {
			inflight = registerAntigravityThinking(pi, options)
				.then((proxy) => {
					startedProxy = proxy;
					return proxy;
				})
				.catch((error) => {
					inflight = null;
					throw error;
				});
		}
		return inflight;
	};

	const maybeActivateForProvider = async (provider: string | undefined): Promise<void> => {
		if (provider === ANTIGRAVITY_PROVIDER_ID) {
			await ensureStarted();
		}
	};

	const syncModelsToCache = (ctx: Pick<ExtensionContext, "modelRegistry">): void => {
		if (cacheDisabled) return;
		try {
			const models =
				ctx.modelRegistry?.getModelsOfType?.("chat", ANTIGRAVITY_PROVIDER_ID) ??
				ctx.modelRegistry?.getAll?.().filter((m) => m.provider === ANTIGRAVITY_PROVIDER_ID);
			if (Array.isArray(models) && models.length > 0) {
				writeAntigravityModelsCache(models, cachePath);
			}
		} catch {
			// Best-effort cache write; never break session startup.
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		patchAntigravityRuntime(getSharedAntigravitySlot()?.runtime);
		if (!cachedNativeApplied && !isRefreshProbe && !cacheDisabled) {
			const cached = toAntigravityModels(readAntigravityModelsCache(cachePath));
			const native = ctx.modelRegistry?.getRegisteredNativeProvider?.(ANTIGRAVITY_PROVIDER_ID);
			const wrapped = wrapNativeProviderWithCachedModels(
				native as AntigravitySharedSlot["provider"],
				cached,
			);
			if (wrapped && typeof ctx.modelRegistry?.registerProvider === "function") {
				(ctx.modelRegistry.registerProvider as (provider: unknown) => void)(wrapped);
				cachedNativeApplied = true;
			}
		}
		if (
			isRefreshProbe &&
			!cacheDisabled &&
			ctx.modelRegistry?.getProviderAuthStatus?.(ANTIGRAVITY_PROVIDER_ID)?.configured &&
			typeof ctx.modelRegistry?.refresh === "function"
		) {
			try {
				const result = await ctx.modelRegistry.refresh({
					providers: [ANTIGRAVITY_PROVIDER_ID],
					allowNetwork: true,
					signal: AbortSignal.timeout(15_000),
				});
				if (!result?.aborted && !result?.errors?.has(ANTIGRAVITY_PROVIDER_ID)) {
					syncModelsToCache(ctx);
				}
			} catch {
				// Leave any existing cache intact on transient refresh errors.
			}
		}
		if (!isRefreshProbe) await maybeActivateForProvider(ctx.model?.provider);
	});

	pi.on("model_select", async (event) => {
		await maybeActivateForProvider(event.model?.provider);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		await maybeActivateForProvider(ctx.model?.provider);
	});

	return {
		isStarted: () => startedProxy !== null,
		ensureStarted,
	};
}

export default function antigravityThinkingExtension(pi: ExtensionAPI): void {
	registerLazyAntigravityThinking(pi);
}
