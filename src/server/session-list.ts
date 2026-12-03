/**
 * Session discovery for `pi --mode rpc` subprocesses.
 *
 * `pi` stores sessions as JSONL files under
 *   `~/.pi/agent/sessions/--<cwd>--/<timestamp>_<sessionId>.jsonl`
 *
 * (The `pi` 0.79.x convention is `--<cwd>--` literally wrapping the
 * working directory path with `--` delimiters — NOT a sha1 hash as
 * older docs claimed. The first line of every JSONL file is a
 * `session` entry: `{"type":"session","version":3,"id":"<uuidv7>",
 * "timestamp":"<iso>","cwd":"<cwd>"}`.)
 *
 * This module:
 *   - lists sessions for a given cwd
 *   - reads back the prior transcript for a session id (used by
 *     chat.ts to send a `transcript` message to the browser before
 *     the live events start flowing on resume)
 *
 * Used by:
 *   - chat.ts — for resume's transcript replay
 *   - index.ts — for the `GET /api/sessions` and `GET /api/sessions/:id`
 *     REST endpoints
 */

import { randomUUID } from "node:crypto";
import {
	accessSync,
	appendFileSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Message } from "@earendil-works/pi-ai";
import { truncate } from "../shared/content.js";
import type { TranscriptMessage } from "../shared/protocol.js";
import { GLOBAL_PROJECT_ID, projectIdForCwd } from "./projects.js";
import { sessionDelegation } from "./session-delegations.js";
import { readPinnedSessions } from "./session-pins.js";

