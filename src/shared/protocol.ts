/**
 * Shared types between client and server.
 *
 * The client (in the browser) talks to the server (Node) using these shapes.
 *
 * Transport: a single WebSocket at `/api/chat` — the client sends prompts,
 * the server forwards every `pi --mode rpc` event as JSON.
 *
 * The `/api/chat` WS protocol is a thin envelope around the upstream
 * `pi --mode rpc` protocol (see /usr/lib/node_modules/@earendil-works/
 * pi-coding-agent/docs/rpc.md). Every line of `pi`'s stdout is forwarded
 * to the browser as `{type: "event", event: <line>}` — the same
 * `pi` event the TUI would see, unchanged.
 */

import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";

// ---------------------------------------------------------------------------
// Projects (selectable workspaces, each with its own AGENTS.md + cwd)
// ---------------------------------------------------------------------------
//
// A Project is a named workspace whose folder is the `cwd` passed to
// `pi --mode rpc`. Its instructions live in `<cwd>/AGENTS.md`, which pi
// auto-loads — so a Project is literally "a folder pi already understands".
// Session→Project membership is derived from cwd, never stored.

/** A project summary sent to the client (mirrors `ProjectRecord` in src/server/projects.ts). */
export interface ProjectSummary {
	id: string;
	name: string;
	icon: string;
	cwd: string;
	builtin?: boolean;
	defaultModelId?: string | null;
	defaultProvider?: string | null;
	defaultThinkingLevel?: ThinkingLevel | null;
}

/** Multipart upload response. */
export interface UploadResponse {
	id: string;
	filename: string;
	mimeType: string;
	size: number;
	/** Public URL the browser can use to download or preview the file. */
	url: string;
}

/** Transcription response. */
export interface TranscribeResponse {
	text: string;
}

// ---------------------------------------------------------------------------
// WebSocket protocol for /api/chat
// ---------------------------------------------------------------------------
//
// Wire format: one JSON object per message. No envelopes.
//
// Handshake: the client must send `{type:"init",...}` as its FIRST message
// after the WS opens. The server uses it to spawn a `pi --mode rpc` child
// with the right provider, model, thinking level, and (optionally) resume
// a session by id. After the init, the server sends `{type:"ready"}` so
// the client knows the child is up; from then on, pi events flow as
// `{type:"event", event: <line>}`.
//
// Server → client:
//   { type: "ready", modelId, provider, thinkingLevel, sessionId? }
//       after the child is spawned and we've gotten its first `session`
//       line. Lets the client know the model/thinking it should display.
//   { type: "event", event: <piRpcLine> }
//       every parsed NDJSON line from `pi`'s stdout, verbatim.
//   { type: "sessions", sessions: SessionSummary[] }
//       response to client.listSessions()
//   { type: "transcript", sessionId, messages: Message[] }
//       on resume: the prior transcript replayed before live events flow
//   { type: "error", message }
//
// Note: there is no separate "sessionResumed" message. newSession /
// resumeSession respawn the `pi` child, which re-emits `ready` (and
// `transcript` for resume) — the client reacts to those.
//       unrecoverable error (child spawn failed, etc.)
//   { type: "ping" }
//       heartbeat sent every ~20s. The client uses it to detect
//       dead connections (e.g. Android killing the WS when the tab
//       is backgrounded) — if no message arrives for ~40s the client
//       treats the socket as wedged and reconnects.
//
// Client → server:
//   { type: "init", provider, modelId, thinkingLevel, sessionId? }
//       FIRST message after open. Spawns the `pi` child.
//   { type: "prompt", text, images?, streamingBehavior? }
//       send a user prompt (with optional images). Translated to the
//       `pi` `prompt` RPC command; with streamingBehavior "steer", pi
//       itself starts a run when idle or queues a steer mid-run.
//   { type: "abort" }
//       abort the current run. Translated to `pi` `abort`.
//   { type: "compact", customInstructions? }
//       compact the context now (summarize older turns). Translated
//       to the `pi` `compact` RPC; pi aborts any in-flight run first,
//       streams compaction_start/end events, then settles idle.
//   { type: "setModel", modelId, provider }
//       in-process model switch. Translated to `pi` `set_model`.
//   { type: "setThinking", level }
//       in-process thinking level change. Translated to `pi`
//       `set_thinking_level`.
//   { type: "listSessions" }
//       request the list of saved sessions (server reads the JSONL
//       directory; replies with `{type:"sessions",...}`).
//   { type: "resumeSession", sessionId }
//       kill current child, spawn `pi --session <id>`, replay
//       transcript, then forward live events. The new child emits a
//       fresh `ready` (and a `transcript` replay) the client reacts to.
//   { type: "newSession" }
//       kill current child, spawn a fresh one (no --session). The new
//       child emits a fresh `ready` the client reacts to.
//   { type: "renameSession", name }
//       Translated to `pi` `set_session_name`.
//   { type: "moveSession", sessionId, projectId }
//       re-file an existing conversation under another project folder
//       (the sidebar's folder button). The server stops any live child,
//       relocates + rewrites the session JSONL, then continues the chat
//       in the target project's cwd.
//
import type { ThinkingLevel } from "./thinking.js";

