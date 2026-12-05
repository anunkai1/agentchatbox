import { refreshSearchIndex } from "./search/index.js";
/**
 * Detachable session registry — the "tmux for the agent" layer.
 *
 * THE PROBLEM THIS SOLVES
 *
 * Previously one `pi --mode rpc` child was bound 1:1 to a WebSocket
 * connection, and `ws.on("close")` killed the child. On Android, the
 * OS suspends JS the moment you background/lock the tab; within ~20s
 * the heartbeat notices, the server terminates the socket, and the
 * close handler SIGTERMs the agent — interrupting whatever it was
 * doing. Reconnect only rebuilt the pipe to a freshly spawned (idle)
 * child; the in-flight work was gone.
 *
 * THE FIX
 *
 * Decouple the agent's lifetime from the connection's. The registry
 * owns every live `pi` child, keyed by session id. A WebSocket is just
 * a *view* that attaches and detaches:
 *
 *   - disconnect  → detach the view. The child keeps running. If no turn
 *                   or broader agent run is active AND nothing reattaches
 *                   within IDLE_GRACE_MS, only THEN is it killed. Active
 *                   and between-turn children are never killed — that
 *                   would be the very interruption we are fixing.
 *   - reconnect   → reattach to the still-live child (same session id),
 *                   replay the on-disk transcript, and — if the agent
 *                   is mid-turn — replay the buffered current-turn
 *                   events so the streaming UI reconstructs exactly.
 *
 * This is transport-layer plumbing (process lifetime + event routing),
 * NOT agent logic. The actual agent still lives entirely inside the
 * `pi` subprocess; nothing crosses the transport boundary that didn't
 * before. It fits the "transport layer only" rule: we are making the
 * pipe reattachable, no smarter.
 */

import { randomUUID } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { WebSocket } from "ws";
import {
	EXTERNAL_RUNNER_ACTIVITY_KEY,
	EXTERNAL_RUNNER_STATE_KEY,
	MODEL_SYNC_STATUS_KEY,
	parseExternalRunnerState,
} from "../shared/external-runner.js";
import {
	type ActiveCompaction,
	ASSISTANT_ENTRY_STATUS_KEY,
	type ContextUsage,
	type PiCommand,
	type ServerMessage,
	type ThinkingLevel,
	type TranscriptPayload,
	WORKER_REPORT_ENTRY_STATUS_KEY,
} from "../shared/protocol.js";
import { recordTransportStop } from "../shared/transport-state.js";
import { config, getServerApiKey } from "./config.js";
import { log } from "./logger.js";
import { readModelThinking } from "./model-thinking.js";
import { type PiProcess, spawnPi } from "./pi-process.js";
import { browserReplayMessage, readPiSessionMessages } from "./session-list.js";
import { safeUnref } from "./util.js";

/**
 * Grace period before an idle, detached session is reaped. An idle
 * session has no active turn AND no active agent run (`busy=false` and
 * `streaming=false`) and has no WebSocket attached. A session that is
 * working or between turns in a multi-turn run is NEVER reaped,
 * regardless of age — killing it would interrupt work,
 * which is the bug this module exists to prevent. Override via the
 * AGENTCHATBOX_IDLE_GRACE_MS env var.
 */
const IDLE_GRACE_MS = Number(process.env.AGENTCHATBOX_IDLE_GRACE_MS ?? 5 * 60_000);

/**
 * Per-send WS output backpressure guard. `ws.bufferedAmount` is the
 * number of bytes Node has accepted but not yet flushed to the kernel.
 * Under heavy `message_update` streaming a slow/stuck tab can let this
 * grow without bound → server OOM. Past the high-water mark we treat
 * the client as wedged and close the socket (the browser reconnects and
 * gets fresh state via transcript replay). Standard ws-library pattern.
 */
const WS_BACKPRESSURE_HIGH_WATER = 32 * 1024 * 1024; // 32 MiB
const WS_SINGLE_MESSAGE_MAX = 32 * 1024 * 1024; // 32 MiB

export interface InitMessage {
	provider: string;
	modelId: string;
	thinkingLevel: ThinkingLevel;
	sessionId?: string;
	/**
	 * Working directory the `pi` child runs in. Defaults to config.piCwd
	 * (the Global project). Set to a project's folder so `pi` auto-loads
	 * that project's AGENTS.md and scopes sessions to that cwd.
	 */
	cwd?: string;
}

/**
 * A WebSocket that may be bound to a live session. The `_session`
 * back-reference lets message/close handlers reach the session without
 * a parallel closure variable that can drift during respawn/reattach.
 */
export interface PiSocket extends WebSocket {
	_session?: LiveSession | null;
	/** Last bound session init, preserved when the bound child is killed externally. */
	_lastInit?: InitMessage | null;
	/** True while a candidate child is starting for newSession/resumeSession. */
	_switching?: boolean;
}

/**
 * A live `pi --mode rpc` child plus the state needed to reattach a
 * (possibly different) WebSocket to it after a disconnect.
 *
 *   - `ws` is the currently-attached view, or `null` when detached.
 *   - `ready` flips true once `get_state` returned a session id (i.e.
 *     pi's AgentSession is constructed and the client can be told
 *     `ready`). Before this, a close should kill (nothing to preserve).
 *   - `busy` is true between `turn_start` and `turn_end`; `streaming`
 *     is true for the broader `agent_start` to `agent_end` run. Either
 *     state makes the session immune to idle reaping.
 *   - `currentTurn` holds the events of the in-flight turn, replayed on
 *     reattach so a mid-stream reconnect reconstructs the partial
 *     assistant message. Pi's RPC `message_update` carries only the new
 *     fragment, so the buffer must never drop an event: losing the
 *     `message_start` (or any delta) makes the message unrecoverable.
 *     `appendTurnEvent` folds deltas so it grows with the content, not
 *     the token count, and the replay skips messages already on disk.
 *   - `idleTimer` is the pending reap timer for an idle+detached
 *     session, or null.
 */
