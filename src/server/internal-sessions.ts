/**
 * /api/internal — session transport for pi extensions running inside this
 * server's own `pi` children and authorised same-user services. Primitives:
 *
 *   GET  /api/internal/sessions            inspect process incarnation/live sessions
 *   POST /api/internal/sessions            start a chat in a folder
 *   POST /api/internal/sessions/:id/prompt send a message to a chat,
 *                                          resuming it if no child is live
 *
 * The registry stays the single owner of every child, so a chat started
 * here is the same one the sidebar opens; nothing spawns a duplicate. Which
 * chats to start and what to say belongs to the extension.
 *
 * Every pi child gets a per-boot bearer token in its environment
 * (pi-process.ts). Requests without it get a 404, whichever way they arrive.
 */

import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { type NextFunction, type Request, type Response, Router } from "express";
import { SessionTransportError } from "../shared/internal-session-error.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../shared/thinking.js";
import { recordTransportStop, transportStoppedSince } from "../shared/transport-state.js";
import { asyncHandler } from "./async-handler.js";
import { broadcastSessions } from "./chat.js";
import { config } from "./config.js";
import { readModelThinking } from "./model-thinking.js";
import { GLOBAL_PROJECT_ID, getProject, listProjects } from "./projects.js";
import { PromptReceipts } from "./prompt-receipts.js";
import { hasValidInternalBearer } from "./security.js";
import { findSessionCwd } from "./session-list.js";
import { deliverError, isWorking, registry } from "./session-registry.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_MESSAGE_CHARS = 200_000;

class BadRequest extends Error {}

function requireToken(req: Request, res: Response, next: NextFunction): void {
	if (!hasValidInternalBearer(req.get("authorization"))) {
		res.status(404).end();
		return;
	}
	next();
}

function text(value: unknown, field: string, max = 256): string {
	if (typeof value !== "string" || !value.trim() || value.length > max) {
		throw new BadRequest(`${field} is required`);
	}
	return value;
}

function modelFields(body: Record<string, unknown>) {
	const thinkingLevel = body.thinkingLevel ?? "medium";
	if (!THINKING_LEVELS.includes(thinkingLevel as ThinkingLevel)) {
		throw new BadRequest("thinkingLevel is invalid");
	}
	return {
		provider: text(body.provider, "provider"),
		modelId: text(body.modelId, "modelId"),
		thinkingLevel: thinkingLevel as ThinkingLevel,
	};
}

function globalDefaultModel():
	| { provider: string; modelId: string; thinkingLevel: ThinkingLevel }
	| undefined {
	const global = getProject(GLOBAL_PROJECT_ID);
	if (!global?.defaultProvider || !global.defaultModelId) return undefined;
	return {
		provider: global.defaultProvider,
		modelId: global.defaultModelId,
		thinkingLevel:
			readModelThinking(global.defaultProvider, global.defaultModelId) ??
			global.defaultThinkingLevel ??
			"medium",
	};
}

