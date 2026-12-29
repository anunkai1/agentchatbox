import { spawn } from "node:child_process";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import Type from "typebox";
import { readModelThinking } from "../../src/server/model-thinking.js";
import { WORKER_REPORT_ENTRY_STATUS_KEY } from "../../src/shared/protocol.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../../src/shared/thinking.js";
import { transportStoppedSince } from "../../src/shared/transport-state.js";
import { parseDelegationMode } from "../claude-delegate/lib.js";
import {
	defaultRouting,
	isQuotaFailure,
	type RoutingDeps,
	retryQuotaFailure,
	startRoutedWorker,
} from "./dispatch.js";
import {
	AcbSessions,
	ago,
	BRIEF_GUIDANCE,
	buildBrief,
	CHILD_WAIT_GUIDANCE,
	chatLink,
	cwdGuidance,
	type Delegation,
	DISPATCH_GUIDANCE,
	delegatePrompt,
	delegationsDir,
	ENDED_EARLY,
	formatReport,
	formatStatusList,
	lastAssistant,
	listDelegations,
	type ModelChoice,
	messageWorker,
	ONE_LINER_GUIDANCE,
	parseDelegateArgs,
	parseStatusLine,
	REPORT_FOLLOW_UP,
	REPORT_GUIDANCE,
	type ReportStatus,
	readDelegation,
	readDelivered,
	resolveModelToken,
	resolveOneLiner,
	STATUS_ICONS,
	STATUS_LABELS,
	STATUS_NOTE,
	STATUSES,
	telegramText,
	workerLabel,
	workerTelegramNote,
	writeDelegation,
	writeDelivered,
} from "./lib.js";
import { TASK_SIZES, type TaskSize } from "./routing.js";

const PUBLIC_URL =
	process.env.ACB_PUBLIC_URL?.trim() ||
	process.env.ACB_INTERNAL_URL?.trim() ||
	"http://localhost:3000";
const REPORT_TOOL = "delegation_report";

/** What the claude-delegate extension announces about a Claude Code run. */
interface ClaudeRunEvent {
	ctx: ExtensionContext;
	text?: string;
	error?: string;
	cancelled?: boolean;
	workerReportPending?: boolean;
}

/** Keep status pages small; the saved record remains available for full context. */
function statusExcerpt(text: string): string {
	return text.length <= 1_000
		? text
		: `${text.slice(0, 1_000)}… [truncated; read recordPath for full text]`;
}

export function sendTelegram(text: string, sessionId: string, model: ModelChoice): void {
	try {
		spawn("ai-telegram-send", [text], {
			stdio: "ignore",
			detached: true,
			env: {
				...process.env,
				PI_SESSION_ID: sessionId,
				PI_PROVIDER: model.provider,
				PI_MODEL: model.modelId,
				PI_REASONING_LEVEL: model.thinkingLevel,
			},
		})
			.on("error", () => {})
			.unref();
	} catch {
		/* a missed Telegram must never break the worker */
	}
}

/**
 * Delegation: a main chat hands a task to a worker, which is an ordinary ACB
 * chat in the task's folder. The worker reports back by waking the main chat
 * with `/delegate report <id>` through ACB; the owner also gets a Telegram.
 * Records live in ~/.config/acb/delegations/<worker id>.json.
 */
