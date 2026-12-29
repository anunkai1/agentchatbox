import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	isQuotaFailure,
	type RoutingDeps,
	retryQuotaFailure,
	startRoutedWorker,
	toolCallCount,
	usageReport,
} from "../extensions/delegate/dispatch.js";
import {
	buildBrief,
	type Delegation,
	listDelegations,
	type ModelChoice,
	readDelegation,
	writeDelegation,
} from "../extensions/delegate/lib.js";
import type { Allowance } from "../extensions/plan-usage/allowance.js";

const NOW = Date.now() / 1000;
const parent: ModelChoice = { provider: "openai", modelId: "gpt-6.3-astra", thinkingLevel: "high" };
const venice: ModelChoice = { provider: "venice", modelId: "gemini-4-neon", thinkingLevel: "high" };

function reading(provider: Allowance["provider"], five: number, weekly: number): Allowance {
	return {
		provider,
		status: "ok",
		windows: [
			{ name: "5h", leftPercent: five, resetsAt: NOW + 3600 },
			{ name: "weekly", leftPercent: weekly, resetsAt: NOW + 86400 },
		],
		fetchedAt: NOW,
	};
}

const OWNER_DAY = (): Allowance[] => [
	reading("gpt", 3, 35),
	reading("gemini", 65, 20),
	reading("claude", 45, 68),
	{ provider: "venice", status: "blocked", windows: [], fetchedAt: NOW },
];

let dir: string;
let sessions: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "acb-dispatch-"));
	sessions = join(dir, "sessions");
	vi.stubEnv("ACB_DELEGATIONS_DIR", join(dir, "records"));
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", sessions);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

function deps(snapshot: Allowance[] = OWNER_DAY()): RoutingDeps {
	return {
		snapshot: async () => snapshot,
		local: vi.fn(async () => ({ availability: "unreachable" as const })),
		records: () => listDelegations(Number.POSITIVE_INFINITY),
		now: () => NOW,
	};
}

function acbFake() {
	let n = 0;
	return {
		create: vi.fn(async () => `w-${++n}`),
		prompt: vi.fn(async () => {}),
	};
}

const request = (overrides = {}) => ({
	title: "Task",
	task: "Original brief with constraints.",
	cwd: tmpdir(),
	parentSessionId: "parent-1",
	parentModel: parent,
	defaultModel: venice,
	...overrides,
});

describe("quota-aware start", () => {
	it("moves a default off a blocked Venice onto Claude Code and says why", async () => {
		const acb = acbFake();
		const out = await startRoutedWorker(acb, deps(), request());
		expect(out.record).toMatchObject({
			claude: "sonnet",
			workerModel: parent,
			routing: { route: "claude" },
		});
		expect(out.text).toContain("Claude Code sonnet");
		expect(out.text).toContain("45% 5h / 68% weekly");
		expect(readDelegation("w-1")?.routing?.reason).toContain("45% 5h");
	});

	it("starts nothing when no model has enough allowance", async () => {
		const acb = acbFake();
		const snapshot = [reading("claude", 4, 8), reading("gemini", 9, 1), ...OWNER_DAY().slice(3)];
		const out = await startRoutedWorker(acb, deps(snapshot), request());
		expect(out.record).toBeUndefined();
		expect(out.text).toContain("Not started");
		expect(acb.create).not.toHaveBeenCalled();
		expect(listDelegations(10)).toHaveLength(0);
	});

	it("keeps the owner's default model, including its thinking level, while it is healthy", async () => {
		const acb = acbFake();
		const snapshot = [...OWNER_DAY().slice(0, 3), reading("venice", 100, 100)];
		snapshot[3] = { provider: "venice", status: "ok", windows: [], fetchedAt: NOW };
		const out = await startRoutedWorker(acb, deps(snapshot), request({ thinking: "low" }));
		expect(out.record?.workerModel).toEqual({ ...venice, thinkingLevel: "low" });
		expect(out.record?.claude).toBeUndefined();
	});

	it("starts DeepSeek when Venice is chosen automatically", async () => {
		const snapshot: Allowance[] = [
			{ provider: "venice", status: "ok", windows: [], fetchedAt: NOW },
		];
		const out = await startRoutedWorker(
			acbFake(),
			deps(snapshot),
			request({ defaultModel: parent }),
		);
		expect(out.record?.workerModel).toMatchObject({
			provider: "venice",
			modelId: "deepseek-v4-1-flash-1214",
		});
	});

	it("honours an explicit model or refuses, and never substitutes", async () => {
		const acb = acbFake();
		const gemini: ModelChoice = {
			provider: "antigravity-acp",
			modelId: "gemini-4-hydrogen",
			thinkingLevel: "high",
		};
		const refused = await startRoutedWorker(
			acb,
			deps([reading("gemini", 4, 75)]),
			request({ explicit: { model: gemini } }),
		);
		expect(refused.record).toBeUndefined();
		expect(refused.text).toContain("no other model was substituted");
		expect(acb.create).not.toHaveBeenCalled();
		const short = await startRoutedWorker(acb, deps(), request({ explicit: { model: gemini } }));
		expect(short.record?.workerModel).toEqual(gemini);
		expect(short.record?.claude).toBeUndefined();
		// A named model with no measured allowance goes through exactly as named.
		const other: ModelChoice = {
			provider: "anthropic",
			modelId: "claude-sonnet-5-5",
			thinkingLevel: "low",
		};
		const unmeasured = await startRoutedWorker(
			acb,
			deps(),
			request({ explicit: { model: other } }),
		);
		expect(unmeasured.record?.workerModel).toEqual(other);
	});

	it("never picks Fable on its own, and warns when it is asked for by name", async () => {
		const acb = acbFake();
		const auto = await startRoutedWorker(acb, deps(), request());
		expect(auto.record?.claude).toBe("sonnet");
		const named = await startRoutedWorker(acb, deps(), request({ explicit: { claude: "fable" } }));
		expect(named.decision.warnings.join()).toContain("paid credits");
	});

	it("serialises parallel dispatches, so they cannot exceed the Venice worker limit", async () => {
		const acb = acbFake();
		const routing = deps([{ provider: "venice", status: "ok", windows: [], fetchedAt: NOW }]);
		const outcomes = await Promise.all(
			Array.from({ length: 12 }, (_, n) =>
				startRoutedWorker(acb, routing, request({ title: `t${n}` })),
			),
		);
		expect(outcomes.filter((o) => o.record)).toHaveLength(10);
		expect(acb.create).toHaveBeenCalledTimes(10);
	});

	it("lets a Claude Code chat use any plan, and keeps its own Claude model for the Claude route", async () => {
		const chat = request({ defaultModel: undefined, chatClaude: "opus" });
		const gpt = await startRoutedWorker(
			acbFake(),
			deps([reading("claude", 45, 68), reading("gpt", 90, 90)]),
			chat,
		);
		expect(gpt.record?.claude).toBeUndefined();
		expect(gpt.record?.workerModel.provider).toBe("openai");
		const claude = await startRoutedWorker(acbFake(), deps(), chat);
		expect(claude.record?.claude).toBe("opus");
	});
});

