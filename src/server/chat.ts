import { deleteIndexedSession } from "./search/index.js";
/**
 * WebSocket endpoint: /api/chat
 *
 * Thin pipe between a browser WebSocket and a `pi --mode rpc` child
 * process. The server:
 *   1. accepts a WS connection
 *   2. waits for the client's first `init` message (provider, model,
 *      thinking level, optional sessionId to resume)
 *   3. asks the session registry for a session — reattaching to a
 *      still-live one if `init.sessionId` matches, otherwise spawning
 *      a fresh `pi --mode rpc` child (see session-registry.ts)
 *   4. forwards every parsed NDJSON line from `pi`'s stdout to the
 *      browser as `{type:"event", event:<line>}` — verbatim, the same
 *      event stream the TUI would see
 *   5. translates client messages into `pi` RPC commands and writes
 *      them to the child's stdin
 *   6. on disconnect, DETACHES rather than kills the child — the agent
 *      keeps running. The registry reaps it only after it has gone idle
 *      (turn ended) AND stayed unattached past a grace period, so
 *      backgrounding the tab on Android no longer interrupts work.
 *
 * Session resume / new-session respawn the child. The server replays
 * the prior transcript as a single `{type:"transcript", ...}` server
 * message before the live events flow; a reattach to a mid-turn
 * session also replays the buffered current-turn events.
 *
 * This is the whole "agent" — the actual coding-agent logic is running
 * inside the `pi` subprocess. The agentchatbox server is the transport
 * layer, nothing more. The registry makes that transport reattachable;
 * it does not add agent logic.
 */

import { spawn } from "node:child_process";
import type { Server as HttpServer, IncomingMessage } from "node:http";
import { join, resolve } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";
import type {
	ClientMessage,
	ProjectSummary,
	ServerMessage,
	SessionSummary,
} from "../shared/protocol.js";
import { recordTransportStop } from "../shared/transport-state.js";
import { config, getServerApiKey } from "./config.js";
import { log } from "./logger.js";
import { readModelThinking, saveModelThinking } from "./model-thinking.js";
import { modelsCache, pickBootProbe } from "./models-cache.js";
import type { ProjectRecord } from "./projects.js";
import {
	createProject,
	deleteProject,
	GLOBAL_PROJECT_ID,
	getProject,
	listProjects,
	projectIdForCwd,
	reorderProjects,
	updateProject,
} from "./projects.js";
import { resolvePromptImages } from "./prompt-images.js";
import { ProtocolError, parseClientMessage } from "./protocol-validation.js";
import { isAllowedWsOrigin, isAuthenticatedRequest } from "./security.js";
import { sessionDelegation } from "./session-delegations.js";
import {
	deletePiSession,
	findSessionCwd,
	forkPiSession,
	listAllSessions,
	type MoveSessionResult,
	movePiSession,
	setPiSessionName,
} from "./session-list.js";
import { setPinned } from "./session-pins.js";
import {
	deliver,
	deliverError,
	type InitMessage,
	isWorking,
	type LiveSession,
	type PiSocket,
	registry,
} from "./session-registry.js";
import { safeUnref } from "./util.js";

/**
 * Heartbeat interval. Every connection gets a ws-level ping every
 * HEARTBEAT_INTERVAL_MS; if no pong comes back before the next tick we
 * terminate the socket. This is what catches the Android case: when the
 * OS backgrounds the tab it suspends JS, so the browser stops responding
 * to ping frames, and we forcibly close the dead connection so the
 * registry can detach the view (NOT kill the agent). The client's own
 * watchdog also pings at the app level.
 */
const HEARTBEAT_INTERVAL_MS = 20_000;

// Module-level reference to the chat WS server, set once in mountChatWs.
// Used by broadcastSessions to push an updated session list to every
// connected client (e.g. after a pin toggle, so all devices sync).
let chatWss: WebSocketServer | null = null;

// Server shutdown is driven from the entry point (index.ts), which owns
// the single SIGTERM listener for the process. We expose shutdownChatWs()
// so index.ts can SIGTERM every live child there, alongside server.close().
// Registering `process.on("SIGTERM")` here was an import-time side effect
// that accumulated one listener per module evaluation (tripping
// MaxListenersExceededWarning under the test suite, which re-imports this
// module once per test file) and duplicated index.ts's handler.
export function shutdownChatWs(): void {
	registry.killAll();
	if (!chatWss) return;
	// Upgraded sockets are not closed by http.Server.close(). Terminate them
	// explicitly so an intentional service restart does not sit on the forced
	// shutdown timer; browsers reconnect normally after the listener returns.
	for (const client of chatWss.clients) client.terminate();
	chatWss.close();
	chatWss = null;
}

export type WorkerCrashRecoveryRunner = (workerId: string, onDone: () => void) => void;

const WORKER_RECOVERY_SCRIPT = resolve(
	import.meta.dirname,
	"..",
	"..",
	"extensions",
	"delegate",
	"recovery.mjs",
);

function spawnWorkerCrashRecovery(workerId: string, onDone: () => void): void {
	const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(config.port) };
	delete env.AGENTCHATBOX_PROXY_TOKEN;
	delete env.AGENTCHATBOX_PROXY_TOKEN_FILE;
	delete env.AGENTCHATBOX_INTERNAL_TOKEN;
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		onDone();
	};
	try {
		const child = spawn(process.execPath, [WORKER_RECOVERY_SCRIPT, "--worker", workerId], {
			stdio: "ignore",
			env,
		});
		child.once("error", (err) => {
			log.error("delegated worker crash recovery spawn failed", {
				sessionId: workerId,
				error: err.message,
			});
			finish();
		});
		child.once("close", finish);
		child.unref();
	} catch (err) {
		log.error("delegated worker crash recovery spawn threw", {
			sessionId: workerId,
			error: err instanceof Error ? err.message : String(err),
		});
		finish();
	}
}