function isMissingFsError(err: unknown): boolean {
	return (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function readFirstLineChecked(
	path: string,
	unreadablePaths?: Set<string>,
	maxBytes = 8192,
): string | null {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(maxBytes);
		const n = readSync(fd, buf, 0, maxBytes, 0);
		const slice = buf.subarray(0, n).toString("utf8");
		const nl = slice.indexOf("\n");
		const line = (nl < 0 ? slice : slice.slice(0, nl)).trim();
		return line.length > 0 ? line : null;
	} catch (err) {
		if (!isMissingFsError(err)) unreadablePaths?.add(path);
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

/**
 * Read just the first non-empty line of a file without loading the whole
 * thing into memory. Used everywhere we only need the JSONL's `session`
 * header (id / cwd lookup) — session transcripts can be hundreds of KB to
 * megabytes, and the prior code did `readFileSync(file, 'utf8')` on every
 * file in the dir just to peek line one. Returns `null` if the file has no
 * non-empty line within the first `maxBytes` (8 KB is plenty for a
 * `session` header line). On any I/O error returns `null` (callers treat a
 * missing header as "not this session").
 */
export function readFirstLine(path: string, maxBytes = 8192): string | null {
	return readFirstLineChecked(path, undefined, maxBytes);
}

/**
 * Parse every non-empty line of a pi JSONL string into objects, skipping
 * blank and malformed lines. The `for (line of raw.split("\n")) { try {
 * JSON.parse } catch { skip } }` shape appeared ~5× across this module and
 * the search indexer; this is its single home. Callers that need the
 * first line *even if malformed*, or the raw line text (e.g. fork copying
 * pi's exact bytes), still iterate `raw.split("\n")` directly.
 */
export function parseJsonl(raw: string): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const line of raw.split("\n")) {
		const t = line.trim();
		if (!t) continue;
		try {
			out.push(JSON.parse(t) as Record<string, unknown>);
		} catch {
			/* skip malformed */
		}
	}
	return out;
}

/** Visit a JSONL file one line at a time with bounded read memory. Session
 * files can exceed 150 MiB because image blocks are persisted in pi's context;
 * readFileSync + split + JSON.parse previously pushed a single replay above
 * 500 MiB RSS. StringDecoder preserves UTF-8 characters split across chunks.
 * The visitor may return `false` to stop reading. */
function forEachJsonlLine(path: string, visitor: (line: string) => unknown): void {
	const fd = openSync(path, "r");
	const buffer = Buffer.allocUnsafe(1024 * 1024);
	const decoder = new StringDecoder("utf8");
	let pending = "";
	try {
		for (;;) {
			const bytes = readSync(fd, buffer, 0, buffer.length, null);
			if (bytes === 0) break;
			pending += decoder.write(buffer.subarray(0, bytes));
			let start = 0;
			for (;;) {
				const newline = pending.indexOf("\n", start);
				if (newline < 0) break;
				if (visitor(pending.slice(start, newline)) === false) return;
				start = newline + 1;
			}
			pending = pending.slice(start);
		}
		pending += decoder.end();
		if (pending.length > 0) visitor(pending);
	} finally {
		closeSync(fd);
	}
}

/** Pi writes top-level `type` first. Reading it without parsing the rest lets
 * summary scans count giant image messages without materialising their data. */
export function jsonlLineType(line: string): string | null {
	return line.match(/^\s*\{\s*"type"\s*:\s*"([^"]+)"/)?.[1] ?? null;
}

/** Pi's message envelope precedes its potentially huge image-bearing payload.
 * Parse only that envelope for activity time. Custom messages (including /cc)
 * put their timestamp AFTER content, so those need the complete entry. Never
 * use a nested message timestamp or metadata-only changes as chat activity. */
function activityTimeFromLine(line: string, type: string): number {
	try {
		const payload = type === "message" ? line.search(/,\s*"message"\s*:/) : -1;
		const entry = JSON.parse(payload < 0 ? line : `${line.slice(0, payload)}}`) as {
			timestamp?: unknown;
		};
		return typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
	} catch {
		return Number.NaN;
	}
}

/** Extract only the first user-visible text JSON string from a message line.
 * Avoids JSON.parse of multi-megabyte image arrays merely to derive a 60-char
 * sidebar title. Pi serialises role before content and text-block type before
 * text; fall back to later user messages when an image-only message has none. */
function firstUserTextFromLine(line: string): string | null {
	if (!/"role"\s*:\s*"user"/.test(line)) return null;
	const encoded =
		line.match(/"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*("(?:\\.|[^"\\])*")/)?.[1] ??
		line.match(/"content"\s*:\s*("(?:\\.|[^"\\])*")/)?.[1];
	if (!encoded) return null;
	try {
		const text = JSON.parse(encoded) as unknown;
		return typeof text === "string" && text.length > 0 ? text : null;
	} catch {
		return null;
	}
}

/** The prompt text of a claude-delegate `/cc` turn. pi stores it as a
 * `custom_message` (customType "claude-prompt") rather than a user message, so
 * a chat driven only through /cc has no user-role line to title it from. */
function claudePromptTextFromLine(line: string): string | null {
	if (!/"customType"\s*:\s*"claude-prompt"/.test(line)) return null;
	const encoded = line.match(/"content"\s*:\s*("(?:\\.|[^"\\])*")/)?.[1];
	if (!encoded) return null;
	try {
		const text = JSON.parse(encoded) as unknown;
		return typeof text === "string" && text.trim().length > 0 ? text : null;
	} catch {
		return null;
	}
}

/** A worker chat's status, from the delegate extension's `delegation` entries. */
export interface DelegationSummary {
	status: string;
	parentSessionId?: string;
}

function delegationFromLine(line: string): DelegationSummary | null {
	if (!/"customType"\s*:\s*"delegation"/.test(line)) return null;
	try {
		const status = (JSON.parse(line) as { data?: { status?: unknown } }).data?.status;
		return typeof status === "string" ? { status } : null;
	} catch {
		return null;
	}
}

/**
 * Default root for `pi`'s session storage. Overridable via the
 * PI_CODING_AGENT_SESSION_DIR env var (the env var `pi` itself reads).
 * Exported so the search indexer (and other readers of pi's on-disk
 * format) share one definition of where sessions live.
 */
export function defaultSessionsRoot(): string {
	return process.env.PI_CODING_AGENT_SESSION_DIR ?? `${homedir()}/.pi/agent/sessions`;
}

/**
 * The per-cwd subdirectory `pi` writes sessions into. The convention
 * in pi 0.79.x is to strip the leading "/" from the cwd, replace every
 * remaining "/" with "-", and wrap the result in "--" delimiters — so
 * `/home/user/agentchatbox` becomes `--home-user-agentchatbox--`
 * (NOT `--/home/...--`). Exported so the search indexer reuses the exact
 * same path derivation (no second copy to drift).
 */
export function sessionsDirFor(cwd: string, root: string = defaultSessionsRoot()): string {
	const stripped = cwd.startsWith("/") ? cwd.slice(1) : cwd;
	return `${root}/--${stripped.replace(/\//g, "-")}--`;
}

export interface SessionSummary {
	/** Session UUID (the `id` from the JSONL's first line). */
	id: string;
	/** CWD the session was created in. */
	cwd: string;
	/** ISO timestamp the session was created. */
	createdAt: string;
	/** Latest message/custom-message time as ISO, falling back to session creation.
	 * File mtime is only a cache key: maintenance must not reorder chats. */
	modifiedAt: string;
	/**
	 * Display title. Preference order: (1) the name the user set via
	 * `set_session_name` (pi persists this as a `session_info` line —
	 * the last one wins, so renames take effect), (2) the first user
	 * message text (or /cc prompt), truncated, (3) "(empty session)".
	 */
	title: string;
	/** Number of `message` entries in the JSONL. */
	messageCount: number;
	/** Latest status the delegate extension recorded for a worker chat. */
	delegation?: DelegationSummary;
	/** True if pinned to the top of the sidebar (from `data/pins.json`). */
	pinned?: boolean;
	/**
	 * Project id derived from this session's cwd (matched against
	 * `data/projects.json`). `"global"` for the Global project, `"other"`
	 * for orphaned sessions in a deleted project's cwd. Absent when the
	 * single-cwd `listPiSessions` is used (no project context).
	 */
	projectId?: string;
}

/**
 * List all sessions for a given cwd, newest first. Skips JSONL files
 * whose first line is malformed (defensive — `pi` should never write
 * a malformed first line, but a torn write on hard kill could).
 */
export function listPiSessions(cwd: string): SessionSummary[] {
	return finishSessions(listSessionsInCwd(cwd));
}

/**
 * mtime-keyed cache of per-file session summaries. The sidebar refresh
 * re-lists every session in every project cwd on each pin/rename/fork/
 * broadcast; without this each refresh re-read + re-parsed every JSONL
 * in full (some are MB-sized). An unchanged file is now a stat + Map
 * lookup. The cached summary excludes the derived `pinned`/`projectId`
 * fields (applied per-refresh), and we return a fresh copy so callers
 * can mutate without polluting the cache.
 */
interface CachedSessionSummary {
	mtime: number;
	size: number;
	summary: SessionSummary;
}

/**
 * A small, derived on-disk counterpart to sessionFileCache. A fresh ACB
 * process used to parse every JSONL before it could answer the first sidebar
 * request; that is several hundred MB for an established history. Persisting
 * only the already-derived summaries makes a restart's first listing a stat +
 * map lookup per file. The JSONLs remain the source of truth: any mtime/size
 * mismatch is parsed again.
 */
const sessionFileCache = new Map<string, CachedSessionSummary>();
const SESSION_SUMMARY_CACHE_VERSION = 5;
let summaryCacheLoaded = false;
let summaryCacheDirty = false;
let summaryCacheWriteTimer: ReturnType<typeof setTimeout> | null = null;

function summaryCacheFile(): string {
	return process.env.AGENTCHATBOX_SESSION_CACHE_FILE
		? resolve(process.env.AGENTCHATBOX_SESSION_CACHE_FILE)
		: join(defaultSessionsRoot(), ".agentchatbox-session-summaries.json");
}

function loadPersistentSummaryCache(): void {
	if (summaryCacheLoaded) return;
	summaryCacheLoaded = true;
	try {
		const parsed = JSON.parse(readFileSync(summaryCacheFile(), "utf8")) as {
			version?: unknown;
			entries?: Record<string, CachedSessionSummary>;
		};
		if (parsed.version !== SESSION_SUMMARY_CACHE_VERSION || !parsed.entries) return;
		for (const [file, entry] of Object.entries(parsed.entries)) {
			if (
				typeof entry?.mtime === "number" &&
				typeof entry.size === "number" &&
				entry.summary &&
				typeof entry.summary.id === "string" &&
				typeof entry.summary.cwd === "string" &&
				typeof entry.summary.createdAt === "string" &&
				typeof entry.summary.modifiedAt === "string" &&
				typeof entry.summary.title === "string" &&
				typeof entry.summary.messageCount === "number"
			) {
				sessionFileCache.set(file, entry);
			}
		}
	} catch {
		// Missing/corrupt derived cache is harmless; JSONLs will rebuild it.
	}
}

function schedulePersistentSummaryCacheWrite(): void {
	summaryCacheDirty = true;
	if (summaryCacheWriteTimer) return;
	summaryCacheWriteTimer = setTimeout(() => {
		summaryCacheWriteTimer = null;
		if (!summaryCacheDirty) return;
		summaryCacheDirty = false;
		try {
			const file = summaryCacheFile();
			const entries = Object.fromEntries(sessionFileCache);
			const temp = `${file}.${process.pid}.tmp`;
			writeFileSync(temp, JSON.stringify({ version: SESSION_SUMMARY_CACHE_VERSION, entries }));
			renameSync(temp, file);
		} catch {
			// It is a performance cache only; never make session listing fail.
		}
	}, 500);
	summaryCacheWriteTimer.unref();
}

/**
 * Parse the JSONL files for a single cwd into raw (untagged) summaries.
 * Extracted so the multi-project sidebar listing can reuse it without
 * re-implementing the parser. Returns newest-first within this cwd.
 */
function listSessionsInCwd(cwd: string, unreadablePaths?: Set<string>): SessionSummary[] {
	loadPersistentSummaryCache();
	const dir = sessionsDirFor(resolve(cwd));
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (err) {
		if (!isMissingFsError(err)) unreadablePaths?.add(dir);
		return [];
	}

	const out: SessionSummary[] = [];
	for (const name of names) {
		if (!name.endsWith(".jsonl")) continue;
		const file = join(dir, name);
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(file);
		} catch (err) {
			if (!isMissingFsError(err)) unreadablePaths?.add(file);
			continue;
		}

		// Fast path: unchanged file → reuse the cached summary (fresh copy;
		// callers add the derived pinned/projectId fields by mutation).
		const mtime = st.mtimeMs;
		const cached = sessionFileCache.get(file);
		if (cached && cached.mtime === mtime && cached.size === st.size) {
			out.push({ ...cached.summary });
			continue;
		}

		// Scan incrementally. Counting a message only needs its top-level type;
		// after finding the fallback title, giant image-bearing messages never
		// need JSON.parse during a sidebar refresh.
		let firstLine: Record<string, unknown> | null = null;
		let messageCount = 0;
		let firstUserText: string | null = null;
		let sessionName: string | null = null;
		let delegation: SessionSummary["delegation"];
		let activityTime = Number.NEGATIVE_INFINITY;
		try {
			forEachJsonlLine(file, (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				const type = jsonlLineType(trimmed);
				if (firstLine === null) {
					try {
						firstLine = JSON.parse(trimmed) as Record<string, unknown>;
					} catch {
						return;
					}
				}
				if (type === "message" || type === "custom_message") {
					const timestamp = activityTimeFromLine(trimmed, type);
					if (Number.isFinite(timestamp)) activityTime = Math.max(activityTime, timestamp);
				}
				if (type === "message") {
					messageCount++;
					if (firstUserText === null) firstUserText = firstUserTextFromLine(trimmed);
				} else if (type === "custom_message") {
					if (firstUserText === null) firstUserText = claudePromptTextFromLine(trimmed);
				} else if (type === "custom") {
					delegation = delegationFromLine(trimmed) ?? delegation;
				} else if (type === "session_info") {
					try {
						const e = JSON.parse(trimmed) as Record<string, unknown>;
						const n = e.name;
						if (typeof n === "string") sessionName = n.trim() ? n : null;
					} catch {
						/* skip malformed metadata */
					}
				}
			});
		} catch (err) {
			if (!isMissingFsError(err)) unreadablePaths?.add(file);
			continue;
		}
		// TypeScript does not model assignments performed inside the synchronous
		// visitor callback, so re-establish the post-scan union explicitly.
		const header = firstLine as Record<string, unknown> | null;
		if (header?.type !== "session") continue;

		const sessionCwd = String(header.cwd ?? "");
		// Filter to only this cwd — sessions from a different project
		// might live in a sibling directory but we also defensively
		// check the cwd field on the session line.
		if (sessionCwd !== resolve(cwd)) continue;

		const createdTime = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
		const createdAt = Number.isFinite(createdTime)
			? new Date(createdTime).toISOString()
			: st.birthtime.toISOString();
		const summary: SessionSummary = {
			id: String(header.id ?? name.replace(/\.jsonl$/, "")),
			cwd: sessionCwd,
			createdAt,
			modifiedAt: new Date(Math.max(Date.parse(createdAt), activityTime)).toISOString(),
			title: sessionName ?? (firstUserText ? truncate(firstUserText, 60) : "(empty session)"),
			messageCount,
			...(delegation ? { delegation } : {}),
		};
		sessionFileCache.set(file, { mtime, size: st.size, summary });
		schedulePersistentSummaryCacheWrite();
		out.push({ ...summary });
	}
	// NOTE: no sort here — every caller goes through finishSessions(),
	// which sorts the merged set. Sorting inside this helper would just
	// be thrown away by the per-cwd merge in listAllSessions / orphan scan.
	return out;
}

/**
 * Apply pin state + sort, shared by the single-cwd and multi-cwd listings.
 */
function finishSessions(items: SessionSummary[]): SessionSummary[] {
	// Join at read time so old workers gain their parent link without rewriting
	// transcripts or changing cwd. Never cache these fields in transcript summaries.
	for (const session of items) {
		const delegation = sessionDelegation(session.id);
		if (delegation) session.delegation = delegation;
	}
	items.sort(
		(a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || b.createdAt.localeCompare(a.createdAt),
	);

	// Apply the server-side pin set so the sidebar can float pinned
	// sessions to the top. Pin state is NOT a pi concept — it lives in
	// `data/pins.json` (see session-pins.ts).
	const pinned = readPinnedSessions();
	if (pinned.size > 0) {
		for (const s of items) {
			if (pinned.has(s.id)) s.pinned = true;
		}
	}
	return items;
}

export interface SessionScanResult {
	sessions: SessionSummary[];
	/** False when any session root, project dir, or transcript file failed a non-ENOENT read. */
	complete: boolean;
	unreadablePaths: string[];
}

/**
 * Scan sessions across many project cwds (plus orphaned cwds) and report
 * whether the filesystem scan completed without non-ENOENT read errors.
 * Callers such as semantic-search pruning rely on `complete` to tell real
 * bulk external deletions apart from transient/unreadable directory errors.
 */
export function scanAllSessions(cwds: string[]): SessionScanResult {
	const unreadablePaths = new Set<string>();
	const seen = new Set<string>();
	const all: SessionSummary[] = [];
	for (const cwd of cwds) {
		for (const s of listSessionsInCwd(cwd, unreadablePaths)) {
			if (seen.has(s.id)) continue; // dedupe across cwds (shouldn't happen, defensive)
			seen.add(s.id);
			const pid = projectIdForCwd(s.cwd);
			s.projectId = pid === GLOBAL_PROJECT_ID ? "global" : pid;
			all.push(s);
		}
	}
	// Also surface orphaned sessions: any session under a cwd that maps to
	// Global but isn't one of the known project cwds is already captured
	// above (Global's cwd is included in `cwds`). Sessions in a deleted
	// project's cwd won't be in `cwds`, so we scan all session dirs under
	// the sessions root and tag unknown cwds as "other".
	for (const s of listOrphanedSessions(cwds, unreadablePaths)) {
		if (seen.has(s.id)) continue;
		seen.add(s.id);
		s.projectId = "other";
		all.push(s);
	}
	const unreadable = [...unreadablePaths];
	return {
		sessions: finishSessions(all),
		complete: unreadable.length === 0,
		unreadablePaths: unreadable,
	};
}

/**
 * List sessions across many project cwds, tagging each with its derived
 * `projectId`. Used by the sidebar so the folder view shows every
 * project's sessions in one pass. Sessions whose cwd matches no known
 * project (a deleted project's orphans) get `projectId: "other"`.
 */
export function listAllSessions(cwds: string[]): SessionSummary[] {
	return scanAllSessions(cwds).sessions;
}

/**
 * Scan every session dir under the sessions root whose cwd is NOT in
 * `knownCwds` (a deleted project's leftover sessions). Returns raw
 * summaries; the caller tags them `projectId: "other"`.
 *
 * The expensive part — `readdirSync(root)` + a per-dir `readdirSync` +
 * `readFirstLine` to recover each cwd — is memoized in `orphanCwdCache`,
 * keyed by the root directory's mtime. That mtime changes only when a
 * new session-cwd DIRECTORY appears (pi run in a new folder); new session
 * FILES inside an existing orphan-cwd dir don't change it, and those are
 * picked up by `listSessionsInCwd`'s own per-file mtime cache. Without
 * this, every sidebar refresh (pin/rename/fork/list → broadcastSessions →
 * listAllSessions) re-discovered every orphan cwd by reading first lines
 * across the whole sessions root.
 */
function listOrphanedSessions(
	knownCwds: string[],
	unreadablePaths?: Set<string>,
): SessionSummary[] {
	const known = new Set(knownCwds.map((c) => resolve(c)));
	const out: SessionSummary[] = [];
	for (const cwd of discoverOrphanCwds(unreadablePaths)) {
		if (known.has(resolve(cwd))) continue; // belongs to a live project
		for (const s of listSessionsInCwd(cwd, unreadablePaths)) out.push(s);
	}
	return out;
}

/**
 * Memoized set of every cwd that has sessions on disk, derived by peeking
 * at one first-line per session dir under the root. Invalidated when the
 * root's mtime changes (a new cwd dir appears) — see listOrphanedSessions.
 * pi can create a dir before its first JSONL, which does not touch the
 * root's mtime, so dirs without a readable session yet are re-checked on
 * every call until one appears.
 */
let orphanCwdCache: { rootMtime: number; cwds: string[]; unresolved: string[] } | null = null;

/** The cwd recorded in the first valid `session` line of a session dir. */
function cwdOfSessionDir(dir: string, unreadablePaths?: Set<string>): string | null {
	let entries: string[];
	try {
		if (!statSync(dir).isDirectory()) return null;
		entries = readdirSync(dir);
	} catch (err) {
		if (!isMissingFsError(err)) unreadablePaths?.add(dir);
		return null;
	}
	for (const file of entries) {
		if (!file.endsWith(".jsonl")) continue;
		const firstLine = readFirstLineChecked(join(dir, file), unreadablePaths);
		if (!firstLine) continue;
		try {
			const parsed = JSON.parse(firstLine) as Record<string, unknown>;
			// All files in a `--<cwd>--` dir share this cwd.
			if (parsed?.type === "session" && parsed.cwd) return String(parsed.cwd);
		} catch {}
	}
	return null;
}

function discoverOrphanCwds(unreadablePaths?: Set<string>): string[] {
	const root = defaultSessionsRoot();
	let mtime = 0;
	try {
		mtime = statSync(root).mtimeMs;
	} catch (err) {
		if (!isMissingFsError(err)) unreadablePaths?.add(root);
		return [];
	}
	// `statSync(root)` can succeed on a chmod-000 directory; verify read+traverse
	// access before trusting a warm cache entry.
	try {
		accessSync(root, fsConstants.R_OK | fsConstants.X_OK);
	} catch (err) {
		if (!isMissingFsError(err)) unreadablePaths?.add(root);
		return [];
	}
	if (orphanCwdCache && orphanCwdCache.rootMtime === mtime) {
		const cache = orphanCwdCache;
		cache.unresolved = cache.unresolved.filter((dir) => {
			const cwd = cwdOfSessionDir(dir, unreadablePaths);
			if (cwd && !cache.cwds.includes(cwd)) cache.cwds = [...cache.cwds, cwd];
			return !cwd;
		});
		return cache.cwds;
	}
	let names: string[];
	try {
		names = readdirSync(root);
	} catch (err) {
		if (!isMissingFsError(err)) unreadablePaths?.add(root);
		return [];
	}
	const cwds = new Set<string>();
	const unresolved: string[] = [];
	for (const name of names) {
		const dir = join(root, name);
		const cwd = cwdOfSessionDir(dir, unreadablePaths);
		if (cwd) {
			cwds.add(cwd);
			continue;
		}
		try {
			if (statSync(dir).isDirectory()) unresolved.push(dir);
		} catch (err) {
			if (!isMissingFsError(err)) unreadablePaths?.add(dir);
		}
	}
	orphanCwdCache = { rootMtime: mtime, cwds: [...cwds], unresolved };
	return orphanCwdCache.cwds;
}

/**
 * Lazily-built index of every session id → its recorded cwd, scanned
 * once across the whole sessions root. findSessionCwd uses it so an
 * orphaned / deleted-project session resume is an O(1) lookup instead
 * of a full filesystem scan every time. Rebuilt on a miss (a brand-new
 * session file pi just wrote may not be in the stale index yet) and
 * invalidated whenever this module writes a new session file (fork).
 */
let cwdIndex: Map<string, string> | null = null;

function buildCwdIndex(): Map<string, string> {
	const idx = new Map<string, string>();
	const root = defaultSessionsRoot();
	if (!existsSync(root)) return idx;
	for (const subdir of readdirSync(root)) {
		const dir = join(root, subdir);
		try {
			if (!statSync(dir).isDirectory()) continue;
		} catch {
			continue;
		}
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".jsonl")) continue;
			const firstLine = readFirstLine(join(dir, name));
			if (!firstLine) continue;
			try {
				const parsed = JSON.parse(firstLine) as Record<string, unknown>;
				if (parsed?.type === "session" && parsed.id) {
					idx.set(String(parsed.id), String(parsed.cwd ?? ""));
				}
			} catch {}
		}
	}
	return idx;
}

