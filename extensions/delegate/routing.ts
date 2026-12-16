/**
 * Quota-aware choice of an execution worker. Pure: it reads a usage snapshot and
 * the records of work already running, and returns a decision with reasons.
 *
 * Roles: the coordinator (GPT Astra) makes the important decisions and plans and
 * is never chosen, replaced or downgraded here. This module only picks which
 * model executes an already-approved task.
 */
import type { Allowance, AllowanceProvider } from "../plan-usage/allowance.js";
import { MAX_DECISION_AGE_SECONDS } from "../plan-usage/allowance.js";
import { brisbane } from "../plan-usage/format.js";
import type { Delegation, ModelChoice } from "./lib.js";

/** The boss. Its allowance is the ChatGPT plan. */
export const COORDINATOR = {
	provider: "openai",
	modelId: "gpt-6.3-astra",
	allowance: "gpt",
} as const;
export const COORDINATOR_NAME = `${COORDINATOR.provider}/${COORDINATOR.modelId}`;

/** Never spend the last of any window: it belongs to the owner. */
export const OWNER_RESERVE = 10;
/** Extra headroom on the coordinator's own plan, so workers cannot starve it. */
export const COORDINATOR_HOLD = 20;
/** Remaining allowance (after the coordinator hold and in-flight work) needed per task size; under 10% is the owner reserve. */
export const SIZE_FLOOR = { short: 10, medium: 25, substantial: 50 } as const;
/** Planning allowance each running worker is assumed to use, in percentage points per window. */
export const SIZE_COST = { short: 5, medium: 12, substantial: 25 } as const;
/** A `working` record older than this is treated as dead, not as consuming allowance. */
export const INFLIGHT_MAX_AGE_MS = 6 * 3600 * 1000;

export type TaskSize = keyof typeof SIZE_FLOOR;
export const TASK_SIZES = Object.keys(SIZE_FLOOR) as TaskSize[];
export const DEFAULT_SIZE: TaskSize = "medium";

export type RouteId = "gpt" | "gemini" | "claude" | "local" | "venice";

export interface Route {
	id: RouteId;
	label: string;
	/** Pi model for the worker (absent for Claude Code, which runs through /cc). */
	model?: Pick<ModelChoice, "provider" | "modelId">;
	/** Claude Code model. Never Fable: it can spend paid credits. */
	claude?: string;
}

export const ROUTES: Record<Exclude<RouteId, "venice">, Route> = {
	claude: { id: "claude", label: "Claude Code sonnet (subscription)", claude: "sonnet" },
	gemini: {
		id: "gemini",
		label: "Antigravity Gemini",
		model: { provider: "antigravity-acp", modelId: "gemini-4-hydrogen" },
	},
	gpt: {
		id: "gpt",
		label: "ChatGPT plan",
		model: { provider: "openai", modelId: "gpt-6.3-astra" },
	},
	local: {
		id: "local",
		label: "Server4 local Qwen",
		model: { provider: "local", modelId: "qwen4-35b-a3b-ud-q3" },
	},
};

/** Which route's allowance a model draws on; undefined = not measured. */
export function routeOfModel(provider: string, claude?: string): RouteId | undefined {
	if (claude) return "claude";
	switch (provider) {
		case "openai":
		case "openai-codex":
			return "gpt";
		case "antigravity-acp":
			return "gemini";
		case "local":
			return "local";
		case "venice":
			return "venice";
		default:
			return undefined;
	}
}

export function routeOfRecord(
	record: Pick<Delegation, "claude" | "workerModel">,
): RouteId | undefined {
	return routeOfModel(record.workerModel.provider, record.claude);
}

export interface LocalState {
	/** ready = the model is already serving and nothing else holds the GPU. */
	availability: "ready" | "stopped" | "unavailable" | "unreachable" | "unknown";
}

