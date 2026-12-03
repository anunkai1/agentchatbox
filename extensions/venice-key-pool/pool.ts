/**
 * The pool itself: which key is used, and the request-level failover.
 *
 * Why a fetch wrapper instead of a header hook: a 402 would otherwise end the
 * turn with an error the user has to retype around. Replaying the identical
 * request with the next key keeps the chat moving; a refused request never
 * produced tokens, so the replay costs nothing.
 *
 * Only 402 is held until the next 10:00 Brisbane reset (daily DIEM allowance).
 * Auth refusals cool down briefly; 429 honours the provider's Retry-After.
 */
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	defaultAuthFile,
	defaultKeyDir,
	PRIMARY_LABEL,
	readVeniceKeys,
	type VeniceKey,
} from "./keys.js";

export const STATE_FILE = join(homedir(), ".secrets", "llm", "venice-pool", "state.json");

export function defaultStateFile(): string {
	return process.env.ACB_VENICE_POOL_STATE_FILE?.trim() || STATE_FILE;
}
export const VENICE_HOST = "api.venice.ai";
/** Callers set this header to keep their own key (balance probes, key tests). */
export const SOLO_HEADER = "x-acb-venice-solo";
/** Statuses that mean "this key cannot serve this request" rather than "bad request". */
export const FAILOVER_STATUS = new Set([401, 402, 403, 429]);
const DEFAULT_COOLDOWN_MS = 60_000;

// In-process fetch contract with pi-venice-video. An empty marker on /queue is
// filled with the successful key's SHA-256. /retrieve and /complete pass that
// fingerprint back, selecting that exact key (not its mutable filename).
// The wrapper advertises support with the same symbol; no marker is sent to Venice.
const AFFINITY = Symbol.for("acb.veniceKeyPool.affinity.v1");
type AffinityInit = RequestInit & { [AFFINITY]?: { keyId?: string } };

