/**
 * Shared adapter for `pi-antigravity-acp-provider`'s global runtime slot.
 *
 * Multiple ACB extensions hook the same `globalThis[Symbol.for("pi-antigravity-acp:runtime")]`
 * object (`antigravity-thinking` for authoritative model discovery + xhigh pre-switching,
 * `antigravity-account-pool` for per-account `GEMINI_HOME` injection + quota failover).
 *
 * Instead of each extension monkey-patching `runtime.connectionFactory` on top of
 * the other, this adapter wraps each runtime hook once and runs the registered
 * plugins in registration order. Each plugin owns separate concerns (only the
 * pool wraps streams, only thinking wraps discovery), so load order does not
 * change behaviour.
 */
import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";

export const ANTIGRAVITY_SHARED_RUNTIME_SYMBOL = Symbol.for("pi-antigravity-acp:runtime");
const ADAPTER_MARKER = Symbol.for("acb:antigravity-runtime:adapter");

export interface AcpSelectOption {
	value: string;
	name: string;
}

export interface AcpConfigOption {
	id: string;
	type: string;
	category?: string | null;
	currentValue?: unknown;
	options?: Array<AcpSelectOption | { group: string; name: string; options: AcpSelectOption[] }>;
}

export interface AcpModelInfo {
	modelId: string;
	name: string;
}

export interface AcpSessionLike {
	models?: { currentModelId?: string; availableModels?: AcpModelInfo[] } | null;
	configOptions?: AcpConfigOption[] | null;
}

export interface ConnectionOptionsLike {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	[key: string]: unknown;
}

export interface AntigravityConnectionLike {
	closed?: boolean;
	close?: () => Promise<void>;
	process?: {
		alive?: boolean;
		exited?: Promise<unknown>;
	};
	newSession?: (...args: unknown[]) => Promise<AcpSessionLike>;
	setModel?: (sessionId: string, modelId: string, signal?: AbortSignal) => Promise<void>;
	getSessionState?: (sessionId: string) => AcpSessionLike | undefined;
}

export interface StreamWriterLike {
	stream: AssistantMessageEventStream;
	message?: AssistantMessage;
	finished?: boolean;
}

export interface StreamModelLike {
	id: string;
	provider: string;
	api?: string;
	[key: string]: unknown;
}

export interface StreamOptionsLike {
	apiKey?: string;
	sessionId?: string;
	signal?: AbortSignal;
	[key: string]: unknown;
}

export type DiscoverModelsFn = (apiKey?: string, signal?: AbortSignal) => Promise<AcpModelInfo[]>;

export type StreamFn = (
	model: StreamModelLike,
	context: unknown,
	options?: StreamOptionsLike,
) => StreamWriterLike;

interface RuntimeAdapterState {
	plugins: Map<string, AntigravityRuntimePlugin>;
	baseConnectionFactory?: (options: ConnectionOptionsLike) => AntigravityConnectionLike;
	baseDiscoverModels?: DiscoverModelsFn;
	baseStream?: StreamFn;
}

export interface AntigravityRuntimeLike {
	[ADAPTER_MARKER]?: RuntimeAdapterState;
	connectionFactory?: (options?: ConnectionOptionsLike) => AntigravityConnectionLike;
	discoverModels?: DiscoverModelsFn;
	stream?: StreamFn;
	closeSession?: (piSessionId: string) => Promise<void>;
	loginGoogle?: (
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		manualInteraction?: {
			showAuthorizationUrl: (url: string, instructions: string) => void;
			promptForCallback: (signal: AbortSignal) => Promise<string>;
		},
	) => Promise<void>;
	quota?: (apiKey: string | undefined, signal?: AbortSignal) => Promise<unknown>;
}

export interface AntigravitySharedSlot {
	runtime?: AntigravityRuntimeLike;
	provider?: Record<string, unknown> & {
		id: string;
		getModels?: () => unknown[];
		refreshModels?: (context: unknown) => Promise<void>;
	};
}

export interface AntigravityRuntimePlugin {
	/** Unique plugin id; re-registering the same id on the same runtime is a no-op. */
	id: string;
	transformConnectionOptions?: (options: ConnectionOptionsLike) => ConnectionOptionsLike;
	onConnectionCreated?: (
		connection: AntigravityConnectionLike,
		options: ConnectionOptionsLike,
	) => void;
	wrapDiscoverModels?: (next: DiscoverModelsFn) => DiscoverModelsFn;
	wrapStream?: (next: StreamFn) => StreamFn;
}

export function getSharedAntigravitySlot(): AntigravitySharedSlot | undefined {
	return (globalThis as Record<symbol, AntigravitySharedSlot | undefined>)[
		ANTIGRAVITY_SHARED_RUNTIME_SYMBOL
	];
}

function ensureAdapter(runtime: AntigravityRuntimeLike): RuntimeAdapterState {
	let state = runtime[ADAPTER_MARKER];
	if (!state) {
		state = { plugins: new Map() };
		runtime[ADAPTER_MARKER] = state;
	}

	if (!state.baseConnectionFactory && typeof runtime.connectionFactory === "function") {
		const baseFactory = runtime.connectionFactory.bind(runtime);
		state.baseConnectionFactory = baseFactory;
		runtime.connectionFactory = (rawOptions: ConnectionOptionsLike = {}) => {
			let options = rawOptions;
			for (const plugin of state.plugins.values()) {
				if (plugin.transformConnectionOptions) {
					options = plugin.transformConnectionOptions(options);
				}
			}
			const connection = baseFactory(options);
			if (connection) {
				for (const plugin of state.plugins.values()) {
					plugin.onConnectionCreated?.(connection, options);
				}
			}
			return connection;
		};
	}

	if (!state.baseDiscoverModels && typeof runtime.discoverModels === "function") {
		const baseDiscover = runtime.discoverModels.bind(runtime);
		state.baseDiscoverModels = baseDiscover;
		runtime.discoverModels = (apiKey, signal) => {
			let fn: DiscoverModelsFn = baseDiscover;
			for (const plugin of state.plugins.values()) {
				if (plugin.wrapDiscoverModels) fn = plugin.wrapDiscoverModels(fn);
			}
			return fn(apiKey, signal);
		};
	}

	if (!state.baseStream && typeof runtime.stream === "function") {
		const baseStream = runtime.stream.bind(runtime);
		state.baseStream = baseStream;
		runtime.stream = (model, context, options) => {
			let fn: StreamFn = baseStream;
			for (const plugin of state.plugins.values()) {
				if (plugin.wrapStream) fn = plugin.wrapStream(fn);
			}
			return fn(model, context, options);
		};
	}

	return state;
}

/**
 * Register a composable plugin on the shared Antigravity runtime.
 * Returns `true` when installed, or `false` if already registered on this runtime.
 */
export function registerAntigravityRuntimePlugin(
	runtime: AntigravityRuntimeLike | undefined,
	plugin: AntigravityRuntimePlugin,
): boolean {
	if (!runtime) return false;
	const state = ensureAdapter(runtime);
	if (state.plugins.has(plugin.id)) return false;
	state.plugins.set(plugin.id, plugin);
	return true;
}