export function mountChatWs(
	server: HttpServer,
	options?: { recoverCrashedWorker?: WorkerCrashRecoveryRunner },
): void {
	const wss = new WebSocketServer({
		server,
		path: "/api/chat",
		maxPayload: config.wsMaxPayloadBytes,
		perMessageDeflate: false,
		verifyClient: (
			info: { origin: string; req: IncomingMessage },
			done: (result: boolean, code?: number, message?: string) => void,
		) => {
			if (!isAllowedWsOrigin(info.origin) || !isAuthenticatedRequest(info.req)) {
				done(false, 403, "Forbidden");
				return;
			}
			done(true);
		},
	});
	chatWss = wss;
	// pi owns session naming. Whenever it reports a normal
	// session_info_changed event (manual /name or an extension such as
	// auto-title), rebroadcast the derived summaries to every browser. Defer
	// briefly because pi emits the event immediately before its JSONL append is
	// guaranteed visible; an eager scan can otherwise rebroadcast the old title.
	let sessionInfoBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
	const unsubscribeSessionInfo = registry.onSessionInfoChanged(() => {
		if (sessionInfoBroadcastTimer) clearTimeout(sessionInfoBroadcastTimer);
		sessionInfoBroadcastTimer = setTimeout(() => {
			sessionInfoBroadcastTimer = null;
			broadcastSessions();
		}, 50);
	});

	// When a working delegated worker exits unexpectedly, hand its id to the
	// delegate extension's single-worker recovery CLI so it can either perform
	// its one bounded resume or settle/report honestly instead of hanging.
	const inFlightCrashRecovery = new Set<string>();
	const recoverWorker = options?.recoverCrashedWorker ?? spawnWorkerCrashRecovery;
	const unsubscribeUnexpectedExit = registry.onUnexpectedExit(({ sessionId }) => {
		if (inFlightCrashRecovery.has(sessionId)) return;
		if (sessionDelegation(sessionId)?.status !== "working") return;
		inFlightCrashRecovery.add(sessionId);
		recoverWorker(sessionId, () => {
			inFlightCrashRecovery.delete(sessionId);
			broadcastSessions();
		});
	});

	// Server-wide heartbeat. pings every client on a fixed cadence and
	// terminates any that haven't ponged back within the timeout. Each
	// connection also tracks `isAlive` flipped to false on ping and back
	// to true on the pong handler below. Terminating a socket here triggers
	// its close handler → registry.detach — the agent survives.
	const heartbeatTimer = setInterval(() => {
		for (const ws of wss.clients) {
			const s = ws as PiSocket & { isAlive?: boolean };
			if (s.isAlive === false) {
				// No pong since last ping — the client is gone (Android
				// suspended the tab, network dropped, etc.). Terminate so
				// the registry detaches; the agent is NOT killed.
				try {
					ws.terminate();
				} catch {
					/* ignore */
				}
				continue;
			}
			s.isAlive = false;
			try {
				ws.ping();
			} catch {
				/* socket may have just closed */
			}
		}
	}, HEARTBEAT_INTERVAL_MS);
	// Don't keep the event loop alive just for the heartbeat.
	safeUnref(heartbeatTimer);

	wss.on("connection", (ws: WebSocket, _req: IncomingMessage) => {
		const s = ws as PiSocket & { isAlive?: boolean };
		if (wss.clients.size > config.maxWsConnections) {
			ws.close(1013, "too many connections");
			return;
		}
		s.isAlive = true;
		// Browser automatically replies to ping frames with pong. Flip
		// isAlive back so the next heartbeat cycle doesn't terminate us.
		ws.on("pong", () => {
			s.isAlive = true;
		});
		// Also send an app-level ping so the client watchdog (which only
		// sees application messages, not ping frames) can measure liveness
		// independently of the ws library's frame-level pings.
		const appPing = setInterval(() => {
			send(ws as PiSocket, { type: "ping" });
		}, HEARTBEAT_INTERVAL_MS);
		ws.on("close", () => clearInterval(appPing));

		handleConnection(s);
	});

	wss.on("close", () => {
		clearInterval(heartbeatTimer);
		if (sessionInfoBroadcastTimer) clearTimeout(sessionInfoBroadcastTimer);
		unsubscribeSessionInfo();
		unsubscribeUnexpectedExit();
		inFlightCrashRecovery.clear();
		chatWss = null;
	});

	log.info("chat ws listening", { path: "/api/chat", piCwd: config.piCwd });
}

/**
 * The single source of truth for the live session bound to a WS
 * connection. Stashed on the ws object as `ws._session` (set by
 * registry.attach) so every handler reads the same reference.
 */
// (PiSocket._session is declared in session-registry.ts.)

function rejectInstruction(
	ws: PiSocket,
	msg: Extract<ClientMessage, { type: "prompt" }>,
	message: string,
): void {
	if (msg.requestId)
		deliver(ws, { type: "sendResult", requestId: msg.requestId, accepted: false, message });
	else deliverError(ws, message);
}