export interface LiveSession {
	pi: PiProcess;
	init: InitMessage;
	sessionId: string;
	/** pi's session name from the latest get_state, for chats not on disk yet. */
	name?: string;
	ws: PiSocket | null;
	ready: boolean;
	/** Client instructions already received but not yet forwarded to Pi. */
	pendingIngress: number;
	/** Instructions awaiting Pi's preflight acknowledgement / run start. */
	pendingInstructions: Map<
		string,
		{
			phase: "waiting" | "starting";
			delivery?: { ws: PiSocket; requestId: string };
		}
	>;
	busy: boolean;
	/**
	 * Whether the agent is mid-run (between agent_start and agent_end).
	 * Broader than `busy` (which is per-turn): a multi-turn run has
	 * brief gaps between turns where busy=false but streaming=true.
	 * Tracked by observing the agent_start/agent_end events the pipe
	 * already forwards — no derivation — so it survives a tab refresh:
	 * the server reports it in `ready` and the client recovers its
	 * isStreaming (and the Stop button) correctly.
	 */
	streaming: boolean;
	/** Pi's active compaction, independent of a normal turn or run. */
	compaction: ActiveCompaction | null;
	/** Most recent completed compaction, retained for the status bridge. */
	lastCompaction: {
		reason: "manual" | "threshold" | "overflow";
		tokensBefore?: number;
		estimatedTokensAfter?: number;
		completedAt: number;
	} | null;
	idleTimer: ReturnType<typeof setTimeout> | null;
	currentTurn: Record<string, unknown>[];
	/** Browser-safe on-disk replay cached for this live child. Reconnects are
	 * common on mobile and the JSONL may contain hundreds of megabytes of image
	 * blocks; invalidate on every completed message rather than reparsing an
	 * unchanged transcript for each transient socket. */
	replayMessages: TranscriptPayload["messages"] | null;
	/** Latest complete pending queue, including updates between turns. Queued
	 * instructions are not in the JSONL until pi consumes them. */
	queueFrame: Record<string, unknown> | null;
	/** Latest extension setStatus frame per key. A status is published once, when
	 * it changes, so a browser that attaches later (page refresh, reconnect)
	 * would never learn it without a replay from here. */
	statusFrames: Map<string, Record<string, unknown>>;
	/**
	 * The model the user just clicked via setModel, awaiting pi's
	 * confirmation. The chat.ts handler stashes the request here and we
	 * apply it to `init` only when the matching pi RPC response comes back
	 * with `success: true`. Thinking changes use the serialized fields below.
	 * Pessimistic:
	 * if pi rejects the switch (e.g. a model id advertised in
	 * EXTRA_MODELS but not registered in pi's model-registry — see
	 * providers.ts for the drift history), we leave `init` pointing
	 * at the model pi is actually using, so a reattach reports
	 * reality and subsequent prompts go to the right place. The
	 * pre-fix code updated `init` BEFORE pi's response, so a failed
	 * `set_model` made the picker lie about the current model and
	 * prompts kept going to the old one — silent-fail mode.
	 */
	pendingModel: { provider: string; modelId: string } | null;
	/** The sole set_thinking_level RPC currently awaiting a response. */
	pendingThinking: ThinkingLevel | null;
	/** Later thinking clicks, sent FIFO only after the in-flight response. */
	thinkingQueue: ThinkingLevel[];
	/**
	 * True when the registry deliberately terminates this child (new/resume,
	 * idle reap, or server shutdown). Natural exits leave this false, allowing
	 * the exit handler to distinguish a broken transport from expected teardown.
	 */
	terminationExpected: boolean;
	/** Promises waiting for pi's first successful get_state readiness response. */
	readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }>;
}

export interface AgentLifecycleStatus {
	sessionId: string;
	cwd?: string;
	provider: string;
	modelId: string;
	busy: boolean;
	streaming: boolean;
	compaction: LiveSession["compaction"];
	lastCompaction: LiveSession["lastCompaction"];
	/** A /cc run is in flight. It bypasses pi, so busy and streaming stay false. */
	claude: boolean;
}

type StatusSession = Pick<
	LiveSession,
	"ready" | "init" | "busy" | "streaming" | "compaction" | "lastCompaction" | "statusFrames"
>;

/** An external-runner extension sets `progress` for exactly the duration of a run. */
function hasClaudeRun(session: Pick<LiveSession, "statusFrames">): boolean {
	const frame = session.statusFrames.get(EXTERNAL_RUNNER_STATE_KEY);
	return parseExternalRunnerState(frame?.statusText)?.progress != null;
}

/** Work that must never be reaped, including standalone compaction and detached /cc runs. */
export function isWorking(
	session: Pick<LiveSession, "busy" | "streaming" | "statusFrames" | "compaction"> &
		Partial<Pick<LiveSession, "pendingIngress" | "pendingInstructions">>,
): boolean {
	return (
		session.busy ||
		session.streaming ||
		session.compaction !== null ||
		(session.pendingIngress ?? 0) > 0 ||
		(session.pendingInstructions?.size ?? 0) > 0 ||
		hasClaudeRun(session)
	);
}

/** Pure transport projection, split out so its public contract is regression-tested. */
export function buildStatusSnapshot(
	entries: Iterable<readonly [string, StatusSession]>,
): AgentLifecycleStatus[] {
	const out: AgentLifecycleStatus[] = [];
	for (const [id, session] of entries) {
		if (!id || !session.ready) continue;
		out.push({
			sessionId: id,
			cwd: session.init.cwd,
			provider: session.init.provider,
			modelId: session.init.modelId,
			busy: session.busy,
			streaming: session.streaming,
			compaction: session.compaction,
			lastCompaction: session.lastCompaction,
			claude: hasClaudeRun(session),
		});
	}
	return out;
}

/**
 * Remove binary image blocks from events crossing to the browser. Pi still
 * receives and persists the original bytes, but the renderer only needs
 * roles, text and metadata. This prevents a reconnect from sending the
 * same multi-megabyte image payload back over WebSocket. Project only known
 * RPC payload fields: tool arguments and custom-message details remain intact.
 * Never mutate the original event, which still belongs to pi/session state.
 */
export function browserEvent(event: Record<string, unknown>): Record<string, unknown> {
	const projectMessage = (value: unknown, toolResult = false): unknown => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return value;
		const projected = browserReplayMessage(value as Message);
		// Execution results have content/details but no role discriminator.
		if (toolResult && "details" in projected) {
			const { details: _details, ...rest } = projected;
			return rest;
		}
		return projected;
	};
	const projectMessages = (value: unknown, toolResult = false): unknown => {
		if (!Array.isArray(value)) return value;
		const projected = value.map((message) => projectMessage(message, toolResult));
		return projected.some((message, index) => message !== value[index]) ? projected : value;
	};
	let projected = event;
	const set = (key: string, value: unknown) => {
		if (value !== event[key]) {
			if (projected === event) projected = { ...event };
			projected[key] = value;
		}
	};
	set("message", projectMessage(event.message));
	switch (event.type) {
		case "agent_end":
			set("messages", projectMessages(event.messages));
			break;
		case "turn_end":
			set("toolResults", projectMessages(event.toolResults, true));
			break;
		case "tool_execution_update":
			set("partialResult", projectMessage(event.partialResult, true));
			break;
		case "tool_execution_end":
			set("result", projectMessage(event.result, true));
			break;
		case "message_update": {
			// Older pi versions also include the cumulative message here.
			const update = event.assistantMessageEvent;
			if (update && typeof update === "object" && !Array.isArray(update)) {
				const original = update as Record<string, unknown>;
				const partial = projectMessage(original.partial);
				if (partial !== original.partial) {
					set("assistantMessageEvent", { ...original, partial });
				}
			}
			break;
		}
	}
	return projected;
}

class SessionRegistry {
	/** Every live `pi` child, keyed by session id. */
	private readonly entries = new Map<string, LiveSession>();
	private readonly terminating = new Map<string, LiveSession>();
	private readonly mutations = new Map<string, symbol>();

	/** Fence all acquisition paths while a transcript is being moved or deleted. */
	beginMutation(sessionId: string): symbol | null {
		if (this.mutations.has(sessionId)) return null;
		const token = Symbol(sessionId);
		this.mutations.set(sessionId, token);
		return token;
	}