/**
 * Find which cwd (among the known project cwds) a session id lives in.
 * Used on resume/reconnect to spawn `pi` in the correct project folder.
 * Checks known project cwds first (fast; the common case), then a cached
 * root-wide id→cwd index, rebuilding it on a miss in case pi just wrote
 * a new session file. Returns the absolute cwd, or null if not found.
 */
export function findSessionCwd(sessionId: string, knownCwds: string[]): string | null {
	const checked = new Set<string>();
	for (const cwd of knownCwds) {
		const ac = resolve(cwd);
		if (checked.has(ac)) continue;
		checked.add(ac);
		if (findPiSessionFile(ac, sessionId)) return ac;
	}
	if (cwdIndex === null) cwdIndex = buildCwdIndex();
	let cwd = cwdIndex.get(sessionId);
	if (cwd === undefined) {
		// Miss → a new session file may have appeared since the index was
		// built. Rebuild once and look again.
		cwdIndex = buildCwdIndex();
		cwd = cwdIndex.get(sessionId);
	}
	return cwd || null;
}

/** Session ids are immutable, but external Pi edits can replace or move their files. */
const sessionPathCache = new Map<string, Map<string, string>>();

function sessionIdOfFile(file: string): string | null {
	const firstLine = readFirstLine(file);
	if (!firstLine) return null;
	try {
		const parsed = JSON.parse(firstLine) as Record<string, unknown>;
		return parsed?.type === "session" ? String(parsed.id) : null;
	} catch {
		return null;
	}
}

