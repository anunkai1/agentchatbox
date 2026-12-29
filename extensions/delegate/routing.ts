/**
 * Quota-aware choice of an execution worker. Pure: it reads a usage snapshot and
 * the records of work already running, and returns a decision with reasons.
 */
import type { Allowance, AllowanceProvider } from "../plan-usage/allowance.js";
import { MAX_DECISION_AGE_SECONDS } from "../plan-usage/allowance.js";
import type { Delegation, ModelChoice } from "./lib.js";

/** Minimum remaining in each window (owner, 19/12/2026). */
export const WORKER_FLOOR = { five: 5, weekly: 2 } as const;
/** A `working` record older than this is treated as dead, not as running. */
export const INFLIGHT_MAX_AGE_MS = 6 * 3600 * 1000;
/** Maximum concurrent workers drawing on the Venice key pool (owner, 20/12/2026). */
export const VENICE_MAX_WORKERS = 10;

export type RouteId = "gpt" | "gemini" | "claude" | "local" | "venice";

export interface Route {
	id: RouteId;
	label: string;
	/** Pi model for the worker (absent for Claude Code, which runs through /cc). */
	model?: Pick<ModelChoice, "provider" | "modelId">;
	/** Claude Code model. Never Fable: it can spend paid credits. */
	claude?: string;
}

export const ROUTES: Record<RouteId, Route> = {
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
		label: "Server4 local Muse Glimmer",
		model: { provider: "local", modelId: "muse-glimmer-1.5-30b" },
	},
	venice: {
		id: "venice",
		label: "Venice",
		// The only Venice model for workers (owner, 20/12/2026).
		model: { provider: "venice", modelId: "deepseek-v4-1-flash-1214" },
	},
};

/** One model per route, as a worker's model can be named. */
export const MODEL_CHOICES = Object.values(ROUTES)
	.map(({ claude, model }) => claude ?? `${model?.provider}/${model?.modelId}`)
	.join(", ");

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
	/** ready = the model is already serving; other = Server4 is serving a different local model. */
	availability: "ready" | "other" | "stopped" | "unavailable" | "unreachable" | "unknown";
}

export interface RouteInput {
	snapshot: readonly Allowance[];
	/** Delegation records; only working/waiting ones count. */
	records: readonly Delegation[];
	now: number;
	/** Read lazily and only when local is a candidate. */
	local?: () => Promise<LocalState>;
	/** The owner's saved ACB default model, if any (kept first when healthy). */
	defaultRoute?: RouteId;
	/** Don't retry on a provider that refused the previous worker. */
	exclude?: RouteId;
	/** An explicit model/mode: honoured or refused, never replaced. */
	explicit?: { route?: RouteId; label: string };
}

export interface Candidate {
	route: RouteId;
	eligible: boolean;
	/** Tighter remaining window, for ranking eligible routes. */
	usable?: number;
	reason: string;
}

export interface Decision {
	ok: boolean;
	route?: RouteId;
	reason: string;
	candidates: Candidate[];
	warnings: string[];
}

/** Number of workers still running, per route. */
export function inflight(records: readonly Delegation[], now: number) {
	const counts = new Map<RouteId, number>();
	for (const record of records) {
		if (record.status !== "working" && record.status !== "waiting") continue;
		if (now * 1000 - Date.parse(record.updatedAt) > INFLIGHT_MAX_AGE_MS) continue;
		const id = routeOfRecord(record);
		if (!id) continue;
		counts.set(id, (counts.get(id) ?? 0) + 1);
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
		const active = running.get(id) ?? 0;
		if (active >= VENICE_MAX_WORKERS) {
			return {
				route: id,
				eligible: false,
				reason: `Venice worker limit reached (${active}/${VENICE_MAX_WORKERS} running)`,
			};
		}
		const note = active ? ` (${active}/${VENICE_MAX_WORKERS} running)` : "";
		return {
			route: id,
			eligible: true,
			reason: `${allowance.detail ?? "balance available"}${note}`,
		};
	}
	const five = allowance.windows.find((w) => w.name === "5h");
	const week = allowance.windows.find((w) => w.name === "weekly");
	if (!five || !week) {
		return { route: id, eligible: false, reason: "5-hour or weekly window unknown" };
	}
	// The two windows have different admission thresholds. Only collapse them for ranking.
	const fits = five.leftPercent >= WORKER_FLOOR.five && week.leftPercent >= WORKER_FLOOR.weekly;
	return {
		route: id,
		eligible: fits,
		usable: Math.min(five.leftPercent, week.leftPercent),
		reason: `${five.leftPercent}% 5h / ${week.leftPercent}% weekly left (need ${WORKER_FLOOR.five}% 5h / ${WORKER_FLOOR.weekly}% weekly)`,
	};
}

async function evaluateLocal(
	input: RouteInput,
	running: ReturnType<typeof inflight>,
): Promise<Candidate> {
	if (running.get("local")) {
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
			? "Server4 is off (routing never wakes it)"
			: state.availability === "other"
				? "Server4 has a different local model loaded; routing will not change it"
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
			return done(route, `Explicitly requested ${label}: ${candidate.reason}.`);
		}
		return done(
			undefined,
			`Explicitly requested ${label} is not available: ${candidate.reason}. Nothing was started and no other model was substituted.`,
		);
	}

	// Keep a healthy default first; otherwise the plan with the most spare allowance.
	// Local AI is only used when chosen by name (owner, 29/12/2026).
	if (input.defaultRoute) {
		const candidate = await check(input.defaultRoute);
		if (candidate.eligible) {
			return done(candidate.route, `${ROUTE_NAMES[candidate.route]}: ${candidate.reason}.`);
		}
	}
	const eligible: Candidate[] = [];
	for (const id of ["claude", "gpt", "gemini", "venice"] as const) {
		const candidate = await check(id);
		if (candidate.eligible) eligible.push(candidate);
	}
	const [pick] = eligible.sort((a, b) => (b.usable ?? 0) - (a.usable ?? 0));
	if (pick) return done(pick.route, `${ROUTE_NAMES[pick.route]}: ${pick.reason}.`);
	return done(
		undefined,
		`No execution model has enough allowance. Nothing was started. ${candidates
			.map((c) => `${ROUTE_NAMES[c.route]}: ${c.reason}`)
			.join("; ")}.`,
	);
}

export const ROUTE_NAMES: Record<RouteId, string> = {
	claude: ROUTES.claude.label,
	gemini: ROUTES.gemini.label,
	gpt: ROUTES.gpt.label,
	local: ROUTES.local.label,
	venice: ROUTES.venice.label,
};

/** One line per running worker, for the report. */
export function describeInflight(records: readonly Delegation[], now: number): string {
	const running = inflight(records, now);
	if (running.size === 0) return "none";
	return [...running.entries()].map(([id, v]) => `${ROUTE_NAMES[id]}: ${v} running`).join("; ");
}