	endMutation(sessionId: string, token: symbol): void {
		if (this.mutations.get(sessionId) === token) this.mutations.delete(sessionId);
	}

	isMutating(sessionId: string): boolean {
		return this.mutations.has(sessionId);
	}

	/**
	 * Sessions whose `pi` child has been spawned but hasn't yet reported a
	 * session id via `get_state` (so it isn't in `entries`). Tracked
	 * separately so `killAll()` on shutdown and the never-ready timeout in
	 * `requestSessionId` can reach them — without this, a fresh child that
	 * never became ready (and never exited on its own) was leaked forever:
	 * not in `entries` (no id yet), skipped by the idle reaper (which
	 * requires a session id), and missed by `killAll()` (which only walks
	 * `entries`). A resume child is in `entries` from spawn, so it isn't
	 * here.
	 */
	private readonly pending = new Set<LiveSession>();

	/** Generic transport notification for pi session-name changes. Chat.ts
	 * subscribes so every connected browser can refresh its session summaries;
	 * the registry neither interprets nor generates the name. */
	private readonly sessionInfoChangedListeners = new Set<() => void>();

	onSessionInfoChanged(listener: () => void): () => void {
		this.sessionInfoChangedListeners.add(listener);
		return () => this.sessionInfoChangedListeners.delete(listener);
	}

	/** Generic transport notification when a ready pi subprocess exits unexpectedly. */
	private readonly unexpectedExitListeners = new Set<
		(info: {
			sessionId: string;
			code: number | null;
			signal: string | null;
			wasWorking: boolean;
		}) => void
	>();

	onUnexpectedExit(
		listener: (info: {
			sessionId: string;
			code: number | null;
			signal: string | null;
			wasWorking: boolean;
		}) => void,
	): () => void {
		this.unexpectedExitListeners.add(listener);
		return () => this.unexpectedExitListeners.delete(listener);
	}

	/**
	 * Snapshot of every live, ready session — id + cwd. Used by chat.ts
	 * to inject brand-new sessions into the sidebar list BEFORE pi has
	 * flushed their JSONL to disk (pi only writes the file once the
	 * first message lands, so without this a just-created empty chat is
	 * invisible in the sidebar until the next page refresh).
	 */
	liveSessions(): Array<{
		sessionId: string;
		cwd?: string;
		name?: string;
		delegationStatus?: string;
	}> {
		const out: ReturnType<SessionRegistry["liveSessions"]> = [];
		for (const [id, s] of this.entries) {
			if (!id || !s.ready) continue;
			// A worker in Claude Code mode has no JSONL until its first reply.
			const status = s.statusFrames.get("delegation")?.statusText;
			out.push({
				sessionId: id,
				cwd: s.init.cwd,
				...(s.name ? { name: s.name } : {}),
				...(typeof status === "string" ? { delegationStatus: status } : {}),
			});
		}
		return out;
	}

	/** Track instruction preflight so a move cannot stop Pi before it accepts a send. */
	sendInstruction(
		session: LiveSession,
		command: Record<string, unknown>,
		delivery?: { ws: PiSocket; requestId: string },
	): void {
		const id = randomUUID();
		session.pendingInstructions.set(id, { phase: "waiting", ...(delivery ? { delivery } : {}) });
		session.pi.send({ ...command, id });
	}

	/** Read-only lifecycle snapshot for local status consumers such as Shed. */
	statusSnapshot(): AgentLifecycleStatus[] {
		return buildStatusSnapshot(this.entries);
	}

	stats(): { live: number; pending: number; limit: number } {
		return { live: this.entries.size, pending: this.pending.size, limit: config.maxLiveSessions };
	}

	/**
	 * The live session registered under this id, if any — ready children AND
	 * ones still starting (a resume registers its id up front). Used by
	 * chat.ts's session move to decide whether a transcript has to be
	 * unbound from a running `pi` child (and re-homed afterwards) before the
	 * file moves between project folders.
	 */
	liveFor(sessionId: string): LiveSession | null {
		return this.entries.get(sessionId) ?? this.terminating.get(sessionId) ?? null;
	}

	/**
	 * Get an existing live session by id, or spawn a fresh one. This is
	 * the single entry point for both initial connect and reconnect — a
	 * reconnect whose `init.sessionId` is still live returns the running
	 * child (reattach), otherwise a new child is spawned.
	 */
	acquire(init: InitMessage, mutationToken?: symbol): LiveSession {
		if (init.sessionId) {
			const mutation = this.mutations.get(init.sessionId);
			if (mutation && mutation !== mutationToken) {
				throw new Error("session is being moved or deleted; try again shortly");
			}
			if (this.terminating.has(init.sessionId)) {
				throw new Error("session is still shutting down; try again shortly");
			}
			const existing = this.entries.get(init.sessionId);
			if (existing) {
				log.info("session reattach", { sessionId: init.sessionId });
				return existing;
			}
			// Browser input cannot provide cwd; chat.ts only adds it after
			// resolving an on-disk session. Absence here therefore means a stale
			// tab/link. Fail in milliseconds instead of spawning pi, loading every
			// extension, and waiting for pi's eventual "No session found" exit.
			if (!init.cwd) throw new Error("the requested session no longer exists; start a new chat");
		}
		return this.spawn(init);
	}