/**
 * Find the JSONL file for a session id under the cwd's session dir.
 * Index the directory once instead of scanning it for every conversation in a
 * search sweep. Validate a cached hit's header so deletions/replacements cannot
 * return the wrong session; rebuild on a miss to discover new or moved files.
 */
export function findPiSessionFile(cwd: string, sessionId: string): string | null {
	const dir = sessionsDirFor(resolve(cwd));
	const cached = sessionPathCache.get(dir)?.get(sessionId);
	if (cached && sessionIdOfFile(cached) === sessionId) return cached;
	if (!existsSync(dir)) {
		sessionPathCache.delete(dir);
		return null;
	}
	const paths = new Map<string, string>();
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".jsonl")) continue;
		const file = join(dir, name);
		const id = sessionIdOfFile(file);
		if (id !== null && !paths.has(id)) paths.set(id, file);
	}
	sessionPathCache.set(dir, paths);
	return paths.get(sessionId) ?? null;
}

/**
 * Rename an INACTIVE Pi session. The caller must first ensure no Pi child
 * owns this id: a live owner has an in-memory leaf and must handle its own
 * `set_session_name` RPC. Pi's last entry is its current leaf; link the new
 * info entry to it instead of appending an unparented root.
 *
 * Refuse unknown, malformed, legacy or exceptionally large final entries
 * rather than guessing at their leaf. A caller can open such a session and
 * ask Pi to rename it. The bounded tail avoids parsing large image transcripts.
 */
