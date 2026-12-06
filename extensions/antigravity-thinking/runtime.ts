/**
 * The parts of `pi-antigravity-acp-provider`'s global runtime slot
 * (`globalThis[Symbol.for("pi-antigravity-acp:runtime")]`) this extension hooks.
 */

export const ANTIGRAVITY_SHARED_RUNTIME_SYMBOL = Symbol.for("pi-antigravity-acp:runtime");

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
	newSession?: (...args: unknown[]) => Promise<AcpSessionLike>;
	setModel?: (sessionId: string, modelId: string, signal?: AbortSignal) => Promise<void>;
	getSessionState?: (sessionId: string) => AcpSessionLike | undefined;
}

export type DiscoverModelsFn = (apiKey?: string, signal?: AbortSignal) => Promise<AcpModelInfo[]>;

export interface AntigravityRuntimeLike {
	connectionFactory?: (options?: ConnectionOptionsLike) => AntigravityConnectionLike;
	discoverModels?: DiscoverModelsFn;
}

export interface AntigravitySharedSlot {
	runtime?: AntigravityRuntimeLike;
	provider?: Record<string, unknown> & {
		id: string;
		getModels?: () => unknown[];
		refreshModels?: (context: unknown) => Promise<void>;
	};
}

export function getSharedAntigravitySlot(): AntigravitySharedSlot | undefined {
	return (globalThis as Record<symbol, AntigravitySharedSlot | undefined>)[
		ANTIGRAVITY_SHARED_RUNTIME_SYMBOL
	];
}