function attachInitialSession(ws: PiSocket, first: Extract<ClientMessage, { type: "init" }>): void {
	// Client input never supplies cwd; that trust decision is derived server-side
	// from a known project/session below.
	const init: InitMessage = {
		provider: first.provider,
		modelId: first.modelId,
		thinkingLevel: first.thinkingLevel,
		...(first.sessionId ? { sessionId: first.sessionId } : {}),
	};

	// Reattach to a still-live session if the client named one (the
	// normal reconnect path), otherwise spawn a fresh child. Binding the
	// ws sends `ready` + catch-up immediately if the session is already
	// up (reattach), or once `get_state` reports back (fresh spawn).
	//
	// For a BRAND-NEW session (no sessionId — a freshly opened tab),
	// override the client's model/provider/thinking with the Global
	// project's configured defaults. With no model selected by the browser,
	// choose a provider Pi is configured to use, even on a cold server.
	let defaulted = resolveInitDefaults(resolveInitCwd(init), getProject(GLOBAL_PROJECT_ID));
	if (
		defaulted.provider === "auto" ||
		(!defaulted.sessionId && !getServerApiKey(defaulted.provider))
	) {
		const available = modelsCache.get().find(({ provider }) => getServerApiKey(provider));
		const fallback = available
			? { provider: available.provider, modelId: available.id }
			: pickBootProbe();
		if (!fallback) throw new ProtocolError("no authenticated model is available");
		defaulted = { ...defaulted, ...fallback };
	}
	// A level the user set for this model beats the project defaults.
	const resolvedInit = defaulted.sessionId
		? defaulted
		: {
				...defaulted,
				thinkingLevel:
					readModelThinking(defaulted.provider, defaulted.modelId) ?? defaulted.thinkingLevel,
			};
	registry.attach(registry.acquire(resolvedInit), ws);
}

function handleConnection(ws: PiSocket): void {
	let initialised = false;
	function failInit(error: unknown): void {
		clearTimeout(initTimer);
		const message = error instanceof Error ? error.message : String(error);
		deliverError(ws, `failed to start session: ${message}`);
		ws.close();
	}
	const initTimer = setTimeout(
		() => failInit(new ProtocolError("timed out waiting for init")),
		10_000,
	);
	// A socket-level error is followed by close (including during init).
	ws.on("error", () => ws.terminate());

	// Handle subsequent client messages in arrival order. Image references are
	// resolved asynchronously from the private upload store; serialising the
	// dispatch keeps a prompt followed immediately by Abort/Steer in the same
	// order the browser sent it.
	let messageQueue = Promise.resolve();
	let pendingSwitches = 0;
	const reportDispatchError = (err: unknown, switching = false) => {
		const message = err instanceof Error ? err.message : String(err);
		log.error("client message handler threw", { error: message });
		deliverError(
			ws,
			switching
				? "could not switch session; current session is still active: internal server error"
				: "internal server error",
		);
	};
	ws.on("message", (raw) => {
		if (ws.readyState !== ws.OPEN) return;
		let msg: ClientMessage;
		try {
			msg = parseClientMessage(JSON.parse(raw.toString()) as unknown);
		} catch (error) {
			if (initialised) protocolViolation(ws, error);
			else failInit(error);
			return;
		}
		if (!initialised) {
			clearTimeout(initTimer);
			// Bind synchronously: ws can emit the next frame from the same TCP
			// read before a promise continuation runs. Pi readiness is separate.
			try {
				if (msg.type !== "init") throw new ProtocolError('expected first message to be "init"');
				attachInitialSession(ws, msg);
				initialised = true;
			} catch (error) {
				failInit(error);
			}
			return;
		}
		const isSwitch = msg.type === "newSession" || msg.type === "resumeSession";
		if (isSwitch) pendingSwitches++;
		// Remember the state at receipt, not just at dispatch: a candidate can
		// fail synchronously before an already-queued prompt reaches the handler.
		const duringSwitch = pendingSwitches > 0 && msg.type === "prompt";
		const activeSessionId = ws._session?.sessionId ?? ws._lastInit?.sessionId;
		const duringMutation =
			msg.type === "prompt" && !!activeSessionId && registry.isMutating(activeSessionId);
		const ingress = msg.type === "prompt" ? ws._session : null;
		if (ingress) ingress.pendingIngress++;
		messageQueue = messageQueue
			.then(async () => {
				if ((duringSwitch || duringMutation) && msg.type === "prompt") {
					rejectInstruction(ws, msg, "session is switching; wait until it is ready before sending");
					return;
				}
				// Read the CURRENTLY bound session, not the session captured at init.
				const current = ws._session;
				if (!current) {
					if ((msg.type === "resumeSession" || msg.type === "newSession") && ws._lastInit) {
						const operation = switchFromUnbound(ws, msg, ws._lastInit);
						void operation
							.catch((err) => reportDispatchError(err, true))
							.finally(() => pendingSwitches--);
						return;
					}
					if (isSwitch) pendingSwitches--;
					if (msg.type === "prompt") rejectInstruction(ws, msg, "no active session");
					else deliverError(ws, "no active session");
					return;
				}
				const operation = onClientMessage(ws, msg, current);
				if (isSwitch) {
					// Do not block Abort or other commands while a child starts.
					void operation
						.catch((err) => reportDispatchError(err, true))
						.finally(() => pendingSwitches--);
				} else await operation;
			})
			.catch((err) => {
				if (isSwitch) pendingSwitches--;
				if (msg.type === "prompt" && msg.requestId) {
					log.error("client instruction handler threw", { error: String(err) });
					rejectInstruction(ws, msg, "send was not confirmed; check the chat before retrying");
				} else reportDispatchError(err, isSwitch);
			})
			.finally(() => {
				if (ingress) {
					ingress.pendingIngress--;
					registry.releaseUnattached(ingress);
				}
			});
	});

	// Detach on disconnect — the agent keeps running. The registry reaps
	// it later only if it goes idle and stays unattached. This is the line
	// that used to read `ws._pi?.kill()` and interrupted every phone lock.
	ws.on("close", () => {
		clearTimeout(initTimer);
		const bound = ws._session;
		if (bound) registry.detach(bound, ws);
	});
}