export interface RouteInput {
	snapshot: readonly Allowance[];
	/** Delegation records; only working/waiting ones count. */
	records: readonly Delegation[];
	now: number;
	size: TaskSize;
	/** Read lazily and only when local is a candidate. */
	local?: () => Promise<LocalState>;
	/** The owner's saved ACB default model, if any (kept first when healthy). */
	defaultRoute?: RouteId;
	/** Don't retry on a provider that refused the previous worker. */
	exclude?: RouteId;
	/** Antigravity automation needs the owner's say-so (see infra overview). */
	autoGemini?: boolean;
	/** An explicit model/mode: honoured or refused, never replaced. */
	explicit?: { route?: RouteId; label: string };
}

export interface Candidate {
	route: RouteId;
	eligible: boolean;
	/** Percentage points usable for new work after reserve, hold and in-flight work. */
	usable?: number;
	reason: string;
}

export interface Decision {
	ok: boolean;
	route?: RouteId;
	size: TaskSize;
	reason: string;
	candidates: Candidate[];
	warnings: string[];
}

export function sizeBand(usable: number): TaskSize | "none" {
	if (usable >= SIZE_FLOOR.substantial) return "substantial";
	if (usable >= SIZE_FLOOR.medium) return "medium";
	if (usable >= SIZE_FLOOR.short) return "short";
	return "none";
}

const rank = (size: TaskSize) => TASK_SIZES.indexOf(size);

/** Workers still drawing on an allowance, per route. */
export function inflight(records: readonly Delegation[], now: number) {
	const counts = new Map<RouteId, { workers: number; points: number }>();
	for (const record of records) {
		if (record.status !== "working" && record.status !== "waiting") continue;
		if (now * 1000 - Date.parse(record.updatedAt) > INFLIGHT_MAX_AGE_MS) continue;
		const id = routeOfRecord(record);
		if (!id) continue;
		const entry = counts.get(id) ?? { workers: 0, points: 0 };
		entry.workers++;
		entry.points += SIZE_COST[record.routing?.size ?? DEFAULT_SIZE];
		counts.set(id, entry);
	}
	return counts;
}

function evaluate(
	id: Exclude<RouteId, "local">,
	input: RouteInput,
	running: ReturnType<typeof inflight>,
): Candidate {
	const allowance = input.snapshot.find((entry) => entry.provider === (id as AllowanceProvider));
	if (!allowance) return { route: id, eligible: false, reason: "no reading" };
	const age = input.now - allowance.fetchedAt;
	if (allowance.status === "blocked") {
		return {
			route: id,
			eligible: false,
			reason: `blocked${allowance.detail ? `: ${allowance.detail}` : ""}`,
		};
	}
	if (allowance.status !== "ok") {
		return {
			route: id,
			eligible: false,
			reason: `unreadable${allowance.detail ? `: ${allowance.detail}` : ""}`,
		};
	}
	if (age > MAX_DECISION_AGE_SECONDS || age < -60) {
		return { route: id, eligible: false, reason: "reading is stale" };
	}
	if (id === "venice") {
		// A positive balance is not a task budget. Don't queue several jobs against the same key pool.
		if (running.get(id)?.workers)
			return { route: id, eligible: false, reason: "Venice pool already assigned" };
		return { route: id, eligible: true, reason: allowance.detail ?? "balance available" };
	}
	const five = allowance.windows.find((w) => w.name === "5h");
	const week = allowance.windows.find((w) => w.name === "weekly");
	if (!five || !week) {
		return { route: id, eligible: false, reason: "5-hour or weekly window unknown" };
	}
	// Bands apply to what is left in the tighter window once running workers and the
	// coordinator's hold are set aside; under the owner reserve nothing is spendable.
	const reserved = running.get(id)?.points ?? 0;
	const hold = id === COORDINATOR.allowance ? COORDINATOR_HOLD : 0;
	const usable = Math.min(five.leftPercent, week.leftPercent) - reserved - hold;
	const detail = `${five.leftPercent}% 5h / ${week.leftPercent}% weekly left${
		hold ? `, ${hold}% held for the coordinator` : ""
	}${reserved ? `, ${reserved}% set aside for ${running.get(id)?.workers} running worker(s)` : ""} = ${Math.max(usable, 0)}% spendable (${sizeBand(usable)}; ${OWNER_RESERVE}% owner reserve protected)`;
	const band = sizeBand(usable);
	const fits = band !== "none" && rank(input.size) <= rank(band);
	return {
		route: id,
		eligible: fits,
		usable,
		reason: fits ? detail : `${detail}; too little for a ${input.size} task`,
	};
}