	private spawn(init: InitMessage): LiveSession {
		// Reap forgotten idle sessions before rejecting a new connection. Active,
		// attached, or between-turn sessions are never sacrificed for capacity.
		for (const candidate of this.entries.values()) {
			if (this.entries.size + this.pending.size < config.maxLiveSessions) break;
			if (!candidate.ws && !isWorking(candidate)) this.kill(candidate);
		}
		if (this.entries.size + this.pending.size >= config.maxLiveSessions) {
			throw new Error(
				`Chat limit reached: all ${config.maxLiveSessions} chat slots are in use (running or open in a browser). Stop a running chat or close a chat tab, then try again.`,
			);
		}
		if (!getServerApiKey(init.provider)) {
			throw new Error(
				`no API key for provider "${init.provider}" — set one in .env or pick a different provider`,
			);
		}
		const pi = spawnPi({
			bin: config.piBin,
			provider: init.provider,
			modelId: init.modelId,
			cwd: init.cwd ?? config.piCwd,
			sessionId: init.sessionId,
			thinkingLevel: init.thinkingLevel,
		});
		const session: LiveSession = {
			pi,
			init,
			sessionId: init.sessionId ?? "",
			ws: null,
			ready: false,
			pendingIngress: 0,
			pendingInstructions: new Map(),
			busy: false,
			streaming: false,
			compaction: null,
			lastCompaction: null,
			idleTimer: null,
			currentTurn: [],
			replayMessages: null,
			queueFrame: null,
			statusFrames: new Map(),
			pendingModel: null,
			pendingThinking: null,
			thinkingQueue: [],
			terminationExpected: false,
			readyWaiters: [],
		};
		// For a resume we know the id up front; register immediately so a
		// reconnect during the (<1s) spawn window can reattach. For a new
		// session the id isn't known until `get_state` returns; park it in
		// `pending` instead so killAll() and the never-ready timeout can
		// reach it. The two paths converge in the get_state handler below,
		// which flips ready and moves the session from `pending` into
		// `entries`.
		if (init.sessionId) this.entries.set(init.sessionId, session);
		else this.pending.add(session);

		// One set of listeners for the whole lifetime of the child. They
		// forward to `session.ws` — whatever it currently is — so attach /
		// detach is just swapping that reference.
		pi.on("event", (line) => this.onEvent(session, line));
		pi.on("error", (err) => {
			// Keep process/path details in the server log rather than reflecting
			// arbitrary child errors into the browser transcript.
			log.error("pi subprocess error", { sessionId: session.sessionId, error: err.message });
			deliver(session.ws, { type: "error", message: "pi subprocess error" });
		});
		pi.on("exit", (info) => {
			if (this.terminating.get(session.sessionId) === session) {
				this.terminating.delete(session.sessionId);
			}
			if (session.idleTimer) {
				clearTimeout(session.idleTimer);
				session.idleTimer = null;
			}
			if (session.sessionId && this.entries.get(session.sessionId) === session) {
				this.entries.delete(session.sessionId);
			}
			const wasWorking = isWorking(session);
			this.pending.delete(session);
			session.busy = false;
			session.streaming = false;
			if (!session.ready) {
				// Intentional pre-ready teardown (shutdown, failed/superseded
				// candidate cleanup) already rejected its waiters in kill(). It is
				// expected lifecycle noise, not a subprocess failure.
				if (session.terminationExpected) return;
				const stderr = pi.getStderr().slice(-1000);
				const missingResume = info.code === 1 && /(?:^|\n)No session found matching\s/.test(stderr);
				const message = missingResume
					? "the requested session no longer exists; start a new chat"
					: `pi exited before ready (code=${info.code}, signal=${info.signal})`;
				if (missingResume) {
					// Stale browser localStorage after a deleted/ephemeral session is a
					// normal client condition, not a subprocess fault.
					log.info("requested pi session no longer exists", {
						sessionId: session.sessionId,
					});
				} else {
					log.error("pi exited before ready", {
						code: info.code,
						signal: info.signal,
						stderr,
					});
				}
				for (const waiter of session.readyWaiters.splice(0)) waiter.reject(new Error(message));
				deliver(session.ws, { type: "error", message });
				return;
			}

			// A ready child disappearing naturally means the transport backing
			// this view is gone. Previously we silently removed the registry
			// entry and left the WebSocket open, so the browser stayed in its
			// last streaming/working state forever and future prompts went to a
			// dead pipe. Expected registry kills already unbind the view and set
			// terminationExpected; only an unexpected exit reaches this path.
			if (!session.terminationExpected) {
				const attached = session.ws;
				log.warn("pi exited unexpectedly after ready", {
					sessionId: session.sessionId,
					code: info.code,
					signal: info.signal,
				});
				deliver(attached, {
					type: "error",
					message: `pi exited unexpectedly (code=${info.code}, signal=${info.signal}); reconnecting`,
				});
				if (attached?._session === session) attached._session = null;
				session.ws = null;
				try {
					// Any close except the terminal 4001 takeover code triggers the
					// browser's normal reconnect path. Its init includes sessionId,
					// so the replacement child resumes the same transcript.
					attached?.close(1011, "pi subprocess exited unexpectedly");
				} catch {
					/* socket may have closed concurrently */
				}
				if (session.sessionId) {
					const payload = {
						sessionId: session.sessionId,
						code: info.code,
						signal: info.signal,
						wasWorking,
					};
					for (const listener of this.unexpectedExitListeners) {
						try {
							listener(payload);
						} catch {
							/* listener errors must not break registry cleanup */
						}
					}
				}
			}
		});

		this.requestSessionId(session);
		return session;
	}

	/**
	 * Resolve once a candidate child has proved it is usable by returning a
	 * real session id from get_state. Session switching waits here before
	 * detaching the current child, making replacement transactional.
	 */
	waitUntilReady(session: LiveSession): Promise<void> {
		if (session.ready) return Promise.resolve();
		if (session.pi.killed) return Promise.reject(new Error("pi exited before becoming ready"));
		return new Promise<void>((resolve, reject) => {
			session.readyWaiters.push({ resolve, reject });
		});
	}

	/**
	 * Serialize thinking-level RPCs because pi's acknowledgement contains no
	 * level or request id. With only one command in flight, pendingThinking is
	 * always the level belonging to the response that arrives next.
	 */
	queueThinkingChange(session: LiveSession, level: ThinkingLevel): void {
		session.thinkingQueue.push(level);
		this.sendNextThinkingChange(session);
	}

	/**
	 * Bind a WebSocket to a session (initial attach or reattach). Sends
	 * `ready` + transcript + current-turn replay immediately if the
	 * session is already ready (the reattach case). If not ready yet,
	 * the `get_state` response handler sends them once pi reports its
	 * session id. Cancels any pending idle reap — somebody is watching.
	 */
	attach(session: LiveSession, ws: PiSocket): void {
		// If a DIFFERENT view is already bound to this session (the user
		// opened the same session in a second tab, or a reconnect raced a
		// not-yet-closed old socket), eject it cleanly instead of silently
		// orphaning it — the prior tab would otherwise keep its `_session`
		// set but never receive another event, leaving it frozen with no
		// error. Tell it why, then close so its close handler runs (→
		// detach, which is a no-op here because `session.ws` no longer
		// points at it). Note `ejectView` unbinds `session.ws` itself.
		const prior = session.ws;
		if (prior && prior !== ws) this.ejectView(prior);

		ws._session = session;
		session.ws = ws;
		if (session.idleTimer) {
			clearTimeout(session.idleTimer);
			session.idleTimer = null;
		}
		if (session.ready) this.sendReadyAndCatchup(session);
	}

	/**
	 * Eject a view that has been displaced by another attach. Sends an
	 * error frame so the client can show a readable reason, then closes
	 * with code 4001 ("session taken over"). The displaced client treats
	 * 4001 as TERMINAL — it does not auto-reconnect — so the two tabs
	 * don't ping-pong the session back and forth forever (A ejected →
	 * reconnects → re-init with sessionId → steals back → B ejected →
	 * ...). A normal drop (heartbeat timeout, reconnect race) closes with
	 * a different code and reconnects as usual. Clears the ws's `_session`
	 * so a late message on it isn't routed back into the session it lost.
	 */
	private ejectView(ws: PiSocket): void {
		ws._session = null;
		deliver(ws, {
			type: "error",
			message:
				"this session was opened in another tab. Reconnect there to continue, or reload here to start a fresh chat.",
		});
		try {
			ws.close(4001, "session taken over by another connection");
		} catch {
			/* ignore */
		}
	}