export type { ThinkingLevel };

/** Image attached to a user prompt. New clients reference the file they
 * already uploaded over HTTP, keeping multi-megabyte base64 out of the browser
 * WebSocket frame. The legacy inline shape remains accepted across rolling
 * deploys so an already-open tab can reconnect safely after a server restart. */
export type PromptImage =
	| {
			/** Same-origin upload URL returned by POST /api/upload. */
			url: string;
			data?: never;
			mimeType?: never;
	  }
	| {
			/** Legacy base64-encoded image bytes (no data: URL prefix). */
			data: string;
			/** MIME type, e.g. "image/jpeg", "image/png". */
			mimeType: string;
			url?: never;
	  };

/**
 * A summary of a `pi` session for the `/sessions` picker. Mirrors the
 * shape of `SessionSummary` in `src/server/session-list.ts`. The two
 * are kept in lockstep because the server's REST endpoint returns the
 * same JSON the WS `sessions` message returns.
 */
export interface SessionSummary {
	id: string;
	cwd: string;
	createdAt: string;
	modifiedAt: string;
	title: string;
	messageCount: number;
	/**
	 * Set on chats started by the delegate extension: the worker's latest
	 * status ("working" | "waiting" | "needs_input" | "done" | "failed" | "stopped").
	 */
	delegation?: {
		status: string;
		/** Display ancestry only; never changes the worker's cwd/project. */
		parentSessionId?: string;
	};
	/**
	 * True if the user pinned this session to the top of the sidebar.
	 * Pin state is stored server-side in `data/pins.json` (NOT in pi's
	 * session JSONL — pi has no pin concept), so it syncs across devices.
	 * `title`, by contrast, comes from pi's `set_session_name` /
	 * `session_info` line and is inherently cross-device.
	 */
	pinned?: boolean;
	/**
	 * The project this session belongs to, derived from its cwd
	 * (matched against the project list server-side). `"global"` when
	 * the cwd is config.piCwd; absent/"other" only if the cwd matches
	 * no known project (a deleted project's orphaned sessions).
	 */
	projectId?: string;
}

/** One-shot RPC UI pulses carrying persisted Pi entry IDs, not status labels. */
export const ASSISTANT_ENTRY_STATUS_KEY = "assistant-entry";
export const WORKER_REPORT_ENTRY_STATUS_KEY = "worker-report-entry";

/** Pi's ID on a replayed session entry, added by the transport, not the model. */
export type TranscriptMessage = Message & { _acbEntryId?: string; _acbInactiveBranch?: boolean };

/** A replayed prior transcript, read back from Pi's session JSONL. */
export interface TranscriptPayload {
	sessionId: string;
	messages: TranscriptMessage[];
}

/**
 * Source metadata for a pi command/skill/prompt, mirroring pi's
 * `get_commands` RPC `sourceInfo`. Tells us WHERE a resource was loaded
 * from so the UI can group commands by the extension that owns them
 * and distinguish package-provided skills from loose user-level ones.
 */
export interface PiCommandSourceInfo {
	/** Absolute file path to the resource (extension .ts, SKILL.md, prompt .md). */
	path?: string;
	/**
	 * Package/source identifier exactly as pi reports it, e.g.
	 * `npm:pi-web-access`, `../../pi-venice-image`, or `auto` for
	 * loose user-level resources (top-level skills).
	 */
	source?: string;
	/** `"user"` or `"project"` scope. */
	scope?: string;
	/** `"package"` (from an installed package) or `"top-level"` (loose file). */
	origin?: string;
	/** Directory the resource was loaded from. */
	baseDir?: string;
}

/**
 * One entry from pi's `get_commands` RPC — a slash command, prompt
 * template, or skill that pi has loaded for the current session's cwd.
 * This is the authoritative, always-accurate source of "what's loaded"
 * (per-project), replacing the old heuristic that parsed `pi list` text
 * + scanned the filesystem.
 */
