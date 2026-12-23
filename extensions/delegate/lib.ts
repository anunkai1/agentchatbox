import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { durableState } from "../../src/shared/transport-state.js";

export const DELEGATE_CLI_PATH = join(import.meta.dirname, "cli.mjs");

export function cwdGuidance(env: NodeJS.ProcessEnv = process.env): string {
	const registryDoc = env.ACB_PROJECT_REGISTRY_DOC?.trim();
	const registryHint = registryDoc
		? `: look it up in ${registryDoc} (host/server config is ${dirname(dirname(registryDoc))})`
		: "";
	return `cwd is the folder of the repository the task belongs to${registryHint}; for tasks that are not about code use this chat's folder. If it is unclear, ask the owner first.`;
}

export const STATUSES = ["working", "waiting", "needs_input", "done", "failed", "stopped"] as const;
export type DelegationStatus = (typeof STATUSES)[number];
export type ReportStatus = Exclude<DelegationStatus, "working" | "waiting">;

export const STATUS_ICONS: Record<DelegationStatus, string> = {
	working: "🟢",
	waiting: "⏳",
	needs_input: "❓",
	done: "✅",
	failed: "❌",
	stopped: "⏹",
};

export const STATUS_LABELS: Record<DelegationStatus, string> = {
	working: "working",
	waiting: "waiting for workers",
	needs_input: "needs you",
	done: "done",
	failed: "failed",
	stopped: "stopped",
};

export interface ModelChoice {
	provider: string;
	modelId: string;
	thinkingLevel: string;
}

/** One delegated task. Its id is the worker chat's session id. */
export interface Delegation {
	id: string;
	title: string;
	task: string;
	cwd: string;
	parentSessionId: string;
	/** Used to resume the parent if its chat has been closed. */
	parentModel: ModelChoice;
	workerModel: ModelChoice;
	/** Claude Code model (opus/sonnet/haiku) when the worker runs in Claude Code mode. */
	claude?: string;
	status: DelegationStatus;
	summary?: string;
	oneLiner?: string;
	/** Why this worker's model was chosen, set by quota-aware routing (see routing.ts). */
	routing?: {
		route: string;
		size: "short" | "medium" | "substantial";
		reason: string;
		/** A named model must not be silently substituted on failure. */
		pinned?: boolean;
		/** The failed worker this one re-runs, if any. */
		retryOf?: string;
	};
	/** The provider refused the worker's requests for quota or balance (not a task failure). */
	quotaFailure?: boolean;
	/** The one worker started to re-run this quota failure. */
	retriedBy?: string;
	createdAt: string;
	updatedAt: string;
	/** Bumped on every report; the parent delivers each number once. */
	reportSeq: number;
	/** Present only on new workers created with restart recovery enabled. */
	recovery?: {
		version: 1;
		origin: string;
		bootId: string;
		startedAt: number;
		waitingForInput?: boolean;
	};
}