// ---------------------------------------------------------------------------
// Client message dispatch
// ---------------------------------------------------------------------------

async function onClientMessage(
	ws: PiSocket,
	msg: ClientMessage,
	session: LiveSession,
): Promise<void> {
	const pi = session.pi;

	// A switch starts the candidate asynchronously; the socket still points at
	// the old child until it is ready. Never route a new instruction there.
	if (ws._switching && msg.type === "prompt") {
		rejectInstruction(ws, msg, "session is switching; wait until it is ready before sending");
		return;
	}

	switch (msg.type) {
		case "init": {
			// A second `init` from the same client is a protocol violation —
			// the spec says `init` is only the first message. Ignore
			// silently; the original session keeps running.
			break;
		}
		case "prompt": {
			let imageContent: Awaited<ReturnType<typeof resolvePromptImages>>;
			try {
				imageContent = await resolvePromptImages(msg.images);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				rejectInstruction(ws, msg, `could not send image: ${message}`);
				break;
			}
			// Image resolution is asynchronous: another tab may have moved or
			// deleted this session while it was reading an upload. Never write
			// into the old child's dead stdin or the wrong current binding.
			if (registry.isMutating(session.sessionId) || pi.killed || ws._session !== session) {
				const reason =
					!ws._session && !ws._switching && !registry.isMutating(session.sessionId)
						? "no active session"
						: "session is switching; wait until it is ready before sending";
				rejectInstruction(ws, msg, reason);
				break;
			}
			// Translate /uploads/<file> web URLs to absolute filesystem paths
			// so pi's read tool can access uploaded files. The browser
			// inserts markdown links like [/uploads/<uuid>.csv] in the
			// prompt, but pi treats the path literally — /uploads/ doesn't
			// exist on disk; the files live in config.uploadsDir. Image
			// links are reduced to a bare label when their bytes also ride
			// in the structured `images` field (see rewriteUploadUrls).
			const hasImages = imageContent !== undefined && imageContent.length > 0;
			const message = rewriteUploadUrls(msg.text, hasImages);
			registry.sendInstruction(
				session,
				{
					type: "prompt",
					message,
					...(hasImages ? { images: imageContent } : {}),
					...(msg.streamingBehavior ? { streamingBehavior: msg.streamingBehavior } : {}),
				},
				msg.requestId ? { ws, requestId: msg.requestId } : undefined,
			);
			break;
		}
		case "abort": {
			try {
				if (session.sessionId)
					recordTransportStop(`http://127.0.0.1:${config.port}`, session.sessionId);
			} finally {
				pi.send({ type: "abort" }); // A full disk must never prevent stopping execution.
			}
			break;
		}
		case "compact": {
			if (session.compaction) {
				send(ws, { type: "error", message: "This chat is already compacting." });
				break;
			}
			// Pi owns the compaction lifecycle and streams its progress.
			pi.send({
				type: "compact",
				...(msg.customInstructions ? { customInstructions: msg.customInstructions } : {}),
			});
			break;
		}
		case "abortRetry": {
			// Cancel an in-flight auto-retry backoff (the CLI's "interrupt to
			// cancel" during a retry countdown). Mirrors pi rpc's
			// `abort_retry` command — pure forwarding, no server logic.
			try {
				if (session.sessionId)
					recordTransportStop(`http://127.0.0.1:${config.port}`, session.sessionId);
			} finally {
				pi.send({ type: "abort_retry" });
			}
			break;
		}
		case "setModel": {
			// Stash the request in session.pendingModel and send the RPC.
			// Do NOT update session.init here — that is the job of
			// session-registry.ts's onEvent, which only mutates init when
			// pi's `set_model` response comes back with `success: true`.
			// The old optimistic update was the bug behind silent-fail
			// model switches: when pi rejected an id (e.g. a model
			// advertised in EXTRA_MODELS but not registered with pi's
			// model-registry, or a typo), session.init was already
			// pointing at the rejected model, so a refresh/reconnect
			// made the picker lie about the current model and the next
			// prompt still went to the old one.
			session.pendingModel = { provider: msg.provider, modelId: msg.modelId };
			pi.send({ type: "set_model", provider: msg.provider, modelId: msg.modelId });
			break;
		}
		case "extensionUiResponse": {
			// Forward the browser's response to a pi extension_ui_request
			// dialog (select/confirm/input) straight to pi's stdin. This is
			// the generic relay — pi extensions ask the user questions via
			// ctx.ui.select() etc., ACB renders the dialog in the browser,
			// and the answer flows back through this channel. No server-side
			// logic; pure transport.
			pi.send({
				type: "extension_ui_response",
				id: msg.id,
				...(msg.value !== undefined ? { value: msg.value } : {}),
				...(msg.confirmed !== undefined ? { confirmed: msg.confirmed } : {}),
				...(msg.cancelled ? { cancelled: true } : {}),
			});
			break;
		}
		case "setThinking": {
			// Unlike set_model, pi's acknowledgement carries no selected value
			// or request id. The registry serializes rapid clicks so each response
			// can be matched to the exact level it confirms.
			registry.queueThinkingChange(session, msg.level);
			saveModelThinking(session.init.provider, session.init.modelId, msg.level);
			break;
		}
		case "renameSession": {
			pi.send({ type: "set_session_name", name: msg.name });
			break;
		}
		case "renameSessionById": {
			if (registry.isMutating(msg.sessionId)) {
				deliverError(ws, "could not rename session while it is being moved or deleted");
				break;
			}
			// A live Pi owns its in-memory leaf. Never append behind its back:
			// it would lose the new entry when it next writes to the transcript.
			const owner = registry.liveFor(msg.sessionId);
			if (owner) {
				if (!owner.ready || owner.pi.killed) {
					deliverError(ws, "could not rename session while it is starting or stopping");
				} else if (!msg.name.trim()) {
					// Pi's RPC rejects empty names; clearing remains available when
					// the chat is closed, using the safe inactive-session path.
					deliverError(ws, "close the chat before clearing its name");
				} else {
					owner.pi.send({ type: "set_session_name", name: msg.name });
				}
				break;
			}
			const renameCwd = findSessionCwd(msg.sessionId, projectCwds()) ?? config.piCwd;
			if (!setPiSessionName(renameCwd, msg.sessionId, msg.name)) {
				deliverError(ws, "could not safely rename session; open the chat and try again");
				break;
			}
			broadcastSessions();
			break;
		}
		case "setSessionPinned": {
			// Pin state is agentchatbox UI state, not pi state — there is no
			// pi RPC for it, so we persist it ourselves (data/pins.json) and
			// rebroadcast the session list to EVERY connected client so the
			// pin/unpin syncs across all browsers/devices live, not just the
			// one that made the change. (Session rename, by contrast, rides
			// pi's set_session_name and shows up everywhere via the JSONL.)
			setPinned(msg.sessionId, msg.pinned);
			broadcastSessions();
			break;
		}
		case "deleteSession": {
			// Deletion is asynchronous because a live pi child must finish its
			// graceful shutdown (and final JSONL flush) before the transcript is
			// unlinked. Keep dispatch non-blocking; the helper catches and reports
			// every failure itself.
			void deleteSessionAndTranscript(ws, msg.sessionId);
			break;
		}
		case "forkSession": {
			// Fork the source session's JSONL into a new session file (a
			// truncated copy of pi's own persistence format — see
			// forkPiSession). Tell the requesting client the new id so it
			// can resumeSession the fork; broadcast the session list so
			// every sidebar picks up the new chat. No agent logic here —
			// just filesystem copying + routing, the transport layer's job.
			const cwd = findSessionCwd(msg.sessionId, projectCwds()) ?? config.piCwd;
			const newId = forkPiSession(cwd, msg.sessionId, msg.messageCount);
			if (!newId) {
				deliverError(ws, "could not fork session (source session not found)");
				break;
			}
			send(ws, { type: "forked", sessionId: newId });
			broadcastSessions();
			break;
		}
		case "moveSession": {
			// Re-file a conversation under another project folder. Async
			// because the session may currently be bound to a live `pi` child
			// that has to shut down (and flush) before its transcript file
			// moves; the helper reports its own failures.
			void moveSessionToProject(ws, session, msg.sessionId, msg.projectId);
			break;
		}
		// --- Projects -------------------------------------------------------
		case "listProjects": {
			send(ws, { type: "projects", projects: listProjects() as ProjectSummary[] });
			break;
		}
		case "createProject": {
			createProject({
				name: msg.name,
				icon: msg.icon,
				instructions: msg.instructions,
				defaultModelId: msg.defaultModelId,
				defaultProvider: msg.defaultProvider,
				defaultThinkingLevel: msg.defaultThinkingLevel,
			});
			broadcastProjects();
			broadcastSessions();
			break;
		}
		case "updateProject": {
			updateProject(msg.id, {
				name: msg.name,
				icon: msg.icon,
				instructions: msg.instructions,
				defaultModelId: msg.defaultModelId,
				defaultProvider: msg.defaultProvider,
				defaultThinkingLevel: msg.defaultThinkingLevel,
			});
			broadcastProjects();
			break;
		}
		case "deleteProject": {
			deleteProject(msg.id);
			broadcastProjects();
			broadcastSessions();
			break;
		}
		case "reorderProjects": {
			reorderProjects(msg.order);
			broadcastProjects();
			break;
		}
		case "listSessions": {
			const sessions = gatherSessions();
			send(ws, { type: "sessions", sessions });
			break;
		}
		case "getCapabilities": {
			// Pure forward: ask the live pi child for its loaded commands /
			// skills / extensions. The response is reshaped to
			// {type:"capabilities"} in session-registry.ts (it must be
			// intercepted there because a `response` with success:true would
			// otherwise be dropped as a noisy ack before reaching the client).
			session.pi.send({ type: "get_commands" });
			break;
		}
		case "getSessionStats": {
			// Pure forward: ask pi for `get_session_stats` so the browser can
			// render the context-window fill meter. The response is reshaped
			// to {type:"sessionStats"} in session-registry.ts (same
			// success-ack-interception reason as getCapabilities above).
			session.pi.send({ type: "get_session_stats" });
			break;
		}
		case "newSession": {
			return replaceSession(
				ws,
				session,
				buildNewSessionInit(session.init, msg.projectId),
				msg.preservePrevious,
			);
		}
		case "resumeSession": {
			return replaceSession(
				ws,
				session,
				buildResumeSessionInit(session.init, msg.sessionId),
				msg.preservePrevious,
			);
		}
		default: {
			// Exhaustiveness check.
			const _exhaustive: never = msg;
			void _exhaustive;
		}
	}
}