export interface PiCommand {
	/** Command name. Skills are prefixed `skill:` by pi. */
	name: string;
	/** Human-readable description (optional for extension commands). */
	description?: string;
	/** What kind of command this is. */
	source: "extension" | "prompt" | "skill";
	/** Where it was loaded from. */
	sourceInfo?: PiCommandSourceInfo;
}

/** Context-window fill for the active model. Mirrors pi's `ContextUsage`
 * (see @earendil-works/pi-coding-agent). `tokens`/`percent` are null when
 * the count is unknown — e.g. right after an auto-compaction, before the
 * next LLM response settles the post-compaction context size. */
export interface ContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export type CompactionProgress = {
	phase: "history" | "turn";
	processedBytes: number;
	totalBytes: number;
};

export type ActiveCompaction = {
	reason: "manual" | "threshold" | "overflow";
	startedAt: number;
	progress?: CompactionProgress;
};

/** Server → client. */
export type ServerMessage =
	| {
			type: "ready";
			modelId: string;
			provider: string;
			thinkingLevel: ThinkingLevel;
			sessionId?: string;
			/**
			 * Whether pi is mid-run (between agent_start and agent_end),
			 * reported by the server from the events it already observes as
			 * a transport pipe. Lets a freshly-loaded tab (hard refresh,
			 * which wipes the browser's local isStreaming) recover the
			 * correct state so the Stop button stays visible/correct.
			 */
			isStreaming?: boolean;
			compaction?: ActiveCompaction | null;
	  }
	| { type: "event"; event: Record<string, unknown> }
	| { type: "sessions"; sessions: SessionSummary[] }
	| { type: "transcript"; sessionId: string; messages: Message[] }
	| { type: "projects"; projects: ProjectSummary[] }
	| { type: "ping" }
	| { type: "error"; message: string }
	| {
			type: "sendResult";
			requestId: string;
			accepted: boolean;
			disposition?: "started" | "queued" | "handled";
			message?: string;
	  }
	| { type: "sessionMoving"; sessionId: string }
	| { type: "sessionDeleted"; sessionId: string }
	/** Reply to forkSession: the new session's id, ready to resume. */
	| { type: "forked"; sessionId: string }
	/**
	 * Confirms a model or thinking-level change. Sent by the server
	 * after `set_model` / `set_thinking_level` returns from pi (success
	 * or failure). Carries the session's CURRENT model+thinking — i.e.
	 * the same model pi is actually using, NOT the user's last click if
	 * that click was rejected (e.g. a model id that isn't in pi's
	 * registry). The client adopts this to keep the picker truthful
	 * without waiting for a page refresh.
	 */
	| {
			type: "modelState";
			provider: string;
			modelId: string;
			thinkingLevel: ThinkingLevel;
	  }
	| { type: "capabilities"; commands: PiCommand[] }
	/** Reply to getSessionStats: pi's `get_session_stats` context-usage
	 * (and the token totals it computes server-side). We only forward the
	 * `contextUsage` field — the client already accumulates token/cost totals
	 * itself from per-turn `message_end` events, so the rest would be
	 * redundant. `contextUsage` is null when pi couldn't compute it (no
	 * model set, or right after compaction with no post-compaction reply yet). */
	| {
			type: "sessionStats";
			contextUsage: ContextUsage | null;
			tokens?: {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
				total: number;
			};
			cost?: number;
	  };

