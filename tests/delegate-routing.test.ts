import { describe, expect, it, vi } from "vitest";
import type { Delegation } from "../extensions/delegate/lib.js";
import {
	COORDINATOR_NAME,
	chooseRoute,
	coordinatorStatus,
	inflight,
	type LocalState,
	type RouteInput,
	VENICE_MAX_WORKERS,
} from "../extensions/delegate/routing.js";
import type { Allowance } from "../extensions/plan-usage/allowance.js";

const NOW = 1_800_000_000;
const WEEK = NOW + 3 * 86400;

function reading(
	provider: Allowance["provider"],
	five: number,
	weekly: number,
	extra: Partial<Allowance> = {},
): Allowance {
	return {
		provider,
		status: "ok",
		windows: [
			{ name: "5h", leftPercent: five, resetsAt: NOW + 3600 },
			{ name: "weekly", leftPercent: weekly, resetsAt: WEEK },
		],
		fetchedAt: NOW - 30,
		...extra,
	};
}

/** The owner's real readings when this work was planned. */
const OWNER_DAY = [
	reading("gpt", 3, 35),
	reading("gemini", 65, 20),
	reading("claude", 45, 68),
	{ provider: "venice", status: "blocked", windows: [], fetchedAt: NOW - 30 } as Allowance,
];

function input(overrides: Partial<RouteInput> = {}): RouteInput {
	return {
		snapshot: OWNER_DAY,
		records: [],
		now: NOW,
		size: "medium",
		defaultRoute: "venice",
		...overrides,
	};
}

function worker(
	route: "claude" | "gemini" | "local" | "venice",
	overrides: Partial<Delegation> = {},
): Delegation {
	const model =
		route === "gemini"
			? { provider: "antigravity-acp", modelId: "gemini-4-hydrogen", thinkingLevel: "high" }
			: route === "local"
				? { provider: "local", modelId: "qwen4", thinkingLevel: "high" }
				: route === "venice"
					? { provider: "venice", modelId: "deepseek-v4-1-flash-1214", thinkingLevel: "high" }
					: { provider: "openai", modelId: "gpt-6.3-astra", thinkingLevel: "high" };
	return {
		id: `w-${Math.random()}`,
		title: "t",
		task: "t",
		cwd: "/tmp",
		parentSessionId: "p",
		parentModel: model,
		workerModel: model,
		...(route === "claude" ? { claude: "sonnet" } : {}),
		status: "working",
		createdAt: new Date((NOW - 600) * 1000).toISOString(),
		updatedAt: new Date((NOW - 60) * 1000).toISOString(),
		reportSeq: 0,
		...overrides,
	};
}