function buildNewSessionInit(base: InitMessage, projectId?: string): InitMessage {
	// `projectId` selects which project folder the new `pi` runs in (defaults to
	// Global); pi auto-loads that folder's AGENTS.md as instructions. When no
	// projectId is given, fall back to the Global project so "+ New chat"
	// respects its configured default model instead of silently inheriting the
	// current session's model.
	const project = projectId ? getProject(projectId) : getProject(GLOBAL_PROJECT_ID);
	const cwd = project?.cwd ?? config.piCwd;
	const provider = project?.defaultProvider ?? base.provider;
	const modelId = project?.defaultModelId ?? base.modelId;
	return {
		provider,
		modelId,
		thinkingLevel:
			readModelThinking(provider, modelId) ?? project?.defaultThinkingLevel ?? base.thinkingLevel,
		cwd,
	};
}

function buildResumeSessionInit(base: InitMessage, sessionId: string): InitMessage {
	const cwd = findSessionCwd(sessionId, projectCwds());
	return {
		provider: base.provider,
		modelId: base.modelId,
		thinkingLevel: base.thinkingLevel,
		sessionId,
		cwd: cwd ?? config.piCwd,
	};
}

function switchFromUnbound(
	ws: PiSocket,
	msg: Extract<ClientMessage, { type: "newSession" | "resumeSession" }>,
	lastInit: InitMessage,
): Promise<void> {
	const init =
		msg.type === "newSession"
			? buildNewSessionInit(lastInit, msg.projectId)
			: buildResumeSessionInit(lastInit, msg.sessionId);
	return replaceSession(ws, null, init, msg.preservePrevious);
}

