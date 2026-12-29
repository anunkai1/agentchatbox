import { describe, expect, it, vi } from "vitest";
import type { Delegation } from "../extensions/delegate/lib.js";
import {
	chooseRoute,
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
	it("on the owner's readings the blocked Venice default yields to Claude, the plan with the most left", async () => {
		const decision = await chooseRoute(input());
		expect(decision).toMatchObject({ ok: true, route: "claude" });
		expect(decision.reason).toContain("45% 5h / 68% weekly");
		const venice = decision.candidates.find((c) => c.route === "venice");
		expect(venice).toMatchObject({ eligible: false });
		expect(venice?.reason).toContain("blocked");
	});

	it("picks the ChatGPT plan automatically when it has the most left", async () => {
		const decision = await chooseRoute(
			input({
				snapshot: [reading("claude", 45, 68), reading("gpt", 80, 70)],
				defaultRoute: undefined,
			}),
		);
		expect(decision).toMatchObject({ ok: true, route: "gpt" });
	});

	it("needs room in BOTH windows: a healthy 5-hour window cannot hide a low weekly one", async () => {
		const decision = await chooseRoute(
			input({ snapshot: [reading("claude", 90, 1)], defaultRoute: undefined }),
		);
		expect(decision.ok).toBe(false);
		expect(decision.reason).toContain("Nothing was started");
	});

	it("checks both minimums", async () => {
		const route = (five: number, week: number) =>
			chooseRoute(input({ snapshot: [reading("claude", five, week)] }));
		expect((await route(5, 2)).route).toBe("claude");
		expect((await route(4, 90)).ok).toBe(false);
		expect((await route(90, 1)).ok).toBe(false);
	});

	it("keeps a healthy default instead of switching to whichever has most spare", async () => {
		const snapshot = [reading("claude", 95, 95), reading("gemini", 55, 55)];
		const decision = await chooseRoute(input({ snapshot, defaultRoute: "gemini" }));
		expect(decision.route).toBe("gemini");
	});

	it("picks Antigravity automatically when it has the most left", async () => {
		const snapshot = [reading("claude", 12, 12), reading("gemini", 90, 90)];
		const decision = await chooseRoute(input({ snapshot, defaultRoute: undefined }));
		expect(decision.route).toBe("gemini");
	});

	it("allows a named worker at exactly 5% five-hour and 2% weekly", async () => {
		const decision = await chooseRoute(
			input({
				snapshot: [reading("claude", 5, 2)],
				explicit: { route: "claude", label: "Claude Code opus" },
			}),
		);
		expect(decision.route).toBe("claude");
		expect(decision.reason).toContain("need 5% 5h / 2% weekly");
	});

	it("does not guess what running workers will use", async () => {
		const running = Array.from({ length: 4 }, () => worker("claude"));
		expect(inflight(running, NOW).get("claude")).toBe(4);
		const decision = await chooseRoute(
			input({ snapshot: [reading("claude", 5, 2)], records: running }),
		);
		expect(decision.route).toBe("claude");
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

	it("uses Venice automatically when the plans are out of allowance", async () => {
		const venice = { provider: "venice", status: "ok", windows: [], fetchedAt: NOW } as Allowance;
		const pick = async (snapshot: Allowance[], defaultRoute?: "venice") =>
			(await chooseRoute(input({ snapshot, defaultRoute }))).route;
		expect(await pick([venice, reading("claude", 4, 5)])).toBe("venice");
		expect(await pick([venice, reading("claude", 45, 68)])).toBe("claude");
		expect(await pick([venice, reading("claude", 45, 68)], "venice")).toBe("venice");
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
		expect(full.reason).toContain(
			`Venice worker limit reached (${VENICE_MAX_WORKERS}/${VENICE_MAX_WORKERS} running)`,
		);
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

	it("a named ChatGPT worker needs only the ordinary minimums, with nothing held back", async () => {
		const named = (five: number, week: number) =>
			chooseRoute(
				input({
					snapshot: [reading("gpt", five, week)],
					explicit: { route: "gpt", label: "openai/x" },
				}),
			);
		expect(await named(5, 2)).toMatchObject({ ok: true, route: "gpt", warnings: [] });
		expect((await named(4, 40)).ok).toBe(false);
		expect((await named(40, 1)).ok).toBe(false);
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

	it("is an ordinary choice, only when the model is already serving", async () => {
		const local = none("ready");
		const decision = await chooseRoute(
			input({ snapshot: exhausted, defaultRoute: undefined, local }),
		);
		expect(decision.route).toBe("local");
		expect(local).toHaveBeenCalledTimes(1);
	});

	it("is never started or woken: an off or stopped Server4 is simply not a candidate", async () => {
		for (const availability of ["unreachable", "stopped", "unavailable", "unknown"] as const) {
			const decision = await chooseRoute(
				input({
					snapshot: exhausted,
					defaultRoute: undefined,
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
				local: none("unreachable"),
			}),
		);
		expect(off.reason).toContain("never wakes it");
	});

	it("is picked over a part-used plan, but not over a healthy default", async () => {
		const local = none("ready");
		const snapshot = [reading("claude", 45, 68)];
		const pick = await chooseRoute(input({ snapshot, defaultRoute: undefined, local }));
		expect(pick.route).toBe("local");
		local.mockClear();
		expect((await chooseRoute(input({ snapshot, defaultRoute: "claude", local }))).route).toBe(
			"claude",
		);
		expect(local).not.toHaveBeenCalled();
	});

	it("takes one worker at a time", async () => {
		const decision = await chooseRoute(
			input({
				snapshot: exhausted,
				defaultRoute: undefined,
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