export function setPiSessionName(cwd: string, sessionId: string, name: string): boolean {
	const file = findPiSessionFile(cwd, sessionId);
	if (!file) return false;
	const headerLine = readFirstLine(file);
	let header: Record<string, unknown>;
	try {
		header = headerLine ? (JSON.parse(headerLine) as Record<string, unknown>) : {};
	} catch {
		return false;
	}
	if (header.type !== "session" || header.id !== sessionId || header.version !== 3) return false;

	const fd = openSync(file, "r");
	let tail: Buffer;
	let startsAt: number;
	let snapshot: ReturnType<typeof fstatSync>;
	try {
		snapshot = fstatSync(fd);
		const size = snapshot.size;
		const length = Math.min(size, 1024 * 1024);
		startsAt = size - length;
		tail = Buffer.alloc(length);
		if (readSync(fd, tail, 0, length, startsAt) !== length) return false;
	} finally {
		closeSync(fd);
	}
	const trimmed = tail.toString("utf8").trimEnd();
	const newline = trimmed.lastIndexOf("\n");
	if (!trimmed || (newline < 0 && startsAt > 0)) return false;
	let last: Record<string, unknown>;
	try {
		last = JSON.parse(trimmed.slice(newline + 1)) as Record<string, unknown>;
	} catch {
		return false;
	}
	let parentId: string | null = null;
	if (last.type === "session" && last.id !== sessionId) return false;
	if (last.type !== "session") {
		if (
			typeof last.id !== "string" ||
			!last.id ||
			(last.parentId !== null && typeof last.parentId !== "string") ||
			typeof last.timestamp !== "string"
		)
			return false;
		parentId = last.id;
	}
	const current = statSync(file);
	if (
		current.dev !== snapshot.dev ||
		current.ino !== snapshot.ino ||
		current.size !== snapshot.size ||
		current.mtimeMs !== snapshot.mtimeMs
	)
		return false;
	const separator = tail.length > 0 && tail[tail.length - 1] !== 0x0a ? "\n" : "";
	const line = `${separator}${JSON.stringify({
		type: "session_info",
		id: randomUUID(),
		parentId,
		timestamp: new Date().toISOString(),
		name: name.replace(/[\r\n]+/g, " ").trim(),
	})}\n`;
	appendFileSync(file, line);
	// Invalidate the per-file summary cache for THIS file. The cache is
	// keyed by mtime, but `appendFileSync` racing a prior write inside the
	// same mtime tick leaves `statSync().mtimeMs` unchanged — the cache
	// then serves the stale pre-rename summary (the title showed the old
	// name, and listAllSessions/broadcastSessions hid the rename). Same-
	// process mutations own their invalidation explicitly; callers reading
	// externally-written files still get the mtime fast path.
	sessionFileCache.delete(file);
	return true;
}

