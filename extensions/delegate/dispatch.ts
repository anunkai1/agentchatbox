/**
 * Starting workers through quota-aware routing, shared by the Pi `delegate` tool
 * and the Claude Code CLI. routing.ts decides; this file gathers the inputs
 * (usage snapshot, running workers, optional Server4 status), starts at most one
 * worker under a lock, and words the outcome for the caller.
 *
 * It never wakes Server4, never changes its mode and never spends credits.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { lock } from "proper-lockfile";
import { readModelThinking } from "../../src/server/model-thinking.js";
import type { Allowance } from "../plan-usage/allowance.js";
import { loadAllowances, sanitiseDetail } from "../plan-usage/allowance.js";
import { brisbane } from "../plan-usage/format.js";
import {
	type Delegation,
	delegationsDir,
	listDelegations,
	type ModelChoice,
	readDelegation,
	startWorker,
	type WorkerClient,
	writeDelegation,
} from "./lib.js";
import {
	type CoordinatorStatus,
	chooseRoute,
	coordinatorStatus,
	DEFAULT_SIZE,
	type Decision,
	describeInflight,
	type LocalState,
	ROUTE_NAMES,
	ROUTES,
	type RouteId,
	routeOfModel,
	type TaskSize,
} from "./routing.js";

const exec = promisify(execFile);

export interface RoutingDeps {
	snapshot(): Promise<Allowance[]>;
	local(): Promise<LocalState>;
	records(): Delegation[];
	now(): number;
	autoGemini: boolean;
}

/**
 * Server4's own read-only `local-ai status`. If the host is off the SSH attempt
 * just fails: nothing is woken, started or switched.
 */