async function evaluateLocal(
	input: RouteInput,
	running: ReturnType<typeof inflight>,
): Promise<Candidate> {
	if (input.size === "substantial") {
		return {
			route: "local",
			eligible: false,
			reason: "local model is for short/medium tasks only",
		};
	}
	if (running.get("local")?.workers) {
		return {
			route: "local",
			eligible: false,
			reason: "a local worker is already running (single slot)",
		};
	}
	if (!input.local) return { route: "local", eligible: false, reason: "local status not checked" };
	let state: LocalState;
	try {
		state = await input.local();
	} catch {
		return { route: "local", eligible: false, reason: "local status unreadable" };
	}
	if (state.availability === "ready") {
		return {
			route: "local",
			eligible: true,
			reason: "Server4 up, model serving (no wake, no mode change)",
		};
	}
	const why =
		state.availability === "unreachable"
			? "Server4 is off (routing never wakes it; that needs the on-demand orchestration Astra must approve)"
			: `Server4 model is ${state.availability}; routing will not start it or change modes`;
	return { route: "local", eligible: false, reason: why };
}

/** Choose an execution route, or refuse with reasons. */
export async function chooseRoute(input: RouteInput): Promise<Decision> {
	const running = inflight(input.records, input.now);
	const candidates: Candidate[] = [];
	const warnings: string[] = [];
	const check = async (id: RouteId) => {
		const cached = candidates.find((c) => c.route === id);
		if (cached) return cached;
		const candidate: Candidate =
			id === input.exclude
				? { route: id, eligible: false, reason: "refused the original worker" }
				: id === "local"
					? await evaluateLocal(input, running)
					: evaluate(id, input, running);
		candidates.push(candidate);
		return candidate;
	};
	const done = (route: RouteId | undefined, reason: string): Decision => ({
		ok: route !== undefined,
		...(route ? { route } : {}),
		size: input.size,
		reason,
		candidates,
		warnings,
	});

	if (input.explicit) {
		const { route, label } = input.explicit;
		if (!route) {
			warnings.push(`${label} has no measured allowance; it was not checked.`);
			return {
				...done(undefined, ""),
				ok: true,
				reason: `Explicitly requested ${label}: not an allowance-measured provider, so it was not checked.`,
			};
		}
		const candidate = await check(route);
		if (candidate.eligible) {
			if (route === "gpt") {
				warnings.push(`${label} draws on the coordinator's own ChatGPT allowance.`);
			}
			return done(route, `Explicitly requested ${label}: ${candidate.reason}.`);
		}
		return done(
			undefined,
			`Explicitly requested ${label} is not available: ${candidate.reason}. Nothing was started and no other model was substituted.`,
		);
	}

	const order: RouteId[] = [];
	if (input.defaultRoute) order.push(input.defaultRoute);
	const bySpare = ["claude", ...(input.autoGemini ? ["gemini"] : [])] as RouteId[];
	for (const id of bySpare) if (!order.includes(id)) order.push(id);
	// The coordinator's own plan is never an automatic worker route.
	const auto = order.filter((id) => id !== "gpt" || id === input.defaultRoute);
	const eligible: Candidate[] = [];
	for (const id of auto) {
		const candidate = await check(id);
		if (candidate.eligible) eligible.push(candidate);
	}
	if (!input.autoGemini && !candidates.some((c) => c.route === "gemini")) {
		candidates.push({
			route: "gemini",
			eligible: false,
			reason:
				"automatic Antigravity routing is off (owner approval needed); explicit selection still works",
		});
	}
	// Keep a healthy default first; otherwise the route with the most spare allowance.
	const defaultPick = eligible.find((c) => c.route === input.defaultRoute);
	const pick = defaultPick ?? [...eligible].sort((a, b) => (b.usable ?? 0) - (a.usable ?? 0))[0];
	if (pick) {
		return done(pick.route, `${ROUTE_NAMES[pick.route]}: ${pick.reason}.`);
	}
	const local = await check("local");
	if (local.eligible) return done("local", `${ROUTE_NAMES.local}: ${local.reason}.`);
	return done(
		undefined,
		`No execution model has enough allowance for a ${input.size} task. Nothing was started. ${candidates
			.map((c) => `${ROUTE_NAMES[c.route]}: ${c.reason}`)
			.join("; ")}.`,
	);
}