/**
 * Delete a session by removing its JSONL file from disk. Symmetric with
 * `setPiSessionName` / `forkPiSession`: it operates on pi's own
 * persistence format directly (no pi subprocess involvement), so the
 * deletion is immediately visible to every device via the next
 * broadcastSessions. Returns true if the file was removed, false if the
 * session couldn't be found (already deleted, or never existed).
 *
 * This does NOT touch any live `pi` child still bound to that session id
 * — that's the caller's concern (see chat.ts's deleteSession handler).
 * The caller also clears any pin for the id so `data/pins.json` doesn't
 * accumulate dead entries. Invalidates the per-file summary cache and the
 * root-wide id→cwd index so the next list/resume doesn't surface a ghost
 * session.
 */
export function deletePiSession(cwd: string, sessionId: string): boolean {
	const file = findPiSessionFile(cwd, sessionId);
	if (!file) return false;
	try {
		unlinkSync(file);
	} catch {
		return false;
	}
	// Drop the cached summary (mtime key is meaningless for a deleted file)
	// and force the id→cwd index to rebuild on the next miss, so the deleted
	// session isn't resurrected by a stale lookup.
	sessionFileCache.delete(file);
	cwdIndex = null;
	return true;
}
/**
 * Outcome of `movePiSession`. Discriminated so chat.ts can pick a precise
 * user-facing message instead of one generic failure string.
 */
export type MoveSessionResult = "moved" | "not-found" | "same-project" | "conflict" | "failed";

/**
 * Move a session's JSONL into another project's session directory — this is
 * what makes the sidebar row appear under that project folder.
 *
 * A session's project membership is DERIVED from its recorded cwd (see
 * projects.ts), and pi stores sessions under
 * `--<cwd>--/<stamp>_<id>.jsonl`, so "moving" a conversation between
 * projects is two filesystem facts kept in sync:
 *
 *   1. the `session` header's `cwd` is rewritten to the target project,
 *   2. the file itself lives in that cwd's session directory.
 *
 * Both must change together: pi's `--session <id>` resume computes the
 * session directory from the cwd it was given, and re-reads the header's
 * cwd (via `metadataFromLegacyV3Header`) as the session's cwd. Rewriting
 * only one would either hide the session or leave it running in the old
 * folder (with the wrong AGENTS.md).
 *
 * The filename is preserved (pi resolves sessions by the header `id`, and
 * the `<stamp>_<id>.jsonl` suffix is only used when *creating* a session),
 * so no other file can collide unless the same id already exists in two
 * cwds — reported as `"conflict"` rather than overwritten.
 *
 * Ordering guarantees the transcript is never lost: the rewritten copy is
 * written to a temp file in the target dir and atomically renamed into
 * place, and the source is only unlinked after that succeeded. If the
 * unlink fails the copy is rolled back and the caller gets `"failed"`.
 *
 * The caller (chat.ts) must stop any live `pi` child bound to this session
 * BEFORE calling this: pi appends its JSONL by path, so a still-running
 * child would either re-create the old file on its next write or flush into
 * the moved path.
 */