	/**
	 * Unbind a WebSocket from a session. Called on ws close. Does NOT
	 * kill the child — that is the whole point. If the session is fully
	 * idle, schedule a reap after IDLE_GRACE_MS; if a turn or broader agent
	 * run is active, leave it running unconditionally. The event handler
	 * schedules cleanup after the whole run finishes.
	 */
	detach(session: LiveSession, ws: PiSocket): void {
		if (session.ws === ws) session.ws = null;
		if (!isWorking(session)) this.scheduleIdleReap(session);
	}

	/**
	 * A child started over /api/internal has no view. Arm the normal idle reap
	 * so it is cleaned up once its work ends; agent_start cancels the timer.
	 */
	releaseUnattached(session: LiveSession): void {
		if (!session.pi.killed && !session.ws && !isWorking(session)) this.scheduleIdleReap(session);
	}

	/** Force-kill a session and remove it from the registry. */
	kill(session: LiveSession, shutdown = false): void {
		// A user-driven teardown is distinct from service shutdown, even if Pi
		// is killed before it can persist its aborted outcome.
		if (!shutdown && session.sessionId && isWorking(session)) {
			try {
				recordTransportStop(`http://127.0.0.1:${config.port}`, session.sessionId);
			} catch {
				log.error("could not persist session cancellation", { sessionId: session.sessionId });
			}
		}
		if (session.idleTimer) {
			clearTimeout(session.idleTimer);
			session.idleTimer = null;
		}
		if (session.sessionId && this.entries.get(session.sessionId) === session) {
			this.entries.delete(session.sessionId);
			// A signalled process can still flush to its old path. Keep its id
			// fenced until exit, including after ordinary switches or idle reap.
			// A failed spawn has no pid and cannot have opened the transcript.
			if (session.pi.pid > 0) {
				this.terminating.set(session.sessionId, session);
			}
		}
		this.pending.delete(session);
		session.terminationExpected = true;
		session.pendingThinking = null;
		session.thinkingQueue.length = 0;
		for (const waiter of session.readyWaiters.splice(0)) {
			waiter.reject(new Error("pi was terminated before becoming ready"));
		}
		const attached = session.ws;
		if (attached && attached._session === session) {
			attached._lastInit = {
				...session.init,
				...(session.sessionId ? { sessionId: session.sessionId } : {}),
			};
			attached._session = null;
		}
		session.ws = null;
		try {
			session.pi.kill();
		} catch {
			/* ignore */
		}
	}

	/**
	 * Terminate a live child by session id and wait for its OS process to
	 * actually exit. Deletion must use this instead of kill(): pi flushes its
	 * JSONL during graceful shutdown, so unlinking before the exit can let that
	 * final flush recreate a transcript the user just deleted.
	 */
	async terminateById(sessionId: string): Promise<LiveSession | null> {
		const session = this.liveFor(sessionId);
		if (!session) return null;
		const exited = new Promise<void>((resolve) => {
			session.pi.once("exit", () => resolve());
		});
		if (this.terminating.get(sessionId) !== session) this.kill(session);
		await exited;
		return session;
	}

	/** SIGTERM every live child — used on server shutdown. */
	killAll(): void {
		for (const s of this.entries.values()) this.kill(s, true);
		// Snapshot pending: kill() mutates the set mid-iteration.
		for (const s of [...this.pending]) this.kill(s, true);
	}

	// -----------------------------------------------------------------------
	// Event handling (one listener set per child, lifetime-bound)
	// -----------------------------------------------------------------------