/**
 * Transactionally swap the ws from one session to another (newSession /
 * resumeSession). The current child stays attached and usable while the
 * candidate starts. Only after pi proves the candidate is ready by returning
 * a real session id do we detach/kill the old child and bind the replacement.
 * A missing provider key, spawn failure, or pre-ready child exit therefore
 * leaves the current session untouched instead of stranding the browser.
 */
async function replaceSession(
	ws: PiSocket,
	old: LiveSession | null,
	init: InitMessage,
	preservePrevious = false,
	mutationToken?: symbol,
): Promise<void> {
	if (ws._switching) {
		deliverError(ws, "a session switch is already in progress");
		return;
	}
	ws._switching = true;
	let next: LiveSession | null = null;
	try {
		next = registry.acquire(init, mutationToken);
		if (old && next === old) return;

		await registry.waitUntilReady(next);

		// The socket may have closed or been displaced by another tab while
		// the candidate was starting. Never steal it back after that race.
		if (ws.readyState !== ws.OPEN || (ws._session ?? null) !== old) {
			registry.releaseUnattached(next);
			return;
		}

		if (old) registry.detach(old, ws);
		try {
			registry.attach(next, ws);
		} catch (err) {
			// attach is synchronous, but preserve the old binding if a future
			// transport check ever makes it throw.
			if (old) registry.attach(old, ws);
			throw err;
		}
		if (old && old.sessionId !== next.sessionId) {
			log.info("browser switched chat", {
				fromSessionId: old.sessionId,
				toSessionId: next.sessionId,
				action: init.sessionId ? "resumeSession" : "newSession",
			});
		}
		// Viewing another thread need not cancel work in the previous one.
		// Existing callers retain their explicit replacement semantics by default.
		if (old && !preservePrevious) registry.kill(old);
	} catch (err) {
		// A failed candidate is unattached; terminate it so a never-ready
		// process cannot linger in the registry. Natural exits are already
		// marked killed, making this cleanup idempotent.
		if (next && next !== old && !next.ready) registry.kill(next);
		const message = err instanceof Error ? err.message : String(err);
		log.warn("session replacement failed", {
			sessionId: old?.sessionId ?? init.sessionId,
			error: message,
		});
		if (!old && (ws._session ?? null) === null && mutationToken) {
			// A move has already stopped the previous owner. Do not leave this
			// view stranded without a session.
			deliverError(ws, `could not reopen session after move: ${message}; reconnecting`);
			try {
				ws.close(1011, "session replacement failed");
			} catch {
				/* socket may already be closed */
			}
		} else if (!old && (ws._session ?? null) === null) {
			deliverError(ws, `could not switch session: ${message}`);
		} else if (old && ws._session === old && old.pi.killed) {
			ws._session = null;
			deliverError(ws, `could not reopen session after move: ${message}; reconnecting`);
			try {
				ws.close(1011, "session replacement failed");
			} catch {
				/* socket may already be closed */
			}
		} else if (old && ws._session === old) {
			deliverError(ws, `could not switch session; current session is still active: ${message}`);
		}
	} finally {
		ws._switching = false;
	}
}

/**
 * Re-file a conversation under another project folder (sidebar "move to
 * project"). A session's project is derived from its recorded cwd, and pi
 * keeps each session as `--<cwd>--/<stamp>_<id>.jsonl`, so the move is:
 * stop any live child, relocate + rewrite the JSONL, then continue the
 * conversation in the new folder.
 *
 * Ordering matters. A live `pi` child appends to its JSONL by path, so it
 * must be terminated (and allowed to flush) BEFORE the file moves, exactly
 * as deletion does. If anything then fails we put the child back where it
 * was, so a failed move never leaves a tab with a dead chat. On success
 * every view that had the conversation open is re-attached to it in the new
 * cwd — the requesting tab keeps its chat, now running in the target
 * project (and therefore loading that project's AGENTS.md).
 */