export function movePiSession(
	fromCwd: string,
	sessionId: string,
	toCwd: string,
): MoveSessionResult {
	const from = resolve(fromCwd);
	const to = resolve(toCwd);
	if (from === to) return "same-project";

	const file = findPiSessionFile(from, sessionId);
	if (!file) return "not-found";

	// The `session` header is always the first line. Rewrite ONLY that line;
	// every byte after it is copied verbatim so pi's append-only entry tree
	// (parentIds, labels, session_info renames) survives untouched. Streaming
	// the tail keeps a 150 MiB transcript out of memory.
	const targetDir = sessionsDirFor(to);
	const targetFile = join(targetDir, basename(file));
	let source: number | undefined;
	let header: Record<string, unknown>;
	let tailStart: number;
	let headerHasNewline: boolean;
	try {
		source = openSync(file, "r");
		const head = Buffer.alloc(65536);
		const n = readSync(source, head, 0, head.length, 0);
		const newline = head.subarray(0, n).indexOf(0x0a);
		headerHasNewline = newline >= 0;
		tailStart = headerHasNewline ? newline + 1 : n;
		header = JSON.parse(
			head
				.subarray(0, newline < 0 ? n : newline)
				.toString("utf8")
				.trim(),
		);
		// A different id in the header means findPiSessionFile matched
		// a file this session doesn't own — never rewrite that one.
		if (header?.type !== "session" || String(header.id) !== sessionId) {
			closeSync(source);
			return "failed";
		}
	} catch {
		if (source !== undefined) closeSync(source);
		return "failed";
	}
	if (existsSync(targetFile)) {
		closeSync(source);
		return "conflict";
	}

	const temp = `${targetFile}.${process.pid}.tmp`;
	try {
		mkdirSync(targetDir, { recursive: true });
		const out = openSync(temp, "w");
		try {
			const newHeader = JSON.stringify({ ...header, cwd: to });
			// A header-only file has no newline after it; keep it that way.
			writeSync(out, headerHasNewline ? `${newHeader}\n` : newHeader);
			const chunk = Buffer.allocUnsafe(1024 * 1024);
			let position = tailStart;
			for (;;) {
				const read = readSync(source, chunk, 0, chunk.length, position);
				if (read === 0) break;
				writeSync(out, chunk, 0, read);
				position += read;
			}
		} finally {
			closeSync(out);
		}
		renameSync(temp, targetFile);
	} catch {
		try {
			unlinkSync(temp);
		} catch {
			/* ignore */
		}
		return "failed";
	} finally {
		closeSync(source);
	}

	try {
		unlinkSync(file);
	} catch {
		// Keep exactly one copy of the transcript: undo the target write.
		try {
			unlinkSync(targetFile);
		} catch {
			/* ignore */
		}
		return "failed";
	}

	// Drop both paths from the mtime-keyed summary cache (the target path has
	// no entry yet, but a same-named file earlier in its life might have) and
	// invalidate the root-wide id→cwd index + orphan-cwd scan so the session's
	// new cwd is authoritative on the next listing/resume.
	sessionFileCache.delete(file);
	sessionFileCache.delete(targetFile);
	cwdIndex = null;
	orphanCwdCache = null;
	return "moved";
}

/**
 * Build the browser's lightweight rendering projection without changing pi's
 * on-disk JSONL or the context pi resumes from.
 *
 * Binary image blocks are never consumed by projectTranscript() — visible
 * attachments already have their filename/URL in the accompanying text — so
 * replaying their base64 only makes the WebSocket frame enormous. Tool-result
 * `details` are likewise agent-internal; image tools can persist the provider's
 * complete response there, including another multi-megabyte base64 copy.
 * Omitting both prevents large image-heavy sessions from crossing the socket
 * high-water mark and entering a reconnect/replay loop.
 */
export function browserReplayMessage(message: Message): Message {
	const candidate = message as unknown as {
		role?: unknown;
		content?: unknown;
		details?: unknown;
	};
	const original = message as unknown as Record<string, unknown>;
	let changed = false;
	let replayContent: unknown = candidate.content;

	if (Array.isArray(candidate.content)) {
		const filtered = candidate.content.filter(
			(block) =>
				!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image",
		);
		replayContent = filtered;
		changed = filtered.length !== candidate.content.length;
	}

	const stripToolDetails = candidate.role === "toolResult" && "details" in original;
	if (!changed && !stripToolDetails) return message;

	const replay: Record<string, unknown> = {
		...original,
		...(changed ? { content: replayContent } : {}),
	};
	if (stripToolDetails) delete replay.details;
	return replay as unknown as Message;
}

/**
 * Read the browser-safe message transcript for a session. Used by chat.ts to
 * send a `transcript` server message on resume, so the user sees the prior
 * conversation before live events arrive. pi itself resumes from the original
 * JSONL; this projection affects transport/rendering only.
 *
 * Returns an array of SDK-shape messages (`UserMessage | AssistantMessage |
 * ToolResultMessage`). The renderer can hand these straight to its existing
 * message-node projection.
 */