	private onEvent(session: LiveSession, line: Record<string, unknown>): void {
		// Harvest the session id from get_state's response. pi doesn't emit
		// a "session" line on startup; the id is buried in get_state's
		// response. On the first one, mark ready and (if a view is
		// attached) send ready + catch-up.
		if (line.type === "response" && line.command === "get_state") {
			const data = line.data as
				| {
						sessionId?: unknown;
						model?: { provider?: unknown; id?: unknown };
						thinkingLevel?: unknown;
						sessionName?: unknown;
				  }
				| undefined;
			if (!session.ready) {
				const id = String(data?.sessionId ?? "");
				if (id) {
					if (session.init.sessionId && id !== session.init.sessionId) {
						// A resume must prove it opened the requested chat, not just any chat.
						// Do not overwrite a live registry entry or replay another transcript.
						log.warn("pi resumed an unexpected session", {
							requestedSessionId: session.init.sessionId,
							actualSessionId: id,
						});
						const message = "pi opened a different chat than requested; reconnect to try again";
						deliver(session.ws, { type: "error", message });
						for (const waiter of session.readyWaiters.splice(0)) waiter.reject(new Error(message));
						this.kill(session);
						return;
					}
					if (typeof data?.sessionName === "string") session.name = data.sessionName;
					const provider = data?.model?.provider;
					const modelId = data?.model?.id;
					const thinkingLevel = data?.thinkingLevel;
					if (typeof provider === "string" && typeof modelId === "string") {
						const thinking =
							typeof thinkingLevel === "string"
								? (thinkingLevel as ThinkingLevel)
								: session.init.thinkingLevel;
						session.init = { ...session.init, provider, modelId, thinkingLevel: thinking };
					}
					session.sessionId = id;
					session.ready = true;
					this.pending.delete(session);
					this.entries.set(id, session); // idempotent for resume, first reg for new
					for (const waiter of session.readyWaiters.splice(0)) waiter.resolve();
					this.sendReadyAndCatchup(session);
				}
			} else {
				// Keep the transport's model snapshot current after an extension-triggered
				// get_state so the detachable-session state and browser picker stay in sync.
				session.name = typeof data?.sessionName === "string" ? data.sessionName : undefined;
				const provider = data?.model?.provider;
				const modelId = data?.model?.id;
				const thinkingLevel = data?.thinkingLevel;
				if (typeof provider === "string" && typeof modelId === "string") {
					const thinking =
						typeof thinkingLevel === "string"
							? (thinkingLevel as ThinkingLevel)
							: session.init.thinkingLevel;
					const changed =
						session.init.provider !== provider ||
						session.init.modelId !== modelId ||
						session.init.thinkingLevel !== thinking;
					session.init = { ...session.init, provider, modelId, thinkingLevel: thinking };
					if (changed) {
						deliver(session.ws, {
							type: "modelState",
							provider,
							modelId,
							thinkingLevel: thinking,
						});
					}
				}
			}
		}

		// Extensions and Relay can change pi's model or thinking level without a
		// set_model RPC acknowledgement. The acb-workflows extension turns pi's
		// model_select/thinking_level_select events into a model-sync pulse;
		// refresh get_state only then, not on every status heartbeat.
		if (
			session.ready &&
			line.type === "extension_ui_request" &&
			line.method === "setStatus" &&
			line.statusKey === MODEL_SYNC_STATUS_KEY &&
			typeof line.statusText === "string"
		) {
			session.pi.send({ type: "get_state" });
		}

		// Remember the latest status per key for replay on reattach. Ephemeral
		// event streams (live activity steps, model-sync pulses) are not state.
		if (
			line.type === "extension_ui_request" &&
			line.method === "setStatus" &&
			typeof line.statusKey === "string" &&
			line.statusKey !== EXTERNAL_RUNNER_ACTIVITY_KEY &&
			line.statusKey !== MODEL_SYNC_STATUS_KEY &&
			line.statusKey !== ASSISTANT_ENTRY_STATUS_KEY &&
			line.statusKey !== WORKER_REPORT_ENTRY_STATUS_KEY
		) {
			if (typeof line.statusText === "string") session.statusFrames.set(line.statusKey, line);
			else session.statusFrames.delete(line.statusKey);
			// The delegate extension saves a worker's status in its JSONL, then
			// publishes it here so every sidebar refreshes.
			if (line.statusKey === "delegation") {
				for (const listener of this.sessionInfoChangedListeners) listener();
			}
			// A detached external-runner task that just finished leaves the session idle.
			if (!session.ws && !isWorking(session)) this.scheduleIdleReap(session);
		}

		// Resolve in-flight set_model / set_thinking_level requests.
		// chat.ts stashes the requested model/thinking in
		// session.pendingModel/pendingThinking and we apply it to
		// session.init ONLY when pi confirms with success:true. The
		// response's `data` carries the model object pi actually set
		// (with `provider` + `id`), so we trust that over the pending
		// record (which may have been overwritten by a subsequent
		// user click). On failure, the pending record is cleared and
		// session.init keeps pointing at the model pi is actually
		// using — the picker stays truthful and prompts go to the
		// right place.
		//
		// We also push a small `modelState` frame to the client so the
		// picker header updates without waiting for the next page
		// refresh (the client's `ready` handler is the only other
		// place that adopts the server's model). Runs BEFORE the
		// "drop success acks" check below so success frames can still
		// be filtered out as noise.
		if (line.type === "response" && line.command === "set_model") {
			const succeeded = line.success !== false;
			if (succeeded && line.data) {
				const data = line.data as { provider?: string; id?: string };
				if (typeof data.provider === "string" && typeof data.id === "string") {
					session.init = { ...session.init, provider: data.provider, modelId: data.id };
				}
			}
			session.pendingModel = null;
			deliver(session.ws, {
				type: "modelState",
				provider: session.init.provider,
				modelId: session.init.modelId,
				thinkingLevel: session.init.thinkingLevel,
			});
			if (succeeded) this.restoreThinkingAfterModelSwitch(session);
		}
		if (line.type === "response" && line.command === "set_thinking_level") {
			// pi's acknowledgement has neither the level nor a request id. The
			// queue guarantees pendingThinking belongs to this exact response.
			// Apply successes, preserve the prior confirmed value on failures,
			// then release precisely one queued request.
			if (line.success !== false && session.pendingThinking) {
				session.init = { ...session.init, thinkingLevel: session.pendingThinking };
			}
			session.pendingThinking = null;
			deliver(session.ws, {
				type: "modelState",
				provider: session.init.provider,
				modelId: session.init.modelId,
				thinkingLevel: session.init.thinkingLevel,
			});
			this.sendNextThinkingChange(session);
		}

		// pi's `get_commands` response — the authoritative list of slash
		// commands, prompt templates, and skills loaded for THIS session's
		// cwd. Forwarded to the client as {type:"capabilities"} so the
		// header badge reflects the live child (per-project accurate)
		// instead of a global guess. Intercepted here (before the success-ack
		// drop below) because a success response would otherwise be filtered
		// as noise and never reach the browser.
		if (line.type === "response" && line.command === "get_commands") {
			const cmds = (line.data as { commands?: unknown[] } | undefined)?.commands;
			deliver(session.ws, {
				type: "capabilities",
				commands: Array.isArray(cmds) ? (cmds as PiCommand[]) : [],
			});
			return;
		}

		// pi's `get_session_stats` response. We only forward the
		// `contextUsage` field (tokens / contextWindow / percent) — the
		// browser accumulates the cumulative token+cost totals itself from
		// per-turn message_end events, so resending them would just double-
		// count. contextUsage is undefined when pi can't compute it (no model,
		// or right after a compaction with no post-compaction reply yet); we
		// surface that as null so the client can render a neutral `?` state
		// instead of a stale bar. Intercepted here (before the success-ack
		// drop below) for the same reason as get_commands.
		if (line.type === "response" && line.command === "get_session_stats") {
			const data = line.data as
				| {
						contextUsage?: unknown;
						tokens?: {
							input: number;
							output: number;
							cacheRead: number;
							cacheWrite: number;
							total: number;
						};
						cost?: number;
				  }
				| undefined;
			deliver(session.ws, {
				type: "sessionStats",
				contextUsage: (data?.contextUsage ?? null) as ContextUsage | null,
				// Forward the cumulative token totals + cost too, so the client can
				// seed its display on a fresh page load instead of resetting to 0
				// (the client accumulates these live from message_end, but that
				// only captures events seen SINCE the page opened — a refresh wiped
				// everything before it). These are pi's ground-truth session totals.
				tokens: data?.tokens,
				cost: typeof data?.cost === "number" ? data.cost : undefined,
			});
			return;
		}

		// Pi's prompt preflight acknowledgement closes the gap between an
		// stdin write and agent_start. Never move/reap the owner in that gap.
		if (
			line.type === "response" &&
			typeof line.id === "string" &&
			session.pendingInstructions.has(line.id)
		) {
			const data =
				line.data && typeof line.data === "object" ? (line.data as Record<string, unknown>) : {};
			const disposition =
				data.disposition === "started" ||
				data.disposition === "queued" ||
				data.disposition === "handled"
					? data.disposition
					: undefined;
			const started =
				line.command === "prompt" && disposition !== "handled" && disposition !== "queued";
			const pending = session.pendingInstructions.get(line.id)!;
			if (pending.delivery) {
				deliver(pending.delivery.ws, {
					type: "sendResult",
					requestId: pending.delivery.requestId,
					accepted: line.success !== false,
					...(line.success !== false && disposition ? { disposition } : {}),
					...(line.success === false
						? { message: String(line.error ?? "Pi rejected the send") }
						: {}),
				});
				delete pending.delivery;
			}
			if (line.success !== false && started && !session.streaming) {
				pending.phase = "starting";
			} else {
				session.pendingInstructions.delete(line.id);
				if (!session.ws && !isWorking(session)) this.scheduleIdleReap(session);
			}
		}

		// Drop success acks (noise — pi's events are the real confirmation).
		// Fall through for success:false so failures reach the client: that
		// is what makes this a transparent pipe rather than a silent dropper.
		if (line.type === "response" && line.success !== false) return;

		if (line.type === "queue_update") {
			// Queue snapshots are state, not turn history. Keep only the latest,
			// even during compaction, and never replay stale intermediate queues.
			session.queueFrame = line;
			deliver(session.ws, { type: "event", event: browserEvent(line) });
			return;
		}

		if (
			line.type === "message_end" ||
			(line.type === "extension_ui_request" && line.statusKey === EXTERNAL_RUNNER_ACTIVITY_KEY)
		) {
			// The JSONL changed (a /cc run saves its steps without pi's
			// message_end). The next reconnect rebuilds the projection once;
			// later reconnects reuse that bounded live-session cache.
			session.replayMessages = null;
		}

		// Busy tracking + current-turn buffering. turn_start/turn_end are
		// the clean boundaries of an agent turn; between them the session
		// is immune to idle reaping. The current-turn buffer is replayed on
		// reattach to reconstruct an in-flight assistant message whose
		// `message_start` the client missed while disconnected.
		if (line.type === "compaction_start") {
			const reason =
				line.reason === "manual" || line.reason === "overflow" || line.reason === "threshold"
					? line.reason
					: "threshold";
			session.compaction = { reason, startedAt: Date.now() };
			if (session.idleTimer) {
				clearTimeout(session.idleTimer);
				session.idleTimer = null;
			}
			deliver(session.ws, { type: "event", event: { ...line, ...session.compaction } });
			return;
		}
		if (line.type === "compaction_progress") {
			const { phase, processedBytes, totalBytes } = line;
			if (
				session.compaction &&
				(phase === "history" || phase === "turn") &&
				typeof processedBytes === "number" &&
				typeof totalBytes === "number" &&
				Number.isSafeInteger(processedBytes) &&
				Number.isSafeInteger(totalBytes) &&
				processedBytes >= 0 &&
				totalBytes >= processedBytes
			) {
				session.compaction.progress = { phase, processedBytes, totalBytes };
				deliver(session.ws, { type: "event", event: line });
			}
			return;
		}
		if (line.type === "compaction_end") {
			const reason =
				line.reason === "manual" || line.reason === "overflow" || line.reason === "threshold"
					? line.reason
					: "threshold";
			const result =
				line.result && typeof line.result === "object"
					? (line.result as Record<string, unknown>)
					: null;
			if (result) {
				session.lastCompaction = {
					reason,
					...(typeof result.tokensBefore === "number" ? { tokensBefore: result.tokensBefore } : {}),
					...(typeof result.estimatedTokensAfter === "number"
						? { estimatedTokensAfter: result.estimatedTokensAfter }
						: {}),
					completedAt: Date.now(),
				};
				session.replayMessages = null;
			}
			session.compaction = null;
			if (!session.ws && !isWorking(session)) this.scheduleIdleReap(session);
			deliver(session.ws, {
				type: "event",
				event: { ...browserEvent(line), isStreaming: session.streaming },
			});
			return;
		}

		if (line.type === "agent_start") {
			// The agent run as a whole (possibly multiple turns). Mirror the
			// client's isStreaming so a tab refresh can recover it from the
			// server's `ready` (the browser's local copy is wiped on reload).
			session.streaming = true;
			for (const [id, pending] of session.pendingInstructions) {
				if (pending.phase === "starting") session.pendingInstructions.delete(id);
			}
			// A run may start before its first turn_start. Cancel cleanup at
			// the broadest work boundary so that window is protected too.
			if (session.idleTimer) {
				clearTimeout(session.idleTimer);
				session.idleTimer = null;
			}
		} else if (line.type === "agent_end") {
			void refreshSearchIndex();
			session.streaming = false;
			if (!session.ws && !isWorking(session)) this.scheduleIdleReap(session);
		}
		if (line.type === "turn_start") {
			session.busy = true;
			session.currentTurn = [line];
			// Work started — cancel any pending reap. A busy session is
			// never reaped, even if detached.
			if (session.idleTimer) {
				clearTimeout(session.idleTimer);
				session.idleTimer = null;
			}
		} else {
			if (session.busy) appendTurnEvent(session.currentTurn, line);
			if (line.type === "turn_end") {
				// In a multi-turn run, streaming remains true through the gap
				// before the next turn; cleanup waits for agent_end rather than
				// interrupting that gap.
				session.busy = false;
				if (!session.ws && !isWorking(session)) this.scheduleIdleReap(session);
			}
		}

		if (line.type === "session_info_changed") {
			session.name = typeof line.name === "string" ? line.name : undefined;
			for (const listener of this.sessionInfoChangedListeners) listener();
		}

		deliver(session.ws, { type: "event", event: browserEvent(line) });
	}