export default function registerDelegate(
	pi: ExtensionAPI,
	acb = new AcbSessions(),
	notifyOwner?: (text: string) => void,
	routing: RoutingDeps = defaultRouting(pi.events),
): void {
	let pendingReport: { status: ReportStatus; summary: string; oneLiner?: string } | null = null;
	let publishedThisRun = false;
	/** auto-continue announced it is resuming a reply cut off at the output limit. */
	let resuming = false;
	let shuttingDown = false;
	// Pi disposes extensions on EOF/SIGTERM before ending external /cc runs.
	// Preserve unfinished work on teardown; explicit stops have durable transport markers.
	const onTerminate = () => {
		shuttingDown = true;
	};
	pi.on("session_start", (_event, ctx) => {
		shuttingDown = false;
		process.prependListener("SIGTERM", onTerminate);
		const record = ctx ? self(ctx) : null;
		if (record) ctx.ui.setStatus("delegation", record.status);
	});
	pi.on("session_shutdown", () => {
		shuttingDown = true;
		process.off("SIGTERM", onTerminate);
	});

	const sessionId = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();
	const self = (ctx: ExtensionContext) => readDelegation(sessionId(ctx));

	function currentModel(ctx: ExtensionContext): ModelChoice {
		if (!ctx.model) throw new Error("this chat has no model selected");
		return {
			provider: ctx.model.provider,
			modelId: ctx.model.id,
			thinkingLevel: pi.getThinkingLevel(),
		};
	}

	function validateThinking(level: string): ThinkingLevel {
		if (!THINKING_LEVELS.includes(level as ThinkingLevel)) {
			throw new Error(`unknown thinking level "${level}"`);
		}
		return level as ThinkingLevel;
	}

	function pickModel(
		ctx: ExtensionContext,
		name: string,
		fallbackThinking: string,
		explicitThinking?: string,
	): ModelChoice {
		const slash = name.indexOf("/");
		const model =
			(slash > 0
				? ctx.modelRegistry.find(name.slice(0, slash), name.slice(slash + 1))
				: undefined) ?? resolveModelToken(name, ctx.modelRegistry.getAvailable());
		if (!model) throw new Error(`unknown model "${name}"`);
		return {
			provider: model.provider,
			modelId: model.id,
			thinkingLevel: explicitThinking
				? validateThinking(explicitThinking)
				: (readModelThinking(model.provider, model.id) ?? fallbackThinking),
		};
	}

	/** The Claude Code model this chat is in (/cc on), asked of claude-delegate. */
	function claudeMode(): string | undefined {
		let mode: string | undefined;
		pi.events.emit("claude-delegate:query", {
			reply: (m?: string) => {
				mode = m;
			},
		});
		return mode;
	}

	function isRelaySession(ctx: ExtensionContext): boolean {
		return ctx.sessionManager
			.getBranch()
			.some((entry) => (entry as { customType?: string }).customType === "acb-relay-state");
	}

	function pendingChild(id: string): boolean {
		return listDelegations(Infinity, undefined, { parentSessionId: id }).some(
			(child) =>
				child.status === "working" ||
				child.status === "waiting" ||
				(child.status !== "stopped" && child.reportSeq > readDelivered(child.id)),
		);
	}

	/** Save the worker's status in its JSONL (the sidebar reads it) and tell ACB. */
	function publish(ctx: ExtensionContext, record: Delegation): void {
		pi.appendEntry("delegation", { status: record.status });
		ctx.ui.setStatus("delegation", record.status);
	}

	pi.registerTool({
		name: "delegate",
		label: "Delegate",
		exposure: "deferred",
		description: [
			"Start a worker: a separate ACB chat that does a task in the background while this chat stays free.",
			cwdGuidance(),
			"The worker's full report stays in its own chat; a one-line summary with a link resumes this chat. Omit model and thinkingLevel unless the owner specified one. Without a named model, plan allowances are checked first: ACB's default model is kept while it has allowance, otherwise a model with adequate allowance in both windows is chosen, and the choice and reason are reported. If none has enough, nothing starts and the error says why: do not work around it. A named model is honoured or refused, never replaced. Workers execute approved plans; significant decisions go back to the delegating chat.",
		].join(" "),
		promptGuidelines: [...DISPATCH_GUIDANCE, BRIEF_GUIDANCE],
		parameters: Type.Object({
			title: Type.String({ description: "Short chat title, e.g. 'Fix journal page'" }),
			task: Type.String({ description: BRIEF_GUIDANCE }),
			cwd: Type.String({ description: "Absolute path of the folder the worker runs in" }),
			model: Type.Optional(
				Type.String({ description: "provider/model-id, only if the owner asked for a model" }),
			),
			thinkingLevel: Type.Optional(
				Type.String({ description: "Thinking level, only if the owner asked for one" }),
			),
			size: Type.Optional(
				Type.String({
					description:
						"short, medium (default) or substantial: how much allowance the task needs. Used to pick a worker model with enough left.",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const parentModel = currentModel(ctx);
			// A chat in Claude Code mode (/cc on) gets Claude Code workers too.
			const sticky = claudeMode();
			const named = params.model?.toLowerCase();
			const claude =
				sticky && (!named || parseDelegationMode(named)) ? (named ?? sticky) : undefined;
			const explicit = claude
				? { claude }
				: params.model
					? {
							model: pickModel(ctx, params.model, parentModel.thinkingLevel, params.thinkingLevel),
						}
					: undefined;
			const size = params.size as TaskSize | undefined;
			if (size && !TASK_SIZES.includes(size))
				throw new Error(`size must be ${TASK_SIZES.join(", ")}`);
			const outcome = await startRoutedWorker(acb, routing, {
				title: params.title,
				task: params.task,
				cwd: params.cwd,
				parentSessionId: sessionId(ctx),
				parentModel,
				explicit,
				defaultModel: (await acb.defaultModel?.()) ?? parentModel,
				thinking:
					!explicit && params.thinkingLevel ? validateThinking(params.thinkingLevel) : undefined,
				size,
			});
			const { record } = outcome;
			// Fail closed: the caller sees why nothing started and must not work around it.
			if (!record) throw new Error(outcome.text);
			return {
				content: [
					{
						type: "text",
						text: `Worker started: ${chatLink(record.title, record.id)} in ${record.cwd} (${workerLabel(record)}).\n${outcome.text}\nAfter all independent tasks are dispatched, give the owner the links and end your turn.`,
					},
				],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "delegate_retry",
		label: "Re-run quota-failed worker",
		exposure: "deferred",
		description:
			"Re-run ONE failed worker whose failure was a provider quota or balance refusal (402/429/limit), through quota-aware routing, keeping its original brief and parent. Allowed once per worker. The new worker is told to inspect the old transcript and state before repeating anything. Refuses if the failure was something else, was already re-run, or no model has allowance. Does not poll or loop.",
		parameters: Type.Object({
			worker: Type.String({ description: "Failed worker chat id (see delegate_status)" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const parentModel = currentModel(ctx);
			const outcome = await retryQuotaFailure(
				acb,
				routing,
				params.worker,
				(await acb.defaultModel?.()) ?? parentModel,
			);
			if (!outcome.record) throw new Error(outcome.text);
			return {
				content: [
					{
						type: "text",
						text: `Re-run started: ${chatLink(outcome.record.title, outcome.record.id)}.\n${outcome.text}\nGive the owner the link and end your turn.`,
					},
				],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "delegate_status",
		label: "Worker status",
		exposure: "deferred",
		description:
			"List or look up ACB delegation records to answer worker-status questions factually or find a same-topic worker before spawning. Defaults to the last 10 across chats; filters apply before paging. Includes original task, repo, parent and worker links, recorded status and timestamps. Long task/report text is excerpted; read recordPath for full context. This does not observe live activity or detailed progress.",
		promptGuidelines: [
			"Use delegate_status for worker-status questions and before spawning to find same-topic workers; never guess results or progress. A recorded working status is not proof that a process is still running.",
		],
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		parameters: Type.Object({
			worker: Type.Optional(Type.String({ description: "Exact worker session id" })),
			query: Type.Optional(
				Type.String({
					description: "Case-insensitive words to match in the title and original task",
				}),
			),
			cwd: Type.Optional(Type.String({ description: "Exact absolute repository/folder path" })),
			parentSessionId: Type.Optional(
				Type.String({ description: "Only workers delegated by this parent session id" }),
			),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, default: 10 })),
			offset: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
		}),
		outputSchema: Type.Object({
			note: Type.String(),
			total: Type.Integer(),
			offset: Type.Integer(),
			nextOffset: Type.Union([Type.Integer(), Type.Null()]),
			workers: Type.Array(
				Type.Object({
					id: Type.String(),
					title: Type.String(),
					task: Type.String(),
					recordPath: Type.String(),
					cwd: Type.String(),
					parentSessionId: Type.String(),
					url: Type.String(),
					parentUrl: Type.String(),
					status: Type.Union(STATUSES.map((status) => Type.Literal(status))),
					createdAt: Type.String(),
					updatedAt: Type.String(),
					summary: Type.Union([Type.String(), Type.Null()]),
				}),
			),
		}),
		async execute(_id, params) {
			const records = listDelegations(Infinity, undefined, params);
			const offset = params.offset ?? 0;
			const end = offset + (params.limit ?? 10);
			const data = {
				note: STATUS_NOTE,
				total: records.length,
				offset,
				nextOffset: end < records.length ? end : null,
				workers: records.slice(offset, end).map((r) => ({
					id: r.id,
					title: r.title,
					task: statusExcerpt(r.task),
					recordPath: join(delegationsDir(), `${r.id}.json`),
					cwd: r.cwd,
					parentSessionId: r.parentSessionId,
					url: `/s/${r.id}`,
					parentUrl: `/s/${r.parentSessionId}`,
					status: r.status,
					createdAt: r.createdAt,
					updatedAt: r.updatedAt,
					summary: r.summary === undefined ? null : statusExcerpt(r.summary),
				})),
			};
			return {
				content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
				structuredContent: data,
				details: data,
			};
		},
	});

	pi.registerTool({
		name: "delegate_message",
		label: "Message worker",
		exposure: "deferred",
		description:
			"Send a follow-up instruction to an existing worker (find its id and original task with delegate_status). Prefer this for the same topic instead of spawning a new conversation: it retains context and reports again to its original parent. Do not pick an unrelated worker just because it shares a repo.",
		parameters: Type.Object({
			worker: Type.String({ description: "Worker chat id" }),
			message: Type.String({ description: "The instruction" }),
		}),
		async execute(_id, params) {
			const record = await messageWorker(acb, params.worker, params.message);
			return {
				content: [{ type: "text", text: `Sent to ${chatLink(record.title, record.id)}.` }],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: REPORT_TOOL,
		label: "Report to main chat",
		description:
			"End a worker turn with a report. done = finished; needs_input = owner decision required; failed = cannot finish; stopped = owner cancelled (no notifications).",
		parameters: Type.Object({
			status: Type.Union([
				Type.Literal("done"),
				Type.Literal("needs_input"),
				Type.Literal("stopped"),
				Type.Literal("failed"),
			]),
			oneLiner: Type.String({ description: ONE_LINER_GUIDANCE }),
			summary: Type.String({ description: REPORT_GUIDANCE }),
		}),
		defaultActive: false,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!self(ctx)) throw new Error("only worker chats can report");
			const oneLiner = params.oneLiner?.trim();
			pendingReport = {
				status: params.status,
				summary: params.summary,
				...(oneLiner ? { oneLiner } : {}),
			};
			return {
				content: [
					{ type: "text", text: "Report saved; it is sent when you stop. End your turn now." },
				],
				details: undefined,
				terminate: true,
			};
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		// The deployed Pi supports custom-message starts; older SDK types don't expose them.
		const fromChild =
			(event as { message?: { details?: { source?: string } } }).message?.details?.source ===
			"delegate";
		const worker = self(ctx);
		const guidance: string[] = [];
		if (fromChild) guidance.push(REPORT_FOLLOW_UP);
		if (worker) {
			if (fromChild) markWorking(ctx);
			if (!pi.getActiveTools().includes(REPORT_TOOL)) {
				pi.setActiveTools([...pi.getActiveTools(), REPORT_TOOL]);
			}
			guidance.push(
				"As a worker, call delegation_report when you have an outcome. If unavailable, end your full report with `One-liner: ...` and `Status: done|needs_input|stopped|failed`.",
				CHILD_WAIT_GUIDANCE,
			);
		}
		if (guidance.length)
			return {
				message: {
					customType: "delegation-report-reminder",
					content: guidance.join("\n\n"),
					display: false,
				},
			};
	});

	function waitingForInput(ctx: ExtensionContext, waiting: boolean): void {
		if (shuttingDown) return;
		const record = self(ctx);
		if (!record?.recovery) return;
		record.recovery.waitingForInput = waiting;
		writeDelegation(record);
	}
	pi.on("ui_prompt_start", (_event, ctx) => waitingForInput(ctx, true));
	pi.on("ui_prompt_end", (_event, ctx) => waitingForInput(ctx, false));

	/** A worker run started: show it as working. */
	function markWorking(ctx: ExtensionContext, claude = false): void {
		const record = self(ctx);
		if (!record) return;
		publishedThisRun = true;
		record.status = "working";
		record.updatedAt = new Date().toISOString();
		if (record.recovery) {
			if (ctx.model) record.workerModel = currentModel(ctx);
			if (claude) record.claude = claudeMode() ?? record.claude;
			else delete record.claude;
			record.recovery.bootId = process.env.ACB_BOOT_ID ?? record.recovery.bootId;
			record.recovery.startedAt = Date.now();
			delete record.recovery.waitingForInput;
		}
		writeDelegation(record);
		if (!pi.getSessionName()) pi.setSessionName(record.title);
		publish(ctx, record);
	}

	/** Replies to the worker's Telegram notification continue in the worker chat. */
	function tellOwner(record: Delegation, text: string): void {
		if (notifyOwner) notifyOwner(text);
		else sendTelegram(text, record.id, record.workerModel);
	}

	async function reportToParent(ctx: ExtensionContext, record: Delegation): Promise<void> {
		try {
			await acb.prompt(record.parentSessionId, `/delegate report ${record.id}`, record.parentModel);
		} catch (error) {
			// Usually the chat limit. Nobody may be watching this worker, so
			// tell the owner directly.
			const reason = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Could not reach the main chat: ${reason}`, "warning");
			tellOwner(
				record,
				`⚠️ Worker "${record.title}" could not report to the main chat: ${reason}\n\n${PUBLIC_URL}/s/${record.id}`,
			);
		}
	}

	/**
	 * Stopped and closed workers stay quiet, except when their parent is itself a
	 * worker waiting on nothing else: no other report would ever resume it.
	 */
	async function wakeWaitingParent(ctx: ExtensionContext, record: Delegation): Promise<void> {
		if (readDelegation(record.parentSessionId)?.status !== "waiting") return;
		if (pendingChild(record.parentSessionId)) return;
		record.oneLiner = ENDED_EARLY;
		record.reportSeq++;
		writeDelegation(record);
		await reportToParent(ctx, record);
	}

	/** A worker run ended: record the outcome, tell the owner and send the one-liner to the main chat. */
	async function settle(
		ctx: ExtensionContext,
		record: Delegation,
		outcome: { status?: ReportStatus; summary: string; oneLiner?: string },
		workerReportPending = false,
	): Promise<void> {
		if (shuttingDown) return;
		// A stop acknowledged by transport wins even if a late callback says done.
		if (
			record.recovery &&
			transportStoppedSince(record.recovery.origin, record.id, record.recovery.startedAt)
		) {
			outcome = {
				status: "stopped",
				summary: "Explicitly stopped; automatic recovery disabled for this run.",
			};
		}
		record.status =
			outcome.status ??
			(workerReportPending || pendingChild(record.id) ? "waiting" : "needs_input");
		record.updatedAt = new Date().toISOString();
		if (record.status === "waiting") {
			writeDelegation(record);
			publish(ctx, record);
			return;
		}
		record.summary = outcome.summary;
		delete record.quotaFailure;
		if (record.status === "failed" && isQuotaFailure(outcome.summary)) {
			record.quotaFailure = true;
			if (!record.routing?.retryOf && !record.routing?.pinned && !record.retriedBy) {
				record.summary = `${outcome.summary}\n\nQuota or balance refusal, not a task failure. Check plan_usage; one safe re-run is available with delegate_retry ${record.id} (it makes the new worker verify state first).`;
			}
		}
		const oneLiner = resolveOneLiner(outcome.oneLiner, outcome.summary);
		if (oneLiner) record.oneLiner = oneLiner;
		else delete record.oneLiner;
		if (record.status !== "stopped") record.reportSeq++;
		writeDelegation(record);
		publish(ctx, record);
		if (record.status === "stopped") {
			await wakeWaitingParent(ctx, record);
			return;
		}
		tellOwner(record, telegramText(record, PUBLIC_URL));
		const details = { source: "delegate-telegram", worker: record.id, seq: record.reportSeq };
		pi.sendMessage(
			{ customType: "note", content: workerTelegramNote(record), display: true, details },
			{ triggerTurn: false },
		);
		// Settled runs persist display messages synchronously before emitting the
		// live note. Verify this exact report was appended, not an unrelated leaf.
		if (ctx.mode === "rpc") {
			const entry = ctx.sessionManager.getLeafEntry();
			if (entry?.type === "custom_message" && entry.details === details) {
				ctx.ui.setStatus(WORKER_REPORT_ENTRY_STATUS_KEY, entry.id);
			}
		}
		await reportToParent(ctx, record);
	}

	// Every pi worker run starts with a user message: the brief, the owner, or
	// a delegate_message. By then pi has written the chat to disk.
	pi.on("message_end", async (event, ctx) => {
		if (!publishedThisRun && event.message.role === "user") markWorking(ctx);
	});

	pi.on("agent_settled", async (event, ctx) => {
		const record = self(ctx);
		const report = pendingReport;
		const workerRun = publishedThisRun;
		pendingReport = null;
		publishedThisRun = false;
		if (!record) return;
		// In Claude Code mode the work happens outside pi; a stray pi run is not a report.
		if (record.claude && !workerRun) return;
		const last = lastAssistant(ctx.sessionManager.getBranch());
		// `aborted` is on the event from pi 1.3; older pi only marks the message.
		const aborted = (event as { aborted?: boolean }).aborted === true || last.aborted === true;
		// Accept the same explicit status after switching from Claude Code to
		// Pi; never guess completion from prose such as "the work is done".
		const parsed = parseStatusLine(last.text);
		const status: ReportStatus | undefined = aborted
			? "stopped"
			: (report?.status ?? (last.error ? "failed" : parsed.status));
		const outcome = {
			status,
			summary: report?.summary ?? last.error ?? parsed.summary,
			oneLiner: report?.oneLiner ?? (report || last.error ? undefined : parsed.oneLiner),
		};
		if (!last.cutOff || report || aborted) {
			await settle(ctx, record, outcome);
			return;
		}
		// A reply cut off at the output limit is resumed by auto-continue from
		// its own agent_settled handler, which may run after this one. Decide
		// once every handler has run; the resumed run reports when it ends.
		setImmediate(() => {
			const resumed = resuming;
			resuming = false;
			if (resumed) return;
			settle(ctx, record, outcome).catch((error: unknown) => {
				ctx.ui.notify(`Could not report to the main chat: ${String(error)}`, "warning");
			});
		});
	});
	pi.events.on("auto-continue:resume", () => {
		resuming = true;
	});

	// Claude Code workers: the claude-delegate extension announces each run.
	pi.events.on("claude-delegate:run-start", (data) => {
		markWorking((data as ClaudeRunEvent).ctx, true);
	});
	pi.events.on("claude-delegate:run-end", async (data) => {
		const run = data as ClaudeRunEvent;
		const record = self(run.ctx);
		publishedThisRun = false;
		if (!record) return;
		const parsed = parseStatusLine(run.text ?? "");
		await settle(
			run.ctx,
			record,
			{
				status: run.cancelled ? "stopped" : run.error ? "failed" : parsed.status,
				summary: run.error ?? parsed.summary,
				oneLiner: run.cancelled || run.error ? undefined : parsed.oneLiner,
			},
			run.workerReportPending,
		);
	});

	async function closeWorker(
		ctx: ExtensionContext,
		targetStatus: "done" | "stopped",
		explicitId?: string,
	): Promise<void> {
		let record: Delegation | null = null;
		if (explicitId) {
			record = readDelegation(explicitId);
			if (!record) {
				ctx.ui.notify(`No delegated worker found for "${explicitId}".`, "warning");
				return;
			}
		} else {
			record = self(ctx);
			if (!record) {
				const open = listDelegations(Infinity)
					.filter(
						(r) => r.status === "needs_input" || r.status === "working" || r.status === "waiting",
					)
					.sort(
						(a, b) =>
							Number(a.status !== "needs_input") - Number(b.status !== "needs_input") ||
							b.updatedAt.localeCompare(a.updatedAt),
					);
				if (open.length === 0) {
					ctx.ui.notify(`No open delegated workers to mark as ${targetStatus}.`, "info");
					return;
				}
				const byLabel = new Map<string, Delegation>();
				const options: string[] = [];
				for (const item of open) {
					const base = `${STATUS_ICONS[item.status]} ${item.title} · ${STATUS_LABELS[item.status]} · ${ago(item.updatedAt)}`;
					let label = base;
					if (byLabel.has(label)) label = `${base} (${item.id.slice(0, 8)})`;
					if (byLabel.has(label)) label = `${base} (${item.id})`;
					byLabel.set(label, item);
					options.push(label);
				}
				const chosen = await ctx.ui.select(`Mark worker as ${targetStatus}`, options);
				if (!chosen) return;
				const picked = byLabel.get(chosen);
				if (!picked) return;
				record = readDelegation(picked.id);
				if (!record) {
					ctx.ui.notify(`Delegated worker "${picked.title}" no longer exists.`, "warning");
					return;
				}
			}
		}

		const isCurrent = record.id === sessionId(ctx);
		if (isCurrent && (!ctx.isIdle() || publishedThisRun)) {
			ctx.ui.notify(
				"This worker is still running. Wait for it to finish or press Stop first.",
				"warning",
			);
			return;
		}
		const hint = isCurrent
			? ""
			: " This only updates the record. It does not cancel work. To interrupt the worker, press Stop in its chat.";
		if (record.status === targetStatus) {
			if (isCurrent) ctx.ui.setStatus("delegation", record.status);
			ctx.ui.notify(`Worker "${record.title}" is already ${targetStatus}.${hint}`, "info");
			return;
		}
		record.status = targetStatus;
		record.updatedAt = new Date().toISOString();
		if (record.recovery) delete record.recovery.waitingForInput;
		writeDelegation(record);
		if (isCurrent) {
			publish(ctx, record);
		} else {
			// Ping ACB's session-info listener so every open sidebar reloads the updated file.
			ctx.ui.setStatus("delegation", self(ctx)?.status);
		}
		ctx.ui.notify(`Marked "${record.title}" as ${targetStatus}.${hint}`, "info");
		// Not awaited: the parent may be this very chat, busy with this command.
		void wakeWaitingParent(ctx, record);
	}

	const delegateCommand: Parameters<ExtensionAPI["registerCommand"]>[1] = {
		description:
			"/d [model] <task> delegates work; /d status lists recent workers; /d done|stop [id] marks status only, not cancellation",
		handler: async (rawArgs, ctx) => {
			const args = parseDelegateArgs(rawArgs);
			switch (args.kind) {
				case "usage":
					ctx.ui.notify("Usage: /d [model] <task>, /d status, or /d done|stop [id]", "warning");
					return;
				case "status":
					pi.sendMessage({
						customType: "note",
						content: formatStatusList(listDelegations(10)),
						display: true,
					});
					return;
				case "close":
					await closeWorker(ctx, args.status, args.id);
					return;
				case "report": {
					// Sent by a worker through ACB. Deliver each report once, only
					// to the chat that delegated it.
					const record = readDelegation(args.id);
					if (!record || record.parentSessionId !== sessionId(ctx)) return;
					if (
						record.status !== "done" &&
						record.status !== "failed" &&
						record.status !== "needs_input" &&
						!(record.status === "stopped" && self(ctx)?.status === "waiting")
					)
						return;
					if (record.reportSeq <= readDelivered(record.id)) return;
					writeDelivered(record.id, record.reportSeq);
					const note = {
						customType: "note",
						content: formatReport(record),
						display: true,
						details: { source: "delegate", worker: record.id },
					};
					const origin = process.env.ACB_INTERNAL_URL;
					const since = record.recovery?.startedAt || Date.parse(record.createdAt);
					if (
						self(ctx)?.status === "stopped" ||
						(origin && transportStoppedSince(origin, record.parentSessionId, since))
					) {
						pi.sendMessage(note, { triggerTurn: false });
						return;
					}
					if (!isRelaySession(ctx) && claudeMode()) {
						let accepted = false;
						pi.events.emit("claude-delegate:worker-report", {
							ctx,
							note,
							task: `${REPORT_FOLLOW_UP}\n\n${note.content}`,
							accept: () => {
								accepted = true;
							},
						});
						if (!accepted) pi.sendMessage(note, { triggerTurn: false });
						return;
					}
					pi.sendMessage(note, { triggerTurn: true, deliverAs: "followUp" });
					return;
				}
				case "recover": {
					const record = self(ctx);
					if (!record?.recovery || record.id !== args.id || record.status !== "working") return;
					if (
						record.recovery.waitingForInput ||
						record.recovery.bootId === process.env.ACB_BOOT_ID ||
						transportStoppedSince(record.recovery.origin, record.id, record.recovery.startedAt)
					)
						return;
					const instruction = [
						"Your delegated execution was interrupted by a service restart. This is its one automatic recovery attempt, not a new owner request.",
						"Continue only the existing approved task and the latest instructions in this session. First inspect the transcript, working tree, running processes and external state.",
						"The last command may have completed without its result being saved. Verify commits, pushes, deployments and other external actions before repeating them. Do not blindly replay commands.",
						"If an irreversible action has an uncertain outcome or approval is needed, stop and report needs_input. If already finished, verify and report the result without doing it again.",
						buildBrief(record),
					].join("\n\n");
					if (record.claude) {
						let accepted = false;
						pi.events.emit("claude-delegate:start", {
							ctx,
							mode: record.claude,
							task: instruction,
							accept: () => {
								accepted = true;
							},
						});
						if (accepted) return;
						await settle(ctx, record, {
							status: "needs_input",
							summary:
								"Restart recovery could not restore Claude Code. Continue this worker manually.",
						});
						return;
					}
					pi.sendUserMessage(instruction);
					return;
				}
				case "start": {
					// Sent by the delegating chat right after creating this worker.
					const record = readDelegation(args.id);
					if (!record || record.id !== sessionId(ctx)) return;
					if (record.claude) {
						let accepted = false;
						pi.events.emit("claude-delegate:start", {
							ctx,
							mode: record.claude,
							task: buildBrief(record),
							accept: () => {
								accepted = true;
							},
						});
						if (accepted) return;
						await settle(ctx, record, {
							status: "needs_input",
							summary: "Claude Code is unavailable. No substitute model was started.",
						});
						return;
					}
					pi.sendUserMessage(buildBrief(record));
					return;
				}
				case "task": {
					const model = args.rest
						? resolveModelToken(args.first, ctx.modelRegistry.getAvailable())
						: undefined;
					const prompt = delegatePrompt(model ? args.rest : args.task, model);
					if (ctx.isIdle()) pi.sendUserMessage(prompt);
					else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
				}
			}
		},
	};
	pi.registerCommand("delegate", delegateCommand);
	pi.registerCommand("d", delegateCommand);
}