describe("quota failures", () => {
	it("recognises refusals from the provider, not ordinary faults", () => {
		expect(isQuotaFailure('402 "Insufficient USD or Diem balance"')).toBe(true);
		expect(isQuotaFailure("429 rate limit exceeded")).toBe(true);
		expect(isQuotaFailure("Usage limit reached")).toBe(true);
		expect(isQuotaFailure("TypeError: undefined is not a function")).toBe(false);
		expect(isQuotaFailure(undefined)).toBe(false);
	});

	it("recognises Claude plan resets but not task deadlines or quoted failures", () => {
		const notice = "You've hit your 5-hour limit · resets 2pm (Australia/Brisbane)";
		expect(isQuotaFailure(notice)).toBe(true);
		expect(isQuotaFailure(`⚠ ${notice}\n\nQuota or balance refusal, not a task failure.`)).toBe(
			true,
		);
		expect(isQuotaFailure("You’ve hit your weekly limit · resets Monday")).toBe(true);
		expect(isQuotaFailure(`test failed: ${notice}`)).toBe(false);
		expect(isQuotaFailure("You've hit your 5-hour limit on this batch")).toBe(false);
	});

	function failed(id: string, overrides: Partial<Delegation> = {}): Delegation {
		const record: Delegation = {
			id,
			title: "PokerNet solver",
			task: "ORIGINAL BRIEF: continue train/teacher_check and keep V2 undisturbed.",
			cwd: tmpdir(),
			parentSessionId: "parent-1",
			parentModel: parent,
			workerModel: venice,
			status: "failed",
			summary: '402 "Insufficient USD or Diem balance to complete request."',
			createdAt: new Date((NOW - 600) * 1000).toISOString(),
			updatedAt: new Date((NOW - 500) * 1000).toISOString(),
			reportSeq: 1,
			...overrides,
		};
		writeDelegation(record);
		return record;
	}

	function transcript(cwd: string, id: string, toolCalls: number) {
		const folder = join(sessions, `--${cwd.slice(1).replace(/\//g, "-")}--`);
		mkdirSync(folder, { recursive: true });
		const lines = Array.from({ length: toolCalls }, () =>
			JSON.stringify({
				type: "message",
				message: { role: "assistant", content: [{ type: "toolCall" }] },
			}),
		);
		const file = join(folder, `2026-12-16T16-47-06-234Z_${id}.jsonl`);
		writeFileSync(file, `${lines.join("\n")}\n`);
		return file;
	}

	it("counts tool calls so a worker that did nothing is known to have changed nothing", () => {
		const file = transcript(tmpdir(), "w-x", 3);
		expect(toolCallCount(file)).toBe(3);
		expect(toolCallCount(undefined)).toBeUndefined();
		expect(toolCallCount(join(dir, "missing.jsonl"))).toBeUndefined();
	});

	it("re-runs once through routing, keeping the original brief and parent, and verifies state first", async () => {
		failed("old-1");
		const file = transcript(tmpdir(), "old-1", 6);
		const acb = acbFake();
		const out = await retryQuotaFailure(acb, deps(), "old-1", venice);
		const record = out.record as Delegation;
		expect(record).toMatchObject({
			title: "PokerNet solver — resumed",
			parentSessionId: "parent-1",
			parentModel: parent,
			claude: "sonnet",
			routing: { retryOf: "old-1" },
		});
		expect(record.task).toContain("ORIGINAL BRIEF: continue train/teacher_check");
		expect(record.task).toContain("made 6 tool call(s)");
		expect(record.task).toContain(file);
		expect(record.task).toContain("Verify before repeating anything");
		expect(buildBrief(record)).toContain("[main chat](/s/parent-1)");
		expect(readDelegation("old-1")?.retriedBy).toBe(record.id);
	});

	it("cannot chain retries, substitute a pinned model or return to the refusing provider", async () => {
		const acb = acbFake();
		failed("first");
		const cached = deps([...OWNER_DAY().slice(0, 3), reading("venice", 100, 100)]);
		const out = await retryQuotaFailure(acb, cached, "first", venice);
		expect(out.record?.claude).toBe("sonnet");
		failed("second", { routing: out.record!.routing });
		expect((await retryQuotaFailure(acb, cached, "second", venice)).refusal).toContain(
			"already a retry",
		);
		failed("named", {
			routing: { route: "venice", reason: "named", pinned: true },
		});
		expect((await retryQuotaFailure(acb, cached, "named", venice)).refusal).toContain(
			"named model",
		);
		expect(acb.create).toHaveBeenCalledTimes(1);
	});

	it("never re-runs the same worker twice, in sequence or concurrently", async () => {
		failed("old-2");
		const acb = acbFake();
		const results = await Promise.all([
			retryQuotaFailure(acb, deps(), "old-2", venice),
			retryQuotaFailure(acb, deps(), "old-2", venice),
		]);
		expect(results.filter((r) => r.record)).toHaveLength(1);
		expect(acb.create).toHaveBeenCalledTimes(1);
		const again = await retryQuotaFailure(acb, deps(), "old-2", venice);
		expect(again.refusal).toContain("already re-run once");
	});

	it("refuses other failures, other states and unknown workers", async () => {
		failed("bug", { summary: "TypeError: x is not a function" });
		failed("busy", { status: "working" });
		const acb = acbFake();
		expect((await retryQuotaFailure(acb, deps(), "bug", venice)).refusal).toContain("not a quota");
		expect((await retryQuotaFailure(acb, deps(), "busy", venice)).refusal).toContain("not failed");
		expect((await retryQuotaFailure(acb, deps(), "nope", venice)).refusal).toContain("no worker");
		expect(acb.create).not.toHaveBeenCalled();
	});

	it("leaves the retry available when no model has allowance yet", async () => {
		failed("later");
		const acb = acbFake();
		const none = [reading("claude", 4, 5), reading("gemini", 5, 1)];
		const out = await retryQuotaFailure(acb, deps(none), "later", venice);
		expect(out.record).toBeUndefined();
		expect(readDelegation("later")?.retriedBy).toBeUndefined();
		const ok = await retryQuotaFailure(acb, deps(), "later", venice);
		expect(ok.record).toBeDefined();
	});

	it("flags an uncertain start instead of repeating it", async () => {
		failed("flaky");
		const acb = acbFake();
		acb.prompt.mockRejectedValueOnce(new Error("socket closed"));
		await expect(retryQuotaFailure(acb, deps(), "flaky", venice)).rejects.toThrow(
			/inspect before retrying/,
		);
		expect(readDelegation("flaky")?.retriedBy).toBe("pending");
		expect((await retryQuotaFailure(acb, deps(), "flaky", venice)).refusal).toContain(
			"already re-run",
		);
	});
});

describe("usage report for the model", () => {
	it("is sanitised and carries each plan's allowance and reset", () => {
		const leaky: Allowance[] = [
			{
				...reading("claude", 45, 68),
				detail: `token sk-${"a".repeat(40)} leaked`,
			},
			...OWNER_DAY().filter((a) => a.provider !== "claude"),
		];
		const report = usageReport(leaky, NOW);
		expect(report.providers[0].windows[0].resets).toMatch(/AEST$/);
		expect(report.providers.map((p) => p.provider)).toEqual(["claude", "gpt", "gemini", "venice"]);
		const text = JSON.stringify(report);
		expect(text).toContain("5h");
		expect(text).not.toContain("aaaa");
		expect(report.policy).toContain(">=5% 5h and >=2% weekly");
		for (const word of ["Bearer", "access_token", "api_key"]) expect(text).not.toContain(word);
	});
});