export async function probeLocalAi(): Promise<LocalState> {
	if (OFFLINE()) return { availability: "unknown" };
	try {
		const { stdout } = await exec(
			"ssh",
			["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "server4", "local-ai", "status"],
			{ timeout: 12_000, maxBuffer: 64 * 1024 },
		);
		const api = stdout.match(/^Qwen API[ \t]*:[ \t]*(ready|unavailable)[ \t]*\r?$/m)?.[1];
		if (api === "ready") return { availability: "ready" };
		if (api !== "unavailable") return { availability: "unknown" };
		return {
			availability: /^llama-server\.service[ \t]+inactive\b/m.test(stdout)
				? "stopped"
				: "unavailable",
		};
	} catch (error) {
		return { availability: (error as { code?: number }).code === 255 ? "unreachable" : "unknown" };
	}
}

/** Tests and offline use: cached readings only, no SSH to Server4. */
const OFFLINE = () => process.env.ACB_ROUTING_OFFLINE === "1";

export function defaultRouting(
	events?: NonNullable<Parameters<typeof loadAllowances>[0]>["events"],
): RoutingDeps {
	return {
		snapshot: () => loadAllowances({ events, live: !OFFLINE() }),
		local: probeLocalAi,
		records: () => listDelegations(Number.POSITIVE_INFINITY),
		now: () => Date.now() / 1000,
		autoGemini: process.env.ACB_DELEGATE_AUTO_ANTIGRAVITY === "1",
	};
}

export interface RoutedRequest {
	title: string;
	task: string;
	cwd: string;
	parentSessionId: string;
	parentModel: ModelChoice;
	/** A model or Claude Code mode the owner or coordinator asked for by name. */
	explicit?: { model?: ModelChoice; claude?: string };
	/** ACB's saved default model (or the parent's) used when nothing is explicit. */
	defaultModel: ModelChoice;
	thinking?: string;
	size?: TaskSize;
	retryOf?: string;
	exclude?: RouteId;
}

export interface RoutedStart {
	record?: Delegation;
	decision: Decision;
	coordinator: CoordinatorStatus;
	/** Human-readable outcome for the tool result or CLI output. */
	text: string;
}

export function formatDecision(
	decision: Decision,
	coordinator: CoordinatorStatus,
	load: string,
): string {
	return [
		decision.ok
			? `Routing (${decision.size} task): ${decision.reason}`
			: `Not started. ${decision.reason}`,
		...decision.warnings.map((warning) => `Note: ${warning}`),
		`Running workers: ${load}.`,
		`Coordinator: ${coordinator.guidance}`,
	].join("\n");
}

/** Turn a decision's route into the worker's model, keeping the owner's default model when it is the route. */
function workerFor(
	request: RoutedRequest,
	route: RouteId,
): { model: ModelChoice; claude?: string } {
	const { defaultModel, parentModel, thinking, explicit } = request;
	if (explicit?.model && routeOfModel(explicit.model.provider) === route) {
		return { model: thinking ? { ...explicit.model, thinkingLevel: thinking } : explicit.model };
	}
	if (route === "claude") {
		// Claude Code runs the work; the Pi-side model is only the chat's placeholder.
		return { model: parentModel, claude: explicit?.claude ?? ROUTES.claude.claude };
	}
	if (!explicit && routeOfModel(defaultModel.provider) === route) {
		return { model: thinking ? { ...defaultModel, thinkingLevel: thinking } : defaultModel };
	}
	const chosen = ROUTES[route as keyof typeof ROUTES].model;
	if (!chosen) throw new Error(`no model is configured for ${route}`);
	return {
		model: {
			...chosen,
			thinkingLevel:
				thinking ??
				readModelThinking(chosen.provider, chosen.modelId) ??
				defaultModel.thinkingLevel,
		},
	};
}

async function withRoutingLock<T>(fn: () => Promise<T>): Promise<T> {
	const dir = delegationsDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const release = await lock(join(dir, "routing"), {
		realpath: false,
		stale: 90_000,
		retries: { retries: 120, minTimeout: 50, maxTimeout: 250 },
	});
	try {
		return await fn();
	} finally {
		await release().catch(() => {});
	}
}

/**
 * Preflight and start one worker, or start nothing. An explicit model or mode is
 * checked, then honoured or refused: it is never replaced by another model.
 */
export async function startRoutedWorker(
	acb: WorkerClient,
	deps: RoutingDeps,
	request: RoutedRequest,
): Promise<RoutedStart> {
	const size = request.size ?? DEFAULT_SIZE;
	// Slow readings happen before the lock; the decision and the start happen inside it.
	const snapshot = await deps.snapshot();
	const coordinator = coordinatorStatus(snapshot, deps.now());
	return withRoutingLock(async () => {
		const explicitRoute = request.explicit
			? request.explicit.claude
				? "claude"
				: routeOfModel(request.explicit.model?.provider ?? "")
			: undefined;
		const defaultRoute = routeOfModel(request.defaultModel.provider);
		const label = request.explicit
			? request.explicit.claude
				? `Claude Code ${request.explicit.claude}`
				: `${request.explicit.model?.provider}/${request.explicit.model?.modelId}`
			: `default ${request.defaultModel.provider}/${request.defaultModel.modelId}`;
		const workers = deps.records();
		const decision = await chooseRoute({
			snapshot,
			records: workers,
			now: deps.now(),
			size,
			local: deps.local,
			autoGemini: deps.autoGemini,
			exclude: request.exclude,
			...(request.explicit ? { explicit: { route: explicitRoute, label } } : { defaultRoute }),
		});
		const load = describeInflight(workers, deps.now());
		if (decision.ok && request.explicit?.claude === "fable") {
			decision.warnings.push(
				"Fable can spend paid credits; the allowance check does not cover that.",
			);
		}
		if (!decision.ok) {
			return { decision, coordinator, text: formatDecision(decision, coordinator, load) };
		}
		// An unmeasured model (no allowance to check) is used exactly as named or saved.
		const route = decision.route;
		const target: { model: ModelChoice; claude?: string } = route
			? workerFor(request, route)
			: { model: request.explicit?.model ?? request.defaultModel };
		const record = await startWorker(acb, {
			title: request.title,
			task: request.task,
			cwd: request.cwd,
			parentSessionId: request.parentSessionId,
			parentModel: request.parentModel,
			workerModel: target.model,
			claude: target.claude,
			routing: {
				route: route ?? "unmeasured",
				size,
				...(request.explicit ? { pinned: true } : {}),
				reason: decision.reason.slice(0, 400),
				...(request.retryOf ? { retryOf: request.retryOf } : {}),
			},
		});
		const named = route ? ROUTE_NAMES[route] : `${target.model.provider}/${target.model.modelId}`;
		return {
			record,
			decision,
			coordinator,
			text: `${formatDecision(decision, coordinator, load)}\nWorker model: ${named}.`,
		};
	});
}

// ---- recovery of quota failures ---------------------------------------------

const QUOTA_FAILURE =
	/^(?:HTTP(?: error)?[: ]+)?(?:402|429)\b|payment required|insufficient (?:usd|diem|balance|credit|funds|quota)|(?:quota|usage limit|rate.?limit) (?:reached|exceeded|exhausted)|out of credits/i;

// Claude Code reports subscription exhaustion without an HTTP status. Require
// the provider's reset notice, not just a reference to a limit in a task error.
const CLAUDE_PLAN_LIMIT =
	/^(?:⚠️?\s*)?you['’]ve hit your (?:5-hour|weekly) limit\s*·\s*resets\s+\S/i;

export function isQuotaFailure(text: string | undefined): boolean {
	return Boolean(text && (QUOTA_FAILURE.test(text) || CLAUDE_PLAN_LIMIT.test(text)));
}

/** Where Pi keeps a worker's transcript, if it can be found. */
export function transcriptPath(record: Pick<Delegation, "id" | "cwd">): string | undefined {
	// Same layout as sessionsDirFor in src/server/session-list.ts, which cannot be imported
	// here: it pulls in server config that the CLI process does not have.
	const root =
		process.env.PI_CODING_AGENT_SESSION_DIR ?? join(homedir(), ".pi", "agent", "sessions");
	const stripped = record.cwd.startsWith("/") ? record.cwd.slice(1) : record.cwd;
	const dir = join(root, `--${stripped.replace(/\//g, "-")}--`);
	if (!existsSync(dir)) return undefined;
	const name = readdirSync(dir).find((file) => file.endsWith(`_${record.id}.jsonl`));
	return name ? join(dir, name) : undefined;
}

/** How many tool calls the worker made before it failed: 0 means nothing could have happened. */
export function toolCallCount(path: string | undefined): number | undefined {
	if (!path) return undefined;
	try {
		let calls = 0;
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (!line.includes('"toolCall"')) continue;
			const content = (JSON.parse(line) as { message?: { content?: Array<{ type?: string }> } })
				.message?.content;
			if (Array.isArray(content))
				calls += content.filter((block) => block.type === "toolCall").length;
		}
		return calls;
	} catch {
		return undefined;
	}
}

export function retryBrief(
	record: Delegation,
	transcript: string | undefined,
	calls: number | undefined,
): string {
	const activity =
		calls === undefined
			? "Its activity could not be read, so assume it may have changed things."
			: calls === 0
				? "It made no tool calls before failing, so nothing should have changed."
				: `It made ${calls} tool call(s) before failing, so files, processes or external state may have changed.`;
	return [
		`Resumed worker. The previous worker for this task (${record.id}) stopped on a provider quota/balance failure (${(record.summary ?? "").slice(0, 160)}), not a task failure. ${activity}${transcript ? ` Its transcript: ${transcript}` : ""}`,
		"This is the single automatic re-run. First inspect that transcript, the working tree, running processes and any external state. Verify before repeating anything; do not blindly replay commands. If an irreversible or external action has an uncertain outcome, stop and report needs_input. Continue the original task below, keeping all of its constraints.",
		"",
		"---",
		"",
		record.task,
	].join("\n");
}

/**
 * Re-run one quota-failed worker through routing, once. Nothing changes if the
 * record is not a quota failure, was already re-run, or no model has allowance.
 */
export async function retryQuotaFailure(
	acb: WorkerClient,
	deps: RoutingDeps,
	id: string,
	defaultModel: ModelChoice,
): Promise<RoutedStart & { refusal?: string }> {
	const failed = readDelegation(id);
	const none = (refusal: string) => ({
		refusal,
		decision: { ok: false, size: DEFAULT_SIZE, reason: refusal, candidates: [], warnings: [] },
		coordinator: coordinatorStatus([], deps.now()),
		text: refusal,
	});
	if (!failed) return none(`no worker with id ${id}`);
	if (failed.status !== "failed") return none(`worker ${id} is ${failed.status}, not failed`);
	if (failed.routing?.retryOf) return none("already a retry; no further re-runs allowed");
	if (failed.routing?.pinned) return none("named model: wait for its reset, no substitution");
	if (!isQuotaFailure(failed.summary)) {
		return none(
			"the failure was not a quota or balance refusal; re-running could repeat a real fault",
		);
	}
	if (failed.retriedBy)
		return none(`already re-run once (${failed.retriedBy}); not retrying again`);
	// Claim the one retry before starting so two callers cannot both run it.
	const claimed = await withRoutingLock(async () => {
		const fresh = readDelegation(id);
		if (fresh?.status !== "failed" || fresh.retriedBy || fresh.reportSeq !== failed.reportSeq)
			return false;
		fresh.retriedBy = "pending";
		writeDelegation(fresh);
		return true;
	});
	if (!claimed) return none("another caller is already re-running this worker");
	const transcript = transcriptPath(failed);
	const calls = toolCallCount(transcript);
	let outcome: RoutedStart;
	try {
		// A cached positive balance must not send a retry back to the provider that just refused it.
		const refused = routeOfModel(failed.workerModel.provider, failed.claude);
		outcome = await startRoutedWorker(acb, deps, {
			exclude: refused,
			title: `${failed.title} — resumed`,
			task: retryBrief(failed, transcript, calls),
			cwd: failed.cwd,
			parentSessionId: failed.parentSessionId,
			parentModel: failed.parentModel,
			defaultModel,
			size: failed.routing?.size ?? DEFAULT_SIZE,
			retryOf: failed.id,
		});
	} catch (error) {
		// The start is uncertain: leave the claim so it cannot be repeated blindly.
		throw new Error(
			`re-run may have partly started; inspect before retrying (${(error as Error).message})`,
		);
	}
	const latest = readDelegation(id);
	if (latest) {
		if (outcome.record) latest.retriedBy = outcome.record.id;
		else delete latest.retriedBy;
		writeDelegation(latest);
	}
	return outcome;
}

/** What a model may see of the allowances: no labels, keys or raw provider text. */
export function usageReport(snapshot: readonly Allowance[], now: number) {
	return {
		asOf: `${brisbane(now)} AEST`,
		coordinator: coordinatorStatus(snapshot, now),
		providers: snapshot.map((entry) => ({
			provider: entry.provider,
			status: entry.status,
			...(entry.detail ? { detail: sanitiseDetail(entry.detail) } : {}),
			windows: entry.windows.map((window) => ({
				window: window.name,
				leftPercent: window.leftPercent,
				resets: window.resetsAt ? `${brisbane(window.resetsAt)} AEST` : "window starts on use",
			})),
			readingAgeSeconds: Math.max(0, Math.round(now - entry.fetchedAt)),
		})),
		runningWorkers: describeInflight(listDelegations(Number.POSITIVE_INFINITY), now),
		policy:
			"Workers start only with adequate allowance in both windows (>=10% short, >=25% medium, >=50% substantial, after running workers and the coordinator's hold); under 10% is the owner's reserve. Stale, unreadable or blocked readings count as unavailable. Execution only: decisions and planning stay with the coordinator.",
	};
}