export const ROUTE_NAMES: Record<RouteId, string> = {
	claude: ROUTES.claude.label,
	gemini: ROUTES.gemini.label,
	gpt: ROUTES.gpt.label,
	local: ROUTES.local.label,
	venice: "Venice (pay-per-use)",
};

// ---- coordinator status ------------------------------------------------------

export interface CoordinatorStatus {
	model: string;
	state: "ok" | "low" | "paused" | "unknown";
	leftPercent?: number;
	resetsAt?: number;
	resetsAtAest?: string;
	guidance: string;
}

/** What the boss has left. Below the owner reserve, major planning waits for the reset. */
export function coordinatorStatus(snapshot: readonly Allowance[], now: number): CoordinatorStatus {
	const gpt = snapshot.find((entry) => entry.provider === "gpt");
	const base = { model: COORDINATOR_NAME };
	if (!gpt || gpt.status === "unavailable" || now - gpt.fetchedAt > MAX_DECISION_AGE_SECONDS) {
		return {
			...base,
			state: "unknown",
			guidance: `${COORDINATOR_NAME}'s allowance could not be read. Treat it as possibly short: keep decisions small and do not hand them to another model.`,
		};
	}
	const binding = [...gpt.windows].sort((a, b) => a.leftPercent - b.leftPercent)[0];
	const left = gpt.status === "blocked" ? 0 : (binding?.leftPercent ?? 0);
	const resetsAt = binding?.resetsAt;
	const when = resetsAt ? `${brisbane(resetsAt)} AEST` : "its next reset";
	const fields = {
		...base,
		leftPercent: left,
		...(resetsAt ? { resetsAt, resetsAtAest: when } : {}),
	};
	if (left < OWNER_RESERVE) {
		return {
			...fields,
			state: "paused",
			guidance: `${COORDINATOR_NAME} has ${left}% left until ${when}. Pause major planning and decisions until then; do not pass them to another model. Approved work may continue on workers. Before pausing, write the current plan, approved decisions and pending decisions into a handoff note for ${COORDINATOR_NAME} to resume.`,
		};
	}
	if (left < SIZE_FLOOR.medium) {
		return {
			...fields,
			state: "low",
			guidance: `${COORDINATOR_NAME} has ${left}% left until ${when}. Spend it on decisions only: delegate execution, keep replies short, and queue anything non-essential.`,
		};
	}
	return {
		...fields,
		state: "ok",
		guidance: `${COORDINATOR_NAME} has ${left}% left until ${when}.`,
	};
}

/** One line per running worker, for the report. */
export function describeInflight(records: readonly Delegation[], now: number): string {
	const running = inflight(records, now);
	if (running.size === 0) return "no workers counted against allowance";
	return [...running.entries()]
		.map(([id, v]) => `${ROUTE_NAMES[id]}: ${v.workers} running (~${v.points}%)`)
		.join("; ");
}