function keyId(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

export interface KeyFailure {
	/** ISO time after which the key may be tried again. */
	until: string;
	status: number;
}

export interface PoolState {
	failures: Record<string, KeyFailure>;
	/** Last key a Venice request actually used, for `/venice-keys` diagnostics. */
	lastSuccess?: { label: string; at: string };
}

/**
 * The next daily allowance reset: 10:00 Australia/Brisbane is 00:00 UTC, so the
 * boundary is simply the next UTC midnight.
 */
export function nextEpochStart(now: Date): Date {
	const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	const start = midnight > now.getTime() ? midnight : midnight + 86_400_000;
	return new Date(start);
}

/** Only a balance refusal lasts until the allowance resets. */
export function failureUntil(
	status: number,
	retryAfterSeconds: number | undefined,
	now: Date,
): Date {
	if (status === 402) return nextEpochStart(now);
	const delay =
		status === 429 &&
		retryAfterSeconds !== undefined &&
		Number.isFinite(retryAfterSeconds) &&
		retryAfterSeconds >= 0
			? retryAfterSeconds * 1000
			: DEFAULT_COOLDOWN_MS;
	return new Date(now.getTime() + delay);
}

export function isRefused(state: PoolState, label: string, now: Date): boolean {
	const failure = state.failures[label];
	return failure !== undefined && new Date(failure.until).getTime() > now.getTime();
}

/** Keys in preference order minus the refused ones; all keys if nothing is left. */
export function availableKeys(keys: VeniceKey[], state: PoolState, now: Date): VeniceKey[] {
	const usable = keys.filter((key) => !isRefused(state, key.label, now));
	return usable.length > 0 ? usable : keys;
}

export interface KeyPoolOptions {
	authFile?: string;
	keyDir?: string;
	stateFile?: string;
}

export class KeyPool {
	private readonly authFile: string;
	private readonly keyDir: string;
	private readonly stateFile: string;

	constructor(options: KeyPoolOptions = {}) {
		this.authFile = options.authFile ?? defaultAuthFile();
		this.keyDir = options.keyDir ?? defaultKeyDir();
		this.stateFile = options.stateFile ?? defaultStateFile();
	}

	/** Pooled keys, primary first; a key repeated in two slots is used once. */
	keys(): VeniceKey[] {
		const seen = new Set<string>();
		return readVeniceKeys(this.authFile, this.keyDir).filter((key) => {
			if (seen.has(key.key)) return false;
			seen.add(key.key);
			return true;
		});
	}

	state(): PoolState {
		try {
			const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as Partial<PoolState>;
			return { failures: parsed.failures ?? {}, lastSuccess: parsed.lastSuccess };
		} catch {
			return { failures: {} };
		}
	}

	/** Keys to try for one request, best first. */
	candidates(now: Date = new Date()): VeniceKey[] {
		return availableKeys(this.keys(), this.state(), now);
	}

	markFailure(label: string, status: number, retryAfterSeconds: number | undefined): void {
		this.update((state, now) => {
			state.failures[label] = {
				until: failureUntil(status, retryAfterSeconds, now).toISOString(),
				status,
			};
		});
	}

	markSuccess(label: string): void {
		this.update((state, now) => {
			delete state.failures[label];
			state.lastSuccess = { label, at: now.toISOString() };
		});
	}

	/** Read-modify-write under a lock file so concurrent chats cannot lose a failure. */
	private update(mutate: (state: PoolState, now: Date) => void): void {
		const now = new Date();
		const release = this.lock();
		try {
			const state = this.state();
			mutate(state, now);
			mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 });
			const temp = `${this.stateFile}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
			renameSync(temp, this.stateFile);
		} finally {
			release();
		}
	}

	private lock(): () => void {
		const path = `${this.stateFile}.lock`;
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const deadline = Date.now() + 2_000;
		for (;;) {
			try {
				closeSync(openSync(path, "wx", 0o600));
				return () => rmSync(path, { force: true });
			} catch {
				// A crashed writer can leave the lock behind; two seconds is far
				// longer than the read-write-rename above ever takes.
				try {
					if (Date.now() - statSync(path).mtimeMs > 2_000) rmSync(path, { force: true });
				} catch {
					// Someone else removed it first.
				}
				if (Date.now() > deadline) return () => {};
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
			}
		}
	}
}

function isVenice(url: string): boolean {
	try {
		return new URL(url).hostname === VENICE_HOST;
	} catch {
		return false;
	}
}

function retryAfterSeconds(headers: Headers): number | undefined {
	const value = headers.get("retry-after");
	if (!value) return undefined;
	const seconds = Number(value);
	return Number.isFinite(seconds) ? seconds : undefined;
}

/**
 * Wrapped fetch: Venice-only, key order from the pool, replay on refusal.
 * Everything else passes straight through to the original implementation.
 */
export function createVeniceFetch(
	pool: KeyPool,
	inner: typeof fetch,
	now: () => Date = () => new Date(),
): typeof fetch {
	const wrapped: typeof fetch = async (input, init?: AffinityInit) => {
		const request = input instanceof Request ? input : undefined;
		const url = request?.url ?? String(input);
		if (!isVenice(url)) return inner(input, init);
		const { [AFFINITY]: affinity, ...options } = init ?? {};
		const original = affinity ? options : init;
		const headers = new Headers(init?.headers ?? request?.headers);
		if (affinity?.keyId) {
			// Honour the pin regardless of cooldown. If the caller already holds
			// that key, it still works even when the pool directory is unreadable.
			const bearer = headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
			if (bearer && keyId(bearer) === affinity.keyId) return inner(input, original);
			let pinned: VeniceKey | undefined;
			try {
				pinned = pool.keys().find((candidate) => keyId(candidate.key) === affinity.keyId);
			} catch {
				// Unlike stateless requests, a pin must never fall back to another key.
			}
			if (!pinned) {
				return Response.json(
					{
						error:
							"The Venice key that queued this video is unavailable. Restore that credential to collect the job.",
					},
					{ status: 409 },
				);
			}
			headers.set("authorization", `Bearer ${pinned.key}`);
			return inner(input, { ...original, headers });
		}
		// Balance and signed-URL requests must retain their own authorisation.
		if (headers.has(SOLO_HEADER)) {
			headers.delete(SOLO_HEADER);
			return inner(input, { ...original, headers });
		}
		// Non-text bodies supplied in RequestInit stay a single original attempt.
		if ((init?.body !== undefined && typeof init.body !== "string") || request?.bodyUsed) {
			return inner(input, original);
		}

		let candidates: VeniceKey[];
		try {
			candidates = pool.candidates(now());
		} catch {
			return inner(input, original);
		}
		if (candidates.length === 0) return inner(input, original);
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
		const body =
			typeof init?.body === "string" ? init.body : request?.body ? await request.text() : undefined;
		for (const [index, candidate] of candidates.entries()) {
			headers.set("authorization", `Bearer ${candidate.key}`);
			const response = await inner(url, {
				...original,
				method,
				headers: new Headers(headers),
				body: method === "GET" || method === "HEAD" ? undefined : body,
				signal: init?.signal ?? request?.signal,
			});
			const refused = FAILOVER_STATUS.has(response.status);
			if (response.ok && affinity) affinity.keyId = keyId(candidate.key);
			try {
				if (refused)
					pool.markFailure(candidate.label, response.status, retryAfterSeconds(response.headers));
				else if (response.ok) pool.markSuccess(candidate.label);
			} catch {
				// Pool bookkeeping must not hide a usable response (or a paid queue ID).
			}
			if (!refused || index === candidates.length - 1) return response;
			// Release the refused response before replay; preserve the final body.
			await response.body?.cancel().catch(() => {});
		}
		throw new Error("Venice key pool had no candidate to try");
	};
	return Object.assign(wrapped, { [AFFINITY]: true });
}

const PATCHED = Symbol.for("acb.veniceKeyPool.fetch");

/** Patch the global fetch once per process; the returned function undoes it. */
export function installVeniceFetch(pool: KeyPool): () => void {
	const current = globalThis.fetch as typeof fetch & { [PATCHED]?: boolean };
	if (current[PATCHED]) return () => {};
	const wrapped = createVeniceFetch(pool, current) as typeof fetch & { [PATCHED]?: boolean };
	wrapped[PATCHED] = true;
	globalThis.fetch = wrapped;
	return () => {
		globalThis.fetch = current;
	};
}

function when(iso: string): string {
	return new Date(iso).toLocaleString("en-AU", {
		timeZone: "Australia/Brisbane",
		day: "2-digit",
		month: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
}

/** One line per pooled key: its role now, and any refusal still in force. */
export function formatPoolStatus(pool: KeyPool, now: Date = new Date()): string[] {
	const keys = pool.keys();
	const state = pool.state();
	const active = availableKeys(keys, state, now)[0]?.label;
	return keys.map((key) => {
		const failure = state.failures[key.label];
		const role = key.label === PRIMARY_LABEL ? "primary" : "backup";
		const used = key.label === active ? " · in use" : "";
		const last =
			state.lastSuccess?.label === key.label ? ` · last used ${when(state.lastSuccess.at)}` : "";
		if (failure && isRefused(state, key.label, now)) {
			return `${key.label}: ${role}${used}${last} · refused (HTTP ${failure.status}) until ${when(failure.until)}`;
		}
		return `${key.label}: ${role}${used}${last} · available`;
	});
}