async function moveSessionToProject(
	ws: PiSocket,
	bound: LiveSession,
	sessionId: string,
	projectId: string,
): Promise<void> {
	const mutation = registry.beginMutation(sessionId);
	if (!mutation) {
		deliverError(ws, "could not move conversation: session is already being moved or deleted");
		return;
	}
	try {
		const project = getProject(projectId);
		if (!project) {
			deliverError(ws, "could not move conversation: unknown project");
			return;
		}

		// Read-committed liveness probe: the session may be bound to a child
		// (this tab, or another one), which must be stopped first.
		const live = registry.liveFor(sessionId);
		if (live?.ws?._switching || (live && !live.ready && !live.pi.killed)) {
			deliverError(ws, "could not move conversation while it is opening or switching");
			return;
		}
		if (live && isWorking(live)) {
			deliverError(ws, "could not move conversation: it is still running — stop it first");
			return;
		}
		const view = live?.ws ?? null;
		const fromCwd = live?.init.cwd ?? findSessionCwd(sessionId, projectCwds());
		if (!fromCwd) {
			deliverError(
				ws,
				"could not move conversation: its transcript is not on disk yet (send a message first)",
			);
			return;
		}
		if (resolve(fromCwd) === resolve(project.cwd)) {
			deliverError(ws, `conversation is already in ${project.name}`);
			return;
		}

		if (view) deliver(view, { type: "sessionMoving", sessionId });
		const stopped = live ? await registry.terminateById(sessionId) : null;

		// Model/provider/thinking carry over from the session's own child when
		// it had one, else from the caller's current chat — same rule resume
		// uses. Only `cwd` changes.
		const source = stopped?.init ?? bound.init;
		const resumeInit = (cwd: string): InitMessage => ({
			provider: source.provider,
			modelId: source.modelId,
			thinkingLevel: source.thinkingLevel,
			sessionId,
			cwd,
		});

		const result = movePiSession(fromCwd, sessionId, project.cwd);
		if (result !== "moved") {
			// Put a stopped conversation back the way we found it.
			if (stopped && view && view.readyState === view.OPEN && !view._session)
				await replaceSession(view, null, resumeInit(fromCwd), false, mutation);
			deliverError(ws, moveFailureMessage(result, project.name));
			return;
		}

		// Re-home whoever had it open onto the moved session (kill() already
		// unbound view._session, so only re-home if nothing else claimed it).
		if (view && stopped && view.readyState === view.OPEN && !view._session) {
			await replaceSession(view, null, resumeInit(project.cwd), false, mutation);
		}
		broadcastSessions();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log.error("session move failed", { sessionId, projectId, error: message });
		deliverError(ws, `could not move conversation: ${message}`);
	} finally {
		registry.endMutation(sessionId, mutation);
	}
}

/** Human-readable reason for a non-`moved` movePiSession outcome. */
function moveFailureMessage(
	result: Exclude<MoveSessionResult, "moved">,
	projectName: string,
): string {
	switch (result) {
		case "not-found":
			return "could not move conversation: its transcript is not on disk yet (send a message first)";
		case "same-project":
			return `conversation is already in ${projectName}`;
		case "conflict":
			return `could not move conversation: ${projectName} already has a session with that id`;
		case "failed":
			return "could not move conversation: writing it into the project folder failed";
	}
}

/**
 * Stop any live owner of a session before removing its persisted transcript.
 * Pi intentionally flushes on SIGTERM, so the ordering here is the deletion
 * guarantee: wait for exit first, unlink second. A live empty session may not
 * have a JSONL yet; terminating it still counts as a successful deletion.
 */
async function deleteSessionAndTranscript(ws: PiSocket, sessionId: string): Promise<void> {
	const mutation = registry.beginMutation(sessionId);
	if (!mutation) {
		deliverError(ws, "could not delete session while it is being moved or deleted");
		return;
	}
	try {
		const view = registry.liveFor(sessionId)?.ws ?? null;
		const live = await registry.terminateById(sessionId);
		const cwd = live?.init.cwd ?? findSessionCwd(sessionId, projectCwds()) ?? config.piCwd;
		const deletedFromDisk = deletePiSession(cwd, sessionId);
		if (!live && !deletedFromDisk) {
			deliverError(ws, "could not delete session (not found on disk)");
			return;
		}
		setPinned(sessionId, false);
		// Search is a derived, pluggable index. Its helper catches failures so
		// transcript deletion remains authoritative even without the module.
		void purgeSessionFromSearchIndex(sessionId);
		if (view && view.readyState === view.OPEN && !view._session) {
			deliver(view, { type: "sessionDeleted", sessionId });
		}
		broadcastSessions();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log.error("session deletion failed", { sessionId, error: message });
		deliverError(ws, `could not delete session: ${message}`);
	} finally {
		registry.endMutation(sessionId, mutation);
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Image file extensions — delivered as structured `images` attachments,
 * so their markdown link must NOT be left as a readable on-disk path (see
 * `rewriteUploadUrls`). */
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif|tiff?)$/i;

/**
 * Rewrite /uploads/<filename> web URLs in prompt text to the absolute
 * filesystem path where the uploaded file actually lives. The browser
 * inserts markdown links like `[file: foo.csv](/uploads/<uuid>.csv)`;
 * pi's `read` tool treats the path literally and fails with ENOENT
 * because /uploads/ is a web route, not a filesystem path.
 *
 * Images are a special case: their bytes are ALSO delivered as a
 * structured `images` attachment. Leaving a readable filesystem path in
 * the text on top of that makes pi's multimodal-proxy (which gathers
 * images from BOTH `event.images` AND paths it detects in the prompt)
 * re-read the same file from disk and analyze it twice — one attachment
 * shows up as "Analyzing 2 images". So when structured image bytes are
 * present, the image link becomes `[image: name](upload:<filename>)`: the
 * proxy only detects paths starting with `/`, `~`, `./` or a drive letter,
 * and the browser maps `upload:` back to /uploads/ so the picture still
 * renders when the transcript is replayed. Non-image files have no
 * structured equivalent, so their links are still rewritten to the real
 * path for pi's `read` tool.
 */
export function rewriteUploadUrls(text: string, hasStructuredImages: boolean): string {
	return text.replace(
		/\[(image|file):\s*([^\]]*)\]\(\/uploads\/([A-Za-z0-9._-]+)\)/g,
		(_full, kind: string, label: string, filename: string) => {
			const name = (label ?? "").trim();
			if (kind === "image" && hasStructuredImages && IMAGE_EXT_RE.test(filename)) {
				return `[image: ${name}](upload:${filename})`;
			}
			return `[${kind}: ${name}](${join(config.uploadsDir, filename)})`;
		},
	);
}