describe("choosing an execution worker", () => {
	it("on the owner's readings the blocked Venice default yields to Claude, not to the coordinator's plan", async () => {
		const decision = await chooseRoute(input());
		expect(decision).toMatchObject({ ok: true, route: "claude", size: "medium" });
		expect(decision.reason).toContain("45% 5h / 68% weekly");
		const venice = decision.candidates.find((c) => c.route === "venice");
		expect(venice).toMatchObject({ eligible: false });
		expect(venice?.reason).toContain("blocked");
		// GPT is the coordinator: never an automatic worker route.
		expect(decision.candidates.find((c) => c.route === "gpt")).toBeUndefined();
	});

	it("needs room in BOTH windows: a healthy 5-hour window cannot hide a low weekly one", async () => {
		const decision = await chooseRoute(
			input({ snapshot: [reading("claude", 90, 1)], defaultRoute: undefined, size: "short" }),
		);
		expect(decision.ok).toBe(false);
		expect(decision.reason).toContain("Nothing was started");
	});

	it("checks both minimums after subtracting in-flight work", async () => {
		for (const size of ["short", "medium", "substantial"] as const) {
			const route = (five: number, week: number) =>
				chooseRoute(
					input({
						size,
						snapshot: [reading("claude", five, week)],
						records: [worker("claude")],
					}),
				);
			expect((await route(52, 23)).route).toBe("claude");
			expect((await route(17, 14)).route).toBe("claude");
			expect((await route(16, 90)).ok).toBe(false);
			expect((await route(90, 13)).ok).toBe(false);
		}
	});

	it("keeps a healthy default instead of switching to whichever has most spare", async () => {
		const snapshot = [reading("claude", 95, 95), reading("gemini", 55, 55)];
		const decision = await chooseRoute(input({ snapshot, defaultRoute: "gemini" }));
		expect(decision.route).toBe("gemini");
	});

	it("only offers Antigravity automatically when the owner has approved it", async () => {
		const snapshot = [reading("claude", 12, 12), reading("gemini", 90, 90)];
		const off = await chooseRoute(input({ snapshot, defaultRoute: undefined, size: "short" }));
		expect(off.ok).toBe(true);
		expect(off.route).toBe("claude");
		const claudeOut = [reading("claude", 4, 5), reading("gemini", 90, 90)];
		const refused = await chooseRoute(
			input({ snapshot: claudeOut, defaultRoute: undefined, size: "short" }),
		);
		expect(refused.ok).toBe(false);
		expect(refused.candidates.find((c) => c.route === "gemini")?.reason).toContain(
			"owner approval",
		);
		const on = await chooseRoute(
			input({ snapshot: claudeOut, defaultRoute: undefined, size: "short", autoGemini: true }),
		);
		expect(on.route).toBe("gemini");
	});

	it("allows a named substantial worker at exactly 5% five-hour and 2% weekly", async () => {
		const decision = await chooseRoute(
			input({
				snapshot: [reading("claude", 5, 2)],
				size: "substantial",
				explicit: { route: "claude", label: "Claude Code opus" },
			}),
		);
		expect(decision.route).toBe("claude");
		expect(decision.reason).toContain("need 5% 5h / 2% weekly");
	});

	it("counts running workers against the allowance, so parallel dispatch cannot oversubscribe", async () => {
		const running = [worker("claude"), worker("claude")];
		expect([...inflight(running, NOW).values()][0]).toEqual({ workers: 2, points: 24 });
		// 45 - 24 = 21: both short and medium fit. Two more workers exhaust the window.
		expect((await chooseRoute(input({ records: running, size: "medium" }))).route).toBe("claude");
		expect((await chooseRoute(input({ records: running, size: "short" }))).route).toBe("claude");
		running.push(worker("claude"), worker("claude"));
		expect((await chooseRoute(input({ records: running }))).ok).toBe(false);
	});

	it("ignores finished and long-dead workers", () => {
		const old = new Date((NOW - 7 * 3600) * 1000).toISOString();
		const records = [
			worker("claude", { status: "done" }),
			worker("claude", { status: "failed" }),
			worker("claude", { updatedAt: old }),
		];
		expect(inflight(records, NOW).size).toBe(0);
	});

	it("fails closed on stale, missing, unreadable or window-less readings", async () => {
		const bad: Allowance[][] = [
			[reading("claude", 90, 90, { fetchedAt: NOW - 16 * 60 })],
			[],
			[reading("claude", 90, 90, { status: "unavailable", detail: "panel unreadable" })],
			[{ ...reading("claude", 90, 90), windows: [{ name: "5h", leftPercent: 90 }] }],
		];
		for (const snapshot of bad) {
			const decision = await chooseRoute(input({ snapshot, defaultRoute: undefined }));
			expect(decision.ok).toBe(false);
		}
	});

	it("keeps Venice usable only as the owner's own default, never as an automatic fallback", async () => {
		const venice = {
			provider: "venice",
			status: "ok",
			windows: [],
			fetchedAt: NOW - 5,
		} as Allowance;
		expect((await chooseRoute(input({ snapshot: [venice] }))).route).toBe("venice");
		expect((await chooseRoute(input({ snapshot: [venice], defaultRoute: undefined }))).ok).toBe(
			false,
		);
	});

	it("allows up to VENICE_MAX_WORKERS concurrent Venice workers and refuses beyond the cap", async () => {
		const venice = {
			provider: "venice",
			status: "ok",
			detail: "2 of 2 keys usable",
			windows: [],
			fetchedAt: NOW - 5,
		} as Allowance;
		const nine = Array.from({ length: VENICE_MAX_WORKERS - 1 }, () => worker("venice"));
		const ok = await chooseRoute(
			input({
				snapshot: [venice],
				records: nine,
				explicit: { route: "venice", label: "venice/deepseek-v4-1-flash-1214" },
			}),
		);
		expect(ok.ok).toBe(true);
		expect(ok.route).toBe("venice");
		expect(ok.reason).toContain(`${VENICE_MAX_WORKERS - 1}/${VENICE_MAX_WORKERS} running`);

		const ten = [...nine, worker("venice")];
		const full = await chooseRoute(
			input({
				snapshot: [venice],
				records: ten,
				explicit: { route: "venice", label: "venice/deepseek-v4-1-flash-1214" },
			}),
		);
		expect(full.ok).toBe(false);
		expect(full.reason).toContain(`Venice worker limit reached (${VENICE_MAX_WORKERS}/${VENICE_MAX_WORKERS} running)`);
	});
});