export function readPiSessionMessages(cwd: string, sessionId: string): TranscriptMessage[] {
	// Locate the JSONL via the shared first-line header check, then read
	// just that one file (previously this rescanned the dir itself).
	const file = findPiSessionFile(cwd, sessionId);
	if (!file) return [];

	// Retain physical order (and therefore fork ordinals and pre-compaction
	// history), but identify entries outside Pi's current parent chain. Keep
	// only the small id/parent graph plus browser-safe messages in memory.
	const messages: TranscriptMessage[] = [];
	const parents = new Map<string, string | null>();
	let lastId: string | null = null;
	let invalidGraph = false;
	forEachJsonlLine(file, (line) => {
		const type = jsonlLineType(line);
		if (!type) {
			if (line.trim()) invalidGraph = true;
			return;
		}
		if (type === "session") return;
		// Unknown extension metadata can contain huge binary payloads. If it
		// cannot be inspected cheaply, warn rather than guess at the branch.
		if (type !== "message" && type !== "custom_message" && line.length > 1024 * 1024) {
			invalidGraph = true;
			return;
		}
		let e: Record<string, unknown>;
		try {
			e = JSON.parse(line) as Record<string, unknown>;
		} catch {
			invalidGraph = true;
			return;
		}
		const id = typeof e.id === "string" && e.id ? e.id : null;
		const parent = e.parentId;
		if (!id || (parent !== null && typeof parent !== "string") || parents.has(id)) {
			invalidGraph = true;
		} else {
			parents.set(id, parent as string | null);
			lastId = id;
		}
		if (type === "message" && e.message) {
			messages.push({
				...browserReplayMessage(e.message as Message),
				...(id ? { _acbEntryId: id } : {}),
			});
		} else if (type === "custom_message") {
			// Pi stores the posting time on the entry; live events use epoch milliseconds.
			const timestamp = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
			messages.push({
				role: "custom",
				customType: e.customType,
				content: e.content,
				details: e.details,
				timestamp: Number.isFinite(timestamp) ? timestamp : undefined,
				...(id ? { _acbEntryId: id } : {}),
			} as unknown as TranscriptMessage);
		}
	});
	const active = new Set<string>();
	// `lastId` is assigned by the line callback; TypeScript cannot see that.
	let cursor: string | null = lastId as string | null;
	while (!invalidGraph && cursor !== null) {
		if (active.has(cursor) || !parents.has(cursor)) {
			invalidGraph = true;
			break;
		}
		active.add(cursor);
		cursor = parents.get(cursor) ?? null;
	}
	if (invalidGraph) {
		return [
			{
				role: "custom",
				customType: "acb-history-warning",
				content:
					"History branches could not be verified; the visible transcript may differ from Pi's context.",
			} as unknown as Message,
			...messages,
		];
	}
	return messages.map((message) =>
		message._acbEntryId && !active.has(message._acbEntryId)
			? { ...message, _acbInactiveBranch: true }
			: message,
	);
}

/**
 * Fork (branch) a session: copy the source session's JSONL into a
 * brand-new session file (fresh id + timestamp, same cwd), keeping
 * only the first `messageCount` `type:"message"` entries plus the
 * metadata lines (session_info, model_change, thinking_level_change)
 * that fall within that prefix. The source file is never modified.
 *
 * This is pi's own persistence format — pi writes the identical lines
 * itself, and on `pi --session <newId>` it scans the session dir for a
 * file whose first-line `session.id` matches and replays the copied
 * transcript as prior context. So a fork is just a truncated copy of
 * the JSONL; the forked chat opens with the conversation up to the
 * fork point and continues from there.
 *
 * Returns the new session id, or null if the source session file
 * couldn't be found. `messageCount` is clamped to [0, total]; a 0 or
 * negative count forks an empty session (just the header).
 */
export function forkPiSession(
	cwd: string,
	sourceSessionId: string,
	messageCount: number,
): string | null {
	const file = findPiSessionFile(cwd, sourceSessionId);
	if (!file) return null;

	// Recover the source `session` header (always the first line) so we can
	// preserve its cwd + version, then rewrite id + timestamp for the fork.
	const headerLine = readFirstLine(file);
	let header: Record<string, unknown> | null = null;
	try {
		const parsed = headerLine ? (JSON.parse(headerLine) as Record<string, unknown>) : null;
		if (parsed?.type === "session") header = parsed;
	} catch {
		/* not a session file */
	}
	if (!header) return null;

	const newId = randomUUID();
	const now = new Date();
	const newHeader = {
		type: "session",
		version: header.version,
		id: newId,
		timestamp: now.toISOString(),
		cwd: header.cwd,
	};

	const dir = sessionsDirFor(String(header.cwd ?? resolve(cwd)));
	// Match pi's filename convention
	// `<isoTimestamp-with-colons-as-dashes>_<sessionId>.jsonl` so the
	// session dir stays uniform (cosmetic — pi finds files by the
	// first-line id, not the name).
	const stamp = now.toISOString().replace(/:/g, "-");
	const newFile = join(dir, `${stamp}_${newId}.jsonl`);
	const temp = `${newFile}.${process.pid}.tmp`;

	// Stream the copy: transcripts reach 150 MiB, so never hold one in memory.
	// Include a worker report immediately following the cutoff message: it is
	// displayed as that turn's answer, but stored as a custom_message.
	const count = Math.max(0, Math.floor(messageCount));
	const out = openSync(temp, "w");
	try {
		writeSync(out, `${JSON.stringify(newHeader)}\n`);
		let copied = 0;
		if (count > 0) {
			forEachJsonlLine(file, (line) => {
				const t = line.trim();
				if (!t) return;
				let type = jsonlLineType(t);
				if (type === null) {
					try {
						type = String((JSON.parse(t) as Record<string, unknown>).type);
					} catch {
						return; // skip malformed
					}
				}
				if (type === "session") return; // drop the original header
				if (copied >= count) {
					if (type !== "custom_message") return false;
					try {
						const note = JSON.parse(t);
						if (note.customType !== "note" || note.details?.source !== "delegate-telegram")
							return false;
					} catch {
						return false;
					}
				}
				writeSync(out, `${t}\n`);
				if (type === "message") copied++;
				return true;
			});
		}
	} catch (error) {
		closeSync(out);
		try {
			unlinkSync(temp);
		} catch {
			/* ignore */
		}
		throw error;
	}
	closeSync(out);
	renameSync(temp, newFile);
	// A new session file exists now — drop the id→cwd index so the next
	// resume finds this fork without waiting for a miss-triggered rebuild.
	cwdIndex = null;
	return newId;
}