function protocolViolation(ws: PiSocket, error: unknown): void {
	const socket = ws as PiSocket & { _protocolViolations?: number };
	socket._protocolViolations = (socket._protocolViolations ?? 0) + 1;
	const message = error instanceof ProtocolError ? error.message : "malformed JSON";
	deliverError(ws, `protocol error: ${message}`);
	if (socket._protocolViolations >= 3) ws.close(1008, "too many protocol violations");
}

/**
 * Send a server-originated message (sessions list, app-level ping,
 * protocol error) straight to the ws. Live `pi` events and ready /
 * transcript frames go through the registry's `deliver`, which routes
 * to whatever ws is currently bound to the session. This wrapper is for
 * messages that originate from this connection handler itself.
 */
function send(ws: PiSocket, msg: ServerMessage): void {
	deliver(ws, msg);
}

/** Index failure must not undo a successful transcript deletion. */
async function purgeSessionFromSearchIndex(sessionId: string): Promise<void> {
	try {
		await deleteIndexedSession(sessionId);
	} catch (e) {
		log.warn("search index purge failed (non-fatal)", {
			sessionId,
			error: String(e),
		});
	}
}

/**
 * Push a freshly-read session list to every connected client. Used after
 * a pin/unpin so all open browsers/devices update live — pin state lives
 * on the server (data/pins.json), so this is how a pin done on the phone
 * reaches the desktop and vice versa. Also fires on the original client,
 * so the caller doesn't need a separate reply.
 */
export function broadcastSessions(): void {
	const sessions = gatherSessions();
	broadcast({ type: "sessions", sessions });
}

/**
 * Build the sidebar session list, merging in any live `pi` child whose
 * JSONL isn't on disk yet. pi only persists a session file once the
 * first message lands — so a brand-new empty chat (just spawned, no
 * messages) is invisible to `listAllSessions`, which scans the disk.
 * Without this merge the new chat doesn't appear in the sidebar until
 * the next page refresh (by which point pi has finally written the
 * file). The synthetic entry is replaced by the real on-disk one as
 * soon as pi flushes and the list is next gathered.
 */
function gatherSessions(): SessionSummary[] {
	const sessions = listAllSessions(projectCwds());
	const onDisk = new Set(sessions.map((s) => s.id));
	const now = new Date().toISOString();
	for (const live of registry.liveSessions()) {
		if (onDisk.has(live.sessionId)) continue;
		const cwd = live.cwd ?? config.piCwd;
		const pid = projectIdForCwd(cwd);
		sessions.push({
			id: live.sessionId,
			cwd,
			createdAt: now,
			modifiedAt: now,
			title: live.name ?? "New chat",
			messageCount: 0,
			projectId: pid === GLOBAL_PROJECT_ID ? "global" : pid,
			...(live.delegationStatus ? { delegation: { status: live.delegationStatus } } : {}),
		});
	}
	// Newest first so a freshly-created chat floats to the top of its
	// folder even though `now` ties its createdAt/modifiedAt.
	sessions.sort(
		(a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || b.createdAt.localeCompare(a.createdAt),
	);
	return sessions;
}

/**
 * Push the current project list to every connected client. Fired after
 * any project CRUD/reorder so all open sidebars refresh their folder
 * structure live (mirrors broadcastSessions).
 */
function broadcastProjects(): void {
	const projects: ProjectSummary[] = listProjects() as ProjectSummary[];
	broadcast({ type: "projects", projects });
}

/**
 * Send `msg` to every open client. Shared by broadcastSessions /
 * broadcastProjects (and any future server-pushed list refresh) so the
 * "iterate chatWss.clients, gate on OPEN, deliver" loop lives once.
 */
function broadcast(msg: ServerMessage): void {
	if (!chatWss) return;
	for (const ws of chatWss.clients) {
		if (ws.readyState === ws.OPEN) {
			deliver(ws as PiSocket, msg);
		}
	}
}

/** The cwds of all known projects (for multi-cwd session listing/lookup). */
function projectCwds(): string[] {
	return listProjects().map((p) => p.cwd);
}

/**
 * If the client's `init` names a sessionId but no cwd, resolve the cwd
 * from the session JSONL so a reconnect/resume spawns `pi` in the right
 * project folder (and loads that project's AGENTS.md). A missing session
 * remains cwd-less so registry.acquire can reject the stale resume without
 * paying to initialise a doomed pi child.
 */
function resolveInitCwd(init: InitMessage): InitMessage {
	if (init.cwd) return init;
	if (!init.sessionId) return init;
	const cwd = findSessionCwd(init.sessionId, projectCwds());
	return cwd ? { ...init, cwd } : init;
}

/**
 * For a brand-new session (no sessionId), fill in the Global project's
 * configured default model/provider/thinking when the user has set one.
 * A reconnect (sessionId present) is left untouched — the client's
 * model is the live one we want to resume with. Pure + exported so the
 * resolution can be unit-tested without spawning a `pi` child.
 */
export function resolveInitDefaults(
	init: InitMessage,
	global: ProjectRecord | undefined,
): InitMessage {
	if (init.sessionId) return init;
	if (!global) return init;
	const provider = global.defaultProvider ?? init.provider;
	const modelId = global.defaultModelId ?? init.modelId;
	const thinkingLevel = global.defaultThinkingLevel ?? init.thinkingLevel;
	if (
		provider === init.provider &&
		modelId === init.modelId &&
		thinkingLevel === init.thinkingLevel
	) {
		return init;
	}
	return { ...init, provider, modelId, thinkingLevel };
}