	/** pi resets the level on every model switch; re-apply the model's remembered level (else the chat's) and read back pi's clamp. */
	private restoreThinkingAfterModelSwitch(session: LiveSession): void {
		// A /think sent after the switch is already in flight and wins.
		if (session.pendingThinking) return;
		const level =
			readModelThinking(session.init.provider, session.init.modelId) ?? session.init.thinkingLevel;
		this.queueThinkingChange(session, level);
		session.pi.send({ type: "get_state" });
	}

	private sendNextThinkingChange(session: LiveSession): void {
		if (session.pendingThinking || session.pi.killed) return;
		const level = session.thinkingQueue.shift();
		if (!level) return;
		session.pendingThinking = level;
		session.pi.send({ type: "set_thinking_level", level });
	}

	/**
	 * Send `ready`, then replay catch-up state to the attached view:
	 *   1. the on-disk transcript — all completed messages so far (also
	 *      covers the resume-from-disk case and a full page reload).
	 *   2. if mid-turn, the buffered current-turn events that are not on
	 *      disk yet — reconstructs the in-flight assistant message exactly
	 *      (message_start, joined deltas, tool calls).
	 *
	 * The client's onTranscript is already a no-op when the replayed
	 * transcript matches what's on screen, so a silent same-session
	 * reconnect neither flickers nor double-renders.
	 */
	private sendReadyAndCatchup(session: LiveSession): void {
		const ws = session.ws;
		if (!ws) return;
		deliver(ws, {
			type: "ready",
			modelId: session.init.modelId,
			provider: session.init.provider,
			thinkingLevel: session.init.thinkingLevel,
			sessionId: session.sessionId,
			isStreaming: session.streaming,
			compaction: session.compaction,
		});
		const messages =
			session.replayMessages ??
			readPiSessionMessages(session.init.cwd ?? config.piCwd, session.sessionId);
		session.replayMessages = messages;
		if (messages.length > 0) {
			const payload: TranscriptPayload = { sessionId: session.sessionId, messages };
			deliver(ws, { type: "transcript", ...payload });
		}
		// Extension statuses (e.g. the per-chat /cc toggle) are state, not
		// events: the browser's copy is wiped on reload, so hand it the latest.
		for (const frame of session.statusFrames.values()) {
			deliver(ws, { type: "event", event: browserEvent(frame) });
		}
		// Only replay the turn buffer when genuinely mid-turn — once the
		// turn ended, the completed message is on disk and the transcript
		// above already delivered it. Replaying a finished turn would
		// double-render it.
		if (session.busy) {
			// Pi saves each message as it ends, so the transcript above may
			// already hold messages from this turn. Skip those (matched by role
			// and timestamp, consuming occurrences so legitimate repeats still
			// replay) and replay everything not yet on disk. A message that
			// ended but is not on disk yet is replayed rather than lost.
			const key = (message: Message | undefined) =>
				typeof message?.timestamp === "number" ? `${message.role}:${message.timestamp}` : null;
			const buffered = new Set<string>();
			for (const event of session.currentTurn) {
				const k = event.type === "message_start" ? key(event.message as Message) : null;
				if (k) buffered.add(k);
			}
			const saved = new Map<string, number>();
			for (const message of messages) {
				const k = key(message as Message);
				if (!k || message._acbInactiveBranch || !buffered.has(k)) continue;
				saved.set(k, (saved.get(k) ?? 0) + 1);
			}
			let skipping = false;
			for (const event of session.currentTurn) {
				if (event.type === "message_start") {
					const k = key(event.message as Message);
					const copies = k ? (saved.get(k) ?? 0) : 0;
					skipping = copies > 0;
					if (k && skipping) saved.set(k, copies - 1);
				}
				if (skipping && MESSAGE_EVENTS.has(String(event.type))) {
					if (event.type === "message_end") skipping = false;
					continue;
				}
				deliver(ws, { type: "event", event: browserEvent(event) });
			}
		}
		if (session.queueFrame) {
			deliver(ws, { type: "event", event: browserEvent(session.queueFrame) });
		}
	}