export function delegationsDir(): string {
	return process.env.ACB_DELEGATIONS_DIR ?? join(homedir(), ".config", "acb", "delegations");
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function readDelegation(id: string, dir = delegationsDir()): Delegation | null {
	if (!ID_RE.test(id)) return null;
	try {
		return JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as Delegation;
	} catch {
		return null;
	}
}

/** One file per delegation: parent and worker are separate pi processes. */
export function writeDelegation(record: Delegation, dir = delegationsDir()): void {
	durableState(join(dir, `${record.id}.json`), record);
}

export interface DelegationFilter {
	worker?: string;
	query?: string;
	cwd?: string;
	parentSessionId?: string;
}

/** Filter before taking the last N, so older workers can be found by topic. */
export function listDelegations(
	limit: number,
	dir = delegationsDir(),
	filter: DelegationFilter = {},
): Delegation[] {
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const words = filter.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
	return names
		.map((name) => readDelegation(name.slice(0, -5), dir))
		.filter((record): record is Delegation => typeof record?.createdAt === "string")
		.filter(
			(r) =>
				(!filter.worker || r.id === filter.worker) &&
				(!filter.cwd || r.cwd === filter.cwd) &&
				(!filter.parentSessionId || r.parentSessionId === filter.parentSessionId) &&
				words.every((word) => `${r.title}\n${r.task}`.toLowerCase().includes(word)),
		)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		.slice(0, limit);
}

export function chatLink(title: string, id: string): string {
	return `[${title.replace(/[[\]]/g, "")}](/s/${id})`;
}

export function ago(fromIso: string, now = Date.now()): string {
	const minutes = Math.max(0, Math.round((now - Date.parse(fromIso)) / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} days ago`;
}

export const STATUS_NOTE =
	"Recorded status only, not live progress: working is saved at worker creation or turn start, not proof that it is still running. Records can be stale after interruptions; summaries are the last recorded reports and may predate the current turn. Do not infer results or detailed progress.";

export const BRIEF_GUIDANCE =
	"The worker cannot see this conversation. Write a self-contained brief with sections: Goal and why; Known facts (relevant paths, errors and the owner's words); Done when (required checks and the evidence to return). Include only supplied or verified facts, not invented details. Investigate gaps where possible; ask the owner only if genuinely blocked, not when the task is already clear.";

export const DISPATCH_GUIDANCE = [
	"Before spawning, use delegate_status to find relevant existing workers by topic. Prefer delegate_message for the same topic to retain context; compare the title, task and parent chat, not just the repository. Do not reuse an unrelated worker merely because it shares a repo.",
	"Workers execute the plan you or the owner approved; keep strategy and approvals in this chat. Omit the model unless the owner named one: starting a worker then checks plan allowances, picks a model with adequate allowance in both windows and says which and why, or refuses without starting anything. Give the task size (short, medium or substantial) when it is clearly smaller or larger than medium. Never start workers to work around a refusal; wait for the reset or ask the owner.",
	"When delegating independent tasks, split and dispatch them independently/concurrently where appropriate. Do not split tightly dependent work unnecessarily. After all dispatches, briefly give the owner the session links and end your turn; do not wait or poll for completion. Reports resume the original delegating chat so it can take the next step.",
];

export const ROLE_GUIDANCE =
	"Roles: openai/gpt-6.3-astra is the owner's decision-maker and planner. Other models execute the approved plan: surface significant decisions (strategy or scope changes, approvals, spending, irreversible or external actions) to the delegating chat with needs_input instead of deciding them, and never approve your own work.";

export const CHILD_WAIT_GUIDANCE =
	"If your next step depends on a child worker you delegated to, end the turn without a final report while waiting for it. Its report will resume this chat. Do not use needs_input just to wait for a child.";

/** Tells a waiting worker that a child was stopped or closed instead of reporting. */
export const ENDED_EARLY =
	"Stopped or closed early, so no result is coming. Finish without it, or report needs_input if you cannot.";

export const REPORT_FOLLOW_UP =
	"This is a worker report, not a new instruction from the owner. Use it to advance the original task if there is a useful next step already in scope. Read the full report if needed. If another worker still needs to finish, don't poll or send a redundant status update. Ask the owner only for decisions you actually need.";

export const ONE_LINER_GUIDANCE =
	"One short single-line summary for the main chat (no line breaks, under ~180 chars): state the outcome and any critical, medium, or low priority issues (e.g. 'Done; 0 critical, 1 medium, 2 low issues'). The full report stays in this worker chat.";

export const REPORT_GUIDANCE =
	"Full report for this worker chat, normally under 300 words: result, evidence (changes and checks actually run), then open questions. Never guess results. For needs_input give the exact decision, findings and recommendation; for failed give the blocker, partial work and next step; for stopped say what was completed before cancellation.";

export function formatStatusList(records: Delegation[], now = Date.now()): string {
	if (records.length === 0) return "No delegations yet.";
	const lines = records.map(
		(r) =>
			`- ${STATUS_ICONS[r.status]} ${chatLink(r.title, r.id)} · ${r.status} (recorded) · ${r.cwd} · updated ${ago(r.updatedAt, now)} · ${chatLink("parent", r.parentSessionId)}`,
	);
	return `**Last ${records.length} delegation${records.length === 1 ? "" : "s"}**\n\n${lines.join("\n")}\n\n_${STATUS_NOTE}_`;
}

/** The first message of a worker chat. The worker cannot see the parent chat. */
export function buildBrief(
	record: Pick<Delegation, "title" | "task" | "cwd" | "parentSessionId" | "claude">,
): string {
	// Claude Code cannot call pi tools, so it reports with a closing status line.
	const report = record.claude
		? [
				`Claude Code starts in its own workspace: work in ${record.cwd}, and first read the AGENTS.md there (if any) and follow it.`,
				REPORT_GUIDANCE,
				"End your final reply with these two lines:",
				"- `One-liner: <one short line with outcome and any critical/medium/low issues for the main chat>`",
				"- `Status: done` when finished, `Status: needs_input` when you need the owner's decision, `Status: failed` when you cannot finish, or `Status: stopped` when the owner cancels.",
				CHILD_WAIT_GUIDANCE,
			]
		: ["Report the outcome with delegation_report."];
	return [
		`Delegated from ${chatLink("main chat", record.parentSessionId)}.`,
		"",
		`**Task: ${record.title}**`,
		"",
		record.task.trim(),
		"",
		"---",
		`You are a worker in ${record.cwd}. Work from the goal and reason, known facts, and definition of done above. Investigate missing details rather than inventing facts or asking the owner unnecessarily when the task is clear.`,
		"You are not alone. Other workers may be editing this repository; preserve their changes and do not undo them.",
		ROLE_GUIDANCE,
		...report,
		"The delegation workflow handles notifications. Do not message the owner separately.",
		"The owner may also message you here directly.",
	].join("\n");
}

const MAX_ONE_LINER = 220;
const BARE_HEADING =
	/^(?:#+\s*)?(?:\*{1,2}|_{1,2})?(?:result|summary|evidence|open questions)(?:\*{1,2}|_{1,2})?:?\s*$/i;
const LEADING_LABEL = /^(?:\*{1,2}|_{1,2})?(?:result|summary)(?:\*{1,2}|_{1,2})?:\s*/i;

function clipOneLiner(text: string): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (single.length <= MAX_ONE_LINER) return single;
	const cut = single.slice(0, MAX_ONE_LINER);
	const space = cut.lastIndexOf(" ");
	return `${(space > 80 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function resolveOneLiner(oneLiner?: string, summary?: string): string {
	const explicit = oneLiner?.trim();
	if (explicit) return clipOneLiner(explicit);
	const raw = summary?.trim();
	if (!raw) return "";
	for (const line of raw.split(/\r?\n/)) {
		const cleaned = line
			.trim()
			.replace(/^#+\s*/, "")
			.replace(/^[-*•]\s+/, "")
			.trim();
		if (!cleaned || BARE_HEADING.test(cleaned)) continue;
		return clipOneLiner(cleaned.replace(LEADING_LABEL, "") || cleaned);
	}
	return clipOneLiner(raw);
}

const REPORT_LABELS: Record<DelegationStatus, string> = {
	working: "working",
	waiting: "waiting for workers",
	needs_input: "needs input",
	done: "completed",
	failed: "failed",
	stopped: "stopped",
};

export function formatReport(record: Delegation): string {
	const oneLiner = resolveOneLiner(record.oneLiner, record.summary);
	const head = `${STATUS_ICONS[record.status]} **Worker ${REPORT_LABELS[record.status]}** · ${chatLink(record.title, record.id)}`;
	const link = chatLink("Read report", record.id);
	return oneLiner ? `${head} — ${oneLiner} · ${link}` : `${head} · ${link}`;
}

export function telegramText(record: Delegation, publicUrl: string): string {
	const summary = (record.summary ?? "").trim();
	return [
		`${STATUS_ICONS[record.status]} Worker ${STATUS_LABELS[record.status]}: ${record.title}`,
		summary.length > 600 ? `${summary.slice(0, 600)}…` : summary,
		`${publicUrl}/s/${record.id}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

/** Full Telegram-style report note posted inside the worker chat itself. */
export function workerTelegramNote(record: Delegation): string {
	const summary = (record.summary ?? "").trim();
	return [
		`${STATUS_ICONS[record.status]} Worker ${STATUS_LABELS[record.status]}: ${record.title}`,
		summary,
	]
		.filter(Boolean)
		.join("\n\n");
}

export type DelegateArgs =
	| { kind: "status" }
	| { kind: "close"; status: "done" | "stopped"; id?: string }
	| { kind: "report"; id: string }
	| { kind: "start"; id: string }
	| { kind: "recover"; id: string }
	/** `rest` is the task if `first` turns out to name a model. */
	| { kind: "task"; task: string; first: string; rest: string }
	| { kind: "usage" };

export function parseDelegateArgs(raw: string): DelegateArgs {
	const args = raw.trim();
	if (!args) return { kind: "usage" };
	if (args === "status") return { kind: "status" };
	const close = args.match(/^(done|stop|stopped)(?:\s+(\S+))?$/);
	if (close) {
		return {
			kind: "close",
			status: close[1] === "done" ? "done" : "stopped",
			...(close[2] ? { id: close[2] } : {}),
		};
	}
	const report = args.match(/^report\s+(\S+)$/);
	if (report) return { kind: "report", id: report[1] };
	const recover = args.match(/^recover\s+(\S+)$/);
	if (recover) return { kind: "recover", id: recover[1] };
	const start = args.match(/^start\s+(\S+)$/);
	if (start) return { kind: "start", id: start[1] };
	const [first, ...rest] = args.split(/\s+/);
	return { kind: "task", task: args, first, rest: rest.join(" ") };
}

interface ModelLike {
	provider: string;
	id: string;
}

/**
 * Match `/delegate <model> <task>`'s first word to an available model: an
 * exact `provider/id` or id, else a unique id containing it. Anything else
 * is part of the task.
 */
export function resolveModelToken<T extends ModelLike>(
	token: string,
	models: readonly T[],
): T | undefined {
	const word = token.toLowerCase();
	const exact = models.find(
		(m) => `${m.provider}/${m.id}`.toLowerCase() === word || m.id.toLowerCase() === word,
	);
	if (exact) return exact;
	if (word.length < 3 || !/^[a-z0-9.-]+$/.test(word)) return undefined;
	const partial = models.filter((m) => m.id.toLowerCase().includes(word));
	const ids = new Set(partial.map((m) => `${m.provider}/${m.id}`));
	return ids.size === 1 ? partial[0] : undefined;
}

export function delegatePrompt(task: string, model?: ModelLike): string {
	const using = model ? ` Use model ${model.provider}/${model.id}.` : "";
	return [
		`Delegate this request with the delegate tool or delegate_message for an existing worker.${using} Pick the right folder first.`,
		...DISPATCH_GUIDANCE,
		BRIEF_GUIDANCE,
		"",
		`Task: ${task}`,
	].join("\n");
}

/** The newest assistant message on the branch: its text and how it ended. */
export function lastAssistant(entries: readonly unknown[]): {
	text: string;
	error?: string;
	aborted?: boolean;
	/** Cut off at the output limit, which auto-continue may resume. */
	cutOff?: boolean;
} {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as {
			type?: string;
			message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
		};
		if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
		const { content, stopReason, errorMessage } = entry.message;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.filter((b: { type?: string }) => b?.type === "text")
							.map((b: { text?: string }) => b.text ?? "")
							.join("\n")
					: "";
		return {
			text: text.trim(),
			...(stopReason === "error" ? { error: errorMessage || "the model request failed" } : {}),
			...(stopReason === "aborted" ? { aborted: true } : {}),
			...(stopReason === "length" ? { cutOff: true } : {}),
		};
	}
	return { text: "" };
}

const STATUS_LINE = /^\W*status\W*[:-][\s*_`]*(done|needs[_ ]input|failed|stopped)\b.*$/gim;
const ONE_LINER_LINE = /^\W*one[- ]?liner\W*[:-][\s*_`]*(.+)$/gim;

/** A worker's explicit closing `Status: …` (and optional `One-liner: …`) lines, and its reply without them. */
export function parseStatusLine(text: string): {
	status?: ReportStatus;
	oneLiner?: string;
	summary: string;
} {
	const matches = [...text.matchAll(STATUS_LINE)];
	const last = matches.at(-1);
	if (!last || last.index === undefined) return { summary: text.trim() };
	const word = last[1].toLowerCase().replace(" ", "_") as
		| "done"
		| "needs_input"
		| "failed"
		| "stopped";
	let stripped = `${text.slice(0, last.index)}${text.slice(last.index + last[0].length)}`;
	const oneLiners = [...stripped.matchAll(ONE_LINER_LINE)];
	const lastOneLiner = oneLiners.at(-1);
	let oneLiner: string | undefined;
	if (lastOneLiner && lastOneLiner.index !== undefined) {
		oneLiner = lastOneLiner[1].replace(/[*_`]+$/g, "").trim() || undefined;
		stripped = `${stripped.slice(0, lastOneLiner.index)}${stripped.slice(
			lastOneLiner.index + lastOneLiner[0].length,
		)}`;
	}
	return {
		status: word,
		...(oneLiner ? { oneLiner } : {}),
		summary: stripped.trim(),
	};
}

/** The parent records which report it has delivered apart from the worker's file. */
export function readDelivered(id: string, dir = delegationsDir()): number {
	try {
		return Number(readFileSync(join(dir, `${id}.delivered`), "utf8")) || 0;
	} catch {
		return 0;
	}
}

export function writeDelivered(id: string, seq: number, dir = delegationsDir()): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, `${id}.delivered`), String(seq), { mode: 0o600 });
}

/** Client for ACB's /api/internal session routes (src/server/internal-sessions.ts). */
export class AcbSessions {
	private readonly baseUrl = process.env.ACB_INTERNAL_URL;
	private readonly token = process.env.ACB_INTERNAL_TOKEN;

	get available(): boolean {
		return Boolean(this.baseUrl && this.token);
	}

	async create(cwd: string, model: ModelChoice): Promise<string> {
		const data = (await this.post("/api/internal/sessions", { cwd, ...model })) as {
			sessionId?: string;
		};
		if (!data.sessionId) throw new Error("ACB did not return a session id");
		return data.sessionId;
	}

	async prompt(
		sessionId: string,
		message: string,
		model: ModelChoice,
		requestId?: string,
	): Promise<void> {
		const result = (await this.post(
			`/api/internal/sessions/${encodeURIComponent(sessionId)}/prompt`,
			{
				message,
				...model,
				...(requestId ? { requestId } : {}),
			},
		)) as { delivery?: string };
		if (requestId && result.delivery !== "submitted")
			throw new Error("Prompt submission uncertain; inspect the worker before repeating it");
	}

	async stop(sessionId: string): Promise<void> {
		await this.post(`/api/internal/sessions/${encodeURIComponent(sessionId)}/stop`, {});
	}

	async activity(sessionId: string): Promise<unknown> {
		if (!this.available) throw new Error("delegation only works in ACB chats");
		const response = await fetch(`${this.baseUrl}/api/internal/sessions`, {
			headers: { authorization: `Bearer ${this.token}` },
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) throw new Error(`ACB status: HTTP ${response.status}`);
		const data = (await response.json()) as { sessions: Array<{ sessionId: string }> };
		return data.sessions.find((session) => session.sessionId === sessionId) ?? null;
	}

	async defaultModel(): Promise<ModelChoice | undefined> {
		if (!this.available) return undefined;
		try {
			const response = await fetch(`${this.baseUrl}/api/internal/sessions`, {
				headers: { authorization: `Bearer ${this.token}` },
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) return undefined;
			const data = (await response.json()) as { defaultModel?: ModelChoice };
			const model = data.defaultModel;
			return model?.provider && model.modelId && model.thinkingLevel ? model : undefined;
		} catch {
			return undefined;
		}
	}

	private async post(path: string, body: unknown): Promise<unknown> {
		if (!this.available) throw new Error("delegation only works in ACB chats");
		const response = await fetch(`${this.baseUrl}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(60_000),
		});
		const data = (await response.json().catch(() => ({}))) as { error?: string };
		if (!response.ok) throw new Error(`ACB: ${data.error ?? `HTTP ${response.status}`}`);
		return data;
	}
}

export interface WorkerClient {
	create(cwd: string, model: ModelChoice): Promise<string>;
	prompt(sessionId: string, message: string, model: ModelChoice): Promise<void>;
	defaultModel?(): Promise<ModelChoice | undefined>;
}

/**
 * Start a worker chat. Used by the delegate tool and by cli.ts (Claude Code).
 * The worker's own copy of the extension sends the brief on `/delegate start`.
 */
export async function startWorker(
	acb: WorkerClient,
	request: Pick<
		Delegation,
		| "title"
		| "task"
		| "cwd"
		| "parentSessionId"
		| "parentModel"
		| "workerModel"
		| "claude"
		| "routing"
	>,
): Promise<Delegation> {
	const cwd = resolve(request.cwd);
	if (!isAbsolute(request.cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
		throw new Error(`${request.cwd} is not an existing folder`);
	}
	const id = await acb.create(cwd, request.workerModel);
	const now = new Date().toISOString();
	const record: Delegation = {
		...request,
		id,
		title: request.title.trim(),
		cwd,
		status: "working",
		createdAt: now,
		updatedAt: now,
		reportSeq: 0,
		...(process.env.ACB_INTERNAL_URL &&
		process.env.ACB_BOOT_ID &&
		process.env.ACB_DELEGATION_RECOVERY !== "0"
			? {
					recovery: {
						version: 1 as const,
						origin: process.env.ACB_INTERNAL_URL,
						bootId: process.env.ACB_BOOT_ID,
						startedAt: 0,
					},
				}
			: {}),
	};
	if (!record.claude) delete record.claude;
	if (!record.routing) delete record.routing;
	writeDelegation(record);
	await acb.prompt(id, `/delegate start ${id}`, request.workerModel);
	return record;
}

/** Send an existing worker a follow-up; it continues in its own chat and reports again. */
export async function messageWorker(
	acb: WorkerClient,
	id: string,
	message: string,
): Promise<Delegation> {
	const record = readDelegation(id);
	if (!record) throw new Error(`no worker with id ${id}`);
	await acb.prompt(record.id, message, record.workerModel);
	return record;
}

export function workerLabel(record: Pick<Delegation, "claude" | "workerModel">): string {
	return record.claude
		? `Claude Code ${record.claude}`
		: `${record.workerModel.provider}/${record.workerModel.modelId}`;
}