describe("explicit selections", () => {
	it("are honoured when healthy", async () => {
		const decision = await chooseRoute(
			input({ explicit: { route: "claude", label: "Claude Code sonnet" } }),
		);
		expect(decision).toMatchObject({ ok: true, route: "claude" });
		expect(decision.reason).toContain("Explicitly requested");
	});

	it("are refused, never replaced, when too low", async () => {
		const decision = await chooseRoute(
			input({
				snapshot: [reading("gemini", 65, 1)],
				explicit: { route: "gemini", label: "gemini" },
			}),
		);
		expect(decision.ok).toBe(false);
		expect(decision.route).toBeUndefined();
		expect(decision.reason).toContain("no other model was substituted");
		expect(decision.candidates.map((c) => c.route)).toEqual(["gemini"]);
	});

	it("an explicit coordinator-plan worker is held to the coordinator's reserve and warned about", async () => {
		const low = await chooseRoute(input({ explicit: { route: "gpt", label: "openai/x" } }));
		expect(low.ok).toBe(false);
		const rich = await chooseRoute(
			input({
				snapshot: [reading("gpt", 90, 90)],
				explicit: { route: "gpt", label: "openai/x" },
			}),
		);
		expect(rich.ok).toBe(true);
		expect(rich.warnings.join()).toContain("coordinator's own");
		// 24 left minus the 20% coordinator hold = 4: below the five-hour minimum.
		const tight = await chooseRoute(
			input({ snapshot: [reading("gpt", 24, 40)], explicit: { route: "gpt", label: "openai/x" } }),
		);
		expect(tight.ok).toBe(false);
	});

	it("models with no measured allowance proceed with a note", async () => {
		const decision = await chooseRoute(
			input({ explicit: { label: "anthropic/claude-sonnet-5-5" } }),
		);
		expect(decision.ok).toBe(true);
		expect(decision.route).toBeUndefined();
		expect(decision.warnings[0]).toContain("not checked");
	});
});

describe("local AI (Server4)", () => {
	const none = (availability: LocalState["availability"]) => vi.fn(async () => ({ availability }));
	const exhausted = [reading("claude", 4, 5)];

	it("is a fallback for short and medium tasks only when the model is already serving", async () => {
		const local = none("ready");
		const decision = await chooseRoute(
			input({ snapshot: exhausted, defaultRoute: undefined, size: "short", local }),
		);
		expect(decision.route).toBe("local");
		expect(local).toHaveBeenCalledTimes(1);
		const big = await chooseRoute(
			input({ snapshot: exhausted, defaultRoute: undefined, size: "substantial", local }),
		);
		expect(big.ok).toBe(false);
	});

	it("is never started or woken: an off or stopped Server4 is simply not a candidate", async () => {
		for (const availability of ["unreachable", "stopped", "unavailable", "unknown"] as const) {
			const decision = await chooseRoute(
				input({
					snapshot: exhausted,
					defaultRoute: undefined,
					size: "short",
					local: none(availability),
				}),
			);
			expect(decision.ok).toBe(false);
			expect(decision.candidates.find((c) => c.route === "local")?.eligible).toBe(false);
		}
		const off = await chooseRoute(
			input({
				snapshot: exhausted,
				defaultRoute: undefined,
				size: "short",
				local: none("unreachable"),
			}),
		);
		expect(off.reason).toContain("never wakes it");
	});

	it("is not even probed while a subscription route can take the task", async () => {
		const local = none("ready");
		await chooseRoute(input({ local }));
		expect(local).not.toHaveBeenCalled();
	});

	it("takes one worker at a time", async () => {
		const decision = await chooseRoute(
			input({
				snapshot: exhausted,
				defaultRoute: undefined,
				size: "short",
				records: [worker("local")],
				local: none("ready"),
			}),
		);
		expect(decision.ok).toBe(false);
	});

	it("an explicit local request is refused when Server4 is off, not rerouted", async () => {
		const decision = await chooseRoute(
			input({ explicit: { route: "local", label: "local/qwen" }, local: none("unreachable") }),
		);
		expect(decision.ok).toBe(false);
		expect(decision.reason).toContain("no other model was substituted");
	});
});

describe("coordinator status", () => {
	it("pauses major planning below the owner reserve until the reset, and never hands decisions on", () => {
		const status = coordinatorStatus(OWNER_DAY, NOW);
		expect(status).toMatchObject({ model: COORDINATOR_NAME, state: "paused", leftPercent: 3 });
		expect(status.resetsAt).toBe(NOW + 3600);
		expect(status.guidance).toContain("Pause major planning and decisions");
		expect(status.guidance).toContain("do not pass them to another model");
		expect(status.guidance).toContain("handoff note");
	});

	it("reports low, ok and unknown", () => {
		expect(coordinatorStatus([reading("gpt", 20, 70)], NOW).state).toBe("low");
		expect(coordinatorStatus([reading("gpt", 80, 70)], NOW).state).toBe("ok");
		expect(coordinatorStatus([], NOW).state).toBe("unknown");
		expect(coordinatorStatus([reading("gpt", 80, 70, { fetchedAt: NOW - 3600 })], NOW).state).toBe(
			"unknown",
		);
		expect(coordinatorStatus([reading("gpt", 80, 70, { status: "blocked" })], NOW).state).toBe(
			"paused",
		);
	});

	it("uses the tighter window's reset", () => {
		const status = coordinatorStatus([reading("gpt", 80, 8)], NOW);
		expect(status.state).toBe("paused");
		expect(status.resetsAt).toBe(WEEK);
	});
});