	/**
	 * Schedule a reap of an idle, detached session. A session is only
	 * reaped if, when the timer fires, it is STILL detached and neither a
	 * turn nor an agent run is active. Reattaching, agent_start, or
	 * turn_start cancels the timer. This is
	 * just cleanup (free the memory of a finished, forgotten session);
	 * it never interrupts active work.
	 */
	private scheduleIdleReap(session: LiveSession): void {
		if (session.idleTimer) return; // already scheduled
		if (!session.sessionId) return; // not ready yet — nothing to reap
		session.idleTimer = setTimeout(() => {
			session.idleTimer = null;
			if (!session.ws && !isWorking(session)) {
				log.info("idle session grace expired; reaping", { sessionId: session.sessionId });
				this.kill(session);
			}
		}, IDLE_GRACE_MS);
		// Don't keep the event loop alive just for reaping.
		safeUnref(session.idleTimer);
	}

	/**
	 * Send `get_state` on a bounded retry schedule until the session is
	 * ready. pi doesn't ack get_state until its AgentSession is
	 * constructed, so a single send isn't enough. Bounded attempts
	 * prevent an unbounded loop on a wedged child; the configurable default is
	 * 30s because cold restarts can resume multi-megabyte sessions while every
	 * extension initialises. The exit handler
	 * sends the error frame in that case.
	 *
	 * Also short-circuits when the child has died (`session.pi.killed`,
	 * which the exit handler in pi-process.ts flips to true the moment
	 * the child goes away). Without this check, the retry timer kept
	 * firing send() against a closed pipe for the full ~10s budget
	 * even after the exit handler had already sent the error frame.
	 * Today that wasted work is silent (the noop stdin error listener
	 * + send()'s killed-guard mean nothing observable happens), but it
	 * also means a dead-session detection took the full retry budget;
	 * this check makes the failure mode prompt and explicit.
	 */
	private requestSessionId(session: LiveSession): void {
		const intervalMs = 200;
		const maxAttempts = Math.ceil(config.piReadyTimeoutMs / intervalMs);
		let attempts = 0;
		const send = (): void => {
			if (session.ready || session.pi.killed) return;
			if (attempts >= maxAttempts) {
				// pi never answered get_state within the configured ceiling. Kill
				// it so it doesn't leak: a fresh child with no id yet is
				// invisible to the idle reaper (needs a session id) and was
				// previously missed by killAll() (only walked `entries`). The
				// `pending` set now keeps it reachable. Deliver the error to
				// the attached view BEFORE kill() nulls session.ws; the exit
				// handler's own !ready error frame then no-ops (deliver(null))
				// so the client gets exactly one message.
				log.warn("pi never became ready; killing", { pid: session.pi.pid });
				deliver(session.ws, {
					type: "error",
					message: `pi did not become ready within ~${Math.round(
						config.piReadyTimeoutMs / 1000,
					)}s; try reconnecting`,
				});
				this.kill(session);
				return;
			}
			attempts++;
			session.pi.send({ type: "get_state" });
			const t = setTimeout(send, intervalMs);
			safeUnref(t);
		};
		send();
	}
}

/** Process-wide singleton — one registry for the whole server. */
export const registry = new SessionRegistry();

/**
 * Send a message to whatever WebSocket is currently bound to a session
 * (or a raw ws). Guards on readyState and applies the backpressure
 * high-water check: if the socket has buffered more than
 * WS_BACKPRESSURE_HIGH_WATER bytes (a stuck/slow tab under heavy
 * streaming), we close the connection rather than let the buffer grow
 * unbounded into OOM. The browser reconnects and replays state.
 */
export function deliver(ws: PiSocket | null, msg: ServerMessage): void {
	if (!ws || ws.readyState !== ws.OPEN) return;
	let encoded: string;
	try {
		encoded = JSON.stringify(msg);
	} catch {
		return;
	}
	const bytes = Buffer.byteLength(encoded);
	if (bytes > WS_SINGLE_MESSAGE_MAX) {
		try {
			ws.send(
				JSON.stringify({
					type: "error",
					message: "server event omitted because it exceeded the transport limit",
				}),
			);
		} catch {
			/* socket may already be gone */
		}
		return;
	}
	if (ws.bufferedAmount + bytes > WS_BACKPRESSURE_HIGH_WATER) {
		try {
			ws.close(1011, "backpressure: client not draining");
		} catch {
			/* ignore */
		}
		return;
	}
	try {
		ws.send(encoded);
	} catch {
		/* socket may have closed between the check and the send */
	}
}

const MESSAGE_EVENTS = new Set(["message_start", "message_update", "message_end"]);
const DELTA_EVENTS = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

/**
 * Add one event to a turn's replay buffer without ever dropping one. Pi's
 * RPC `message_update` carries only the new fragment, so consecutive
 * fragments of the same content block are joined into one update, and a
 * tool's cumulative progress update replaces its previous one. The buffer
 * therefore grows with the turn's content, not its token count.
 */
export function appendTurnEvent(
	buffer: Record<string, unknown>[],
	event: Record<string, unknown>,
): void {
	const last = buffer[buffer.length - 1];
	if (event.type === "message_update" && last?.type === "message_update") {
		const prev = last.assistantMessageEvent as Record<string, unknown> | undefined;
		const next = event.assistantMessageEvent as Record<string, unknown> | undefined;
		if (
			prev &&
			next &&
			prev.type === next.type &&
			prev.contentIndex === next.contentIndex &&
			DELTA_EVENTS.has(String(next.type)) &&
			typeof prev.delta === "string" &&
			typeof next.delta === "string"
		) {
			buffer[buffer.length - 1] = {
				...event,
				assistantMessageEvent: { ...next, delta: prev.delta + next.delta },
			};
			return;
		}
	}
	if (event.type === "tool_execution_update") {
		for (let i = buffer.length - 1; i >= 0; i--) {
			const prior = buffer[i];
			if (prior?.type === "tool_execution_update" && prior.toolCallId === event.toolCallId) {
				buffer[i] = event;
				return;
			}
		}
	}
	buffer.push(event);
}

/** Convenience: deliver an error frame to the bound ws. */
export function deliverError(ws: PiSocket | null, message: string): void {
	deliver(ws, { type: "error", message });
}