/** Client → server. */
export type ClientMessage =
	| {
			type: "init";
			provider: string;
			modelId: string;
			thinkingLevel: ThinkingLevel;
			sessionId?: string;
	  }
	| {
			type: "prompt";
			text: string;
			images?: PromptImage[];
			requestId?: string;
			streamingBehavior?: "steer" | "followUp";
	  }
	| { type: "abort" }
	| { type: "compact"; customInstructions?: string }
	| { type: "abortRetry" }
	| { type: "setModel"; modelId: string; provider: string }
	| { type: "setThinking"; level: ThinkingLevel }
	/**
	 * Response to a pi `extension_ui_request` dialog (select/confirm/
	 * input). Forwarded verbatim to pi's stdin as
	 * `extension_ui_response`. This is the generic relay channel: any
	 * pi extension can ask the user a question through the ACB UI
	 * without ACB knowing what the extension does.
	 */
	| {
			type: "extensionUiResponse";
			id: string;
			value?: string;
			confirmed?: boolean;
			cancelled?: boolean;
	  }
	| { type: "listSessions" }
	| { type: "resumeSession"; sessionId: string; preservePrevious?: boolean }
	/**
	 * Start a fresh session. `projectId` selects which project's cwd the
	 * new `pi` child runs in (defaults to Global = config.piCwd).
	 * Instructions for that project come from its AGENTS.md, which pi
	 * auto-loads from cwd — no system-prompt wiring needed.
	 */
	| { type: "newSession"; projectId?: string; preservePrevious?: boolean }
	| { type: "renameSession"; name: string }
	/**
	 * Rename a session by id. A live owner handles the rename through Pi;
	 * an inactive session gets a correctly linked `session_info` entry.
	 * `renameSession` (above) is the current-session `/name` command.
	 */
	| { type: "renameSessionById"; sessionId: string; name: string }
	/**
	 * Pin or unpin ANY session (not just the current one) to the top of
	 * the sidebar. Server writes it to `data/pins.json` and rebroadcasts
	 * the session list to every connected client so all devices stay in
	 * sync. Pin state is agentchatbox UI state, not pi state — there is no
	 * pi RPC for it.
	 */
	| { type: "setSessionPinned"; sessionId: string; pinned: boolean }
	/**
	 * Delete ANY session (not just the current one) by id. The server
	 * removes the session's JSONL file (pi's own persistence format) and
	 * clears any pin for it, then rebroadcasts the session list to every
	 * connected client so the row vanishes from every sidebar. The client
	 * that issued the delete is responsible for starting a new chat if it
	 * deleted the currently-active session (the server has no notion of
	 * which session a given WS is "viewing" beyond the live pi child it's
	 * bound to, and killing that child here would surprise other tabs
	 * reattached to the same session).
	 */
	| { type: "deleteSession"; sessionId: string }
	/**
	 * Fork (branch) a session into a new one. The server copies the
	 * source session's JSONL — its `session` header rewritten with a
	 * fresh id/timestamp, plus the first `messageCount` `type:"message"`
	 * entries (and any interleaved metadata lines within that range) —
	 * into a brand-new session file in the same cwd. Replies with
	 * `{type:"forked", sessionId}` so the client can resumeSession the
	 * fork. The source session is left untouched. Pure filesystem
	 * copying of pi's own persistence format; no agent logic crosses
	 * the transport boundary.
	 */
	| { type: "forkSession"; sessionId: string; messageCount: number }
	/**
	 * Move ANY session (not just the current one) into a different project
	 * folder, i.e. re-file the conversation under another project in the
	 * sidebar. A session's project is derived from its recorded cwd, and pi
	 * stores sessions under `--<cwd>--/<stamp>_<id>.jsonl`, so the server
	 * rewrites the JSONL `session` header's `cwd` and relocates the file
	 * into the target project's session directory. The transcript itself is
	 * untouched. Afterwards the conversation continues in the target folder
	 * (so it picks up that project's AGENTS.md).
	 *
	 * If a live `pi` child is bound to the session (it's open in some tab),
	 * the server stops it first — pi appends its JSONL by path — and, for
	 * the client that asked, resumes it in the new project. The session
	 * list is rebroadcast so every sidebar re-files the row.
	 */
	| { type: "moveSession"; sessionId: string; projectId: string }
	/**
	 * Request the commands/skills/extensions the live `pi` child has
	 * loaded for its cwd (pi's `get_commands` RPC). The server forwards
	 * it to pi and relays the response as `{type:"capabilities"}`.
	 * Client-driven — the browser asks when it needs to refresh the
	 * header badge (e.g. after each `ready`).
	 */
	| { type: "getCapabilities" }
	/** Request pi's `get_session_stats` so the browser can render the
	 * context-window fill meter. The server relays the response as
	 * `{type:"sessionStats"}`. Client-driven — the browser asks after a
	 * run finishes, on resume, and after a model switch (different models
	 * have different context windows). */
	| { type: "getSessionStats" }
	// --- Projects ---------------------------------------------------------
	| { type: "listProjects" }
	| {
			type: "createProject";
			name: string;
			icon?: string;
			instructions?: string;
			defaultModelId?: string | null;
			defaultProvider?: string | null;
			defaultThinkingLevel?: ThinkingLevel | null;
	  }
	| {
			type: "updateProject";
			id: string;
			name?: string;
			icon?: string;
			instructions?: string;
			defaultModelId?: string | null;
			defaultProvider?: string | null;
			defaultThinkingLevel?: ThinkingLevel | null;
	  }
	| { type: "deleteProject"; id: string }
	| { type: "reorderProjects"; order: string[] };

// Re-export the AgentEvent union so existing client code that imports
// `AgentEvent` from this file keeps working. The client doesn't use
// AgentEvent directly (the wire format is whatever `pi` emits), but
// some files still import the type for renderer-side switch coverage.
export type { AgentEvent };