export function createInternalSessionsRouter(): Router {
	const router = Router();
	router.use(requireToken);
	const origin = `http://127.0.0.1:${config.port}`;
	const receipts = new PromptReceipts(origin, config.bootId);

	router.get("/sessions", (_req, res) => {
		const defaultModel = globalDefaultModel();
		res.json({
			bootId: config.bootId,
			sessions: registry.statusSnapshot(),
			...(defaultModel ? { defaultModel } : {}),
		});
	});

	router.post(
		"/sessions",
		asyncHandler(async (req, res) => {
			const body = (req.body ?? {}) as Record<string, unknown>;
			const cwd = text(body.cwd, "cwd", 4096);
			if (!isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
				throw new BadRequest("cwd must be an existing absolute folder");
			}
			const session = registry.acquire({ ...modelFields(body), cwd: resolve(cwd) });
			try {
				await registry.waitUntilReady(session);
			} catch (error) {
				registry.kill(session);
				throw error;
			}
			registry.releaseUnattached(session);
			broadcastSessions();
			res.json({ sessionId: session.sessionId });
		}),
	);

	router.post(
		"/sessions/:id/prompt",
		asyncHandler(async (req, res) => {
			const id = req.params.id;
			if (!ID_RE.test(id)) throw new BadRequest("invalid session id");
			const body = (req.body ?? {}) as Record<string, unknown>;
			const message = text(body.message, "message", MAX_MESSAGE_CHARS);
			const requestId =
				body.requestId === undefined ? undefined : text(body.requestId, "requestId", 128);
			if (requestId && !ID_RE.test(requestId)) throw new BadRequest("invalid requestId");
			const exclusive = body.onlyIfNotLive === true;
			const idleOnly = body.onlyIfIdle === true;
			const since = body.notStoppedSince;
			if (
				since !== undefined &&
				(typeof since !== "number" || !Number.isFinite(since) || since <= 0)
			) {
				throw new BadRequest("notStoppedSince is invalid");
			}
			const prepare = async () => {
				if (registry.isMutating(id)) throw new Error("session is being moved or deleted");
				let session = registry.liveFor(id);
				if (exclusive && session)
					throw new SessionTransportError("session_live", "session already live");
				if (idleOnly && session && (isWorking(session) || session.compaction))
					throw new SessionTransportError("session_active", "session already active");
				if (typeof since === "number" && transportStoppedSince(origin, id, since))
					throw new SessionTransportError("session_stopped", "session explicitly stopped");
				if (!session) {
					const cwd = findSessionCwd(
						id,
						listProjects().map((p) => p.cwd),
					);
					if (!cwd) throw new SessionTransportError("session_missing", "session not found");
					session = registry.acquire({ ...modelFields(body), sessionId: id, cwd });
				}
				await registry.waitUntilReady(session);
				const ready = session;
				// Also reap an idle child if cancellation or receipt persistence fails.
				registry.releaseUnattached(ready);
				return {
					check() {
						if (registry.isMutating(id)) throw new Error("session is being moved or deleted");
						if (exclusive && (ready.busy || ready.streaming || ready.ws))
							throw new SessionTransportError("session_live", "session already live");
						if (idleOnly && (isWorking(ready) || ready.compaction))
							throw new SessionTransportError("session_active", "session already active");
						if (ready.pi.killed || registry.liveFor(id) !== ready)
							throw new Error("session exited before submission");
						if (typeof since === "number" && transportStoppedSince(origin, id, since))
							throw new SessionTransportError("session_stopped", "session explicitly stopped");
					},
					send() {
						registry.sendInstruction(ready, {
							type: "prompt",
							message,
							...(ready.streaming || ready.busy ? { streamingBehavior: "followUp" } : {}),
						});
					},
				};
			};
			// Ordinary prompts retain their original transport behaviour. Only callers
			// supplying a requestId opt into durable, at-most-once submission.
			if (!requestId && !exclusive && !idleOnly && since === undefined) {
				const { check, send } = await prepare();
				check();
				send();
				res.json({ ok: true });
			} else if (requestId) {
				res.json(await receipts.submit(requestId, id, message, prepare));
			} else {
				throw new BadRequest("conditional prompts require requestId");
			}
		}),
	);

	// The same cancellation marker used by browser Stop and restart recovery.
	// Do not resume a closed session merely to stop it.
	router.post(
		"/sessions/:id/stop",
		asyncHandler(async (req, res) => {
			const id = req.params.id;
			if (!ID_RE.test(id)) throw new BadRequest("invalid session id");
			const mutation = registry.beginMutation(id);
			if (!mutation) throw new Error("session is being moved or deleted");
			try {
				recordTransportStop(origin, id);
				// Wait for the process group to exit, including external /cc runs.
				// This also discards queued prompts instead of running them after abort.
				const view = registry.liveFor(id)?.ws;
				const live = await registry.terminateById(id);
				// Only an explicit stop disconnects this view. Move/delete have
				// their own lifecycle and must not inherit this close.
				if (live && view && (view._session == null || view._session === live)) {
					deliverError(view, "Session stopped; reconnecting to the saved chat.");
					view.close(1011, "session stopped");
				}
				res.json({ ok: true, live: Boolean(live) });
			} finally {
				registry.endMutation(id, mutation);
			}
		}),
	);

	// Callers are our own extensions, so they get the real reason (for
	// example the live session limit) to pass on to the owner.
	router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
		const message = error instanceof Error ? error.message : String(error);
		res
			.status(
				error instanceof BadRequest
					? 400
					: error instanceof SessionTransportError && error.code === "session_missing"
						? 404
						: 503,
			)
			.json({
				error: message,
				...(error instanceof SessionTransportError ? { code: error.code } : {}),
			});
	});
	return router;
}
