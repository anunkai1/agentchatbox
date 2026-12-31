import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutingDeps } from "../extensions/delegate/dispatch.js";
import registerDelegate from "../extensions/delegate/index.js";
import {
	BRIEF_GUIDANCE,
	buildBrief,
	type Delegation,
	DISPATCH_GUIDANCE,
	formatStatusList,
	listDelegations,
	parseDelegateArgs,
	parseStatusLine,
	REPORT_GUIDANCE,
	readDelegation,
	resolveModelToken,
	resolveOneLiner,
	STATUS_NOTE,
	telegramText,
	workerTelegramNote,
	writeDelegation,
} from "../extensions/delegate/lib.js";
import type { Allowance } from "../extensions/plan-usage/allowance.js";
import { recordTransportStop } from "../src/shared/transport-state.js";

type Handler = (...args: unknown[]) => Promise<unknown>;
type Tool = {
	name: string;
	exposure?: string;
	execute: Handler;
	description: string;
	promptGuidelines?: string[];
	parameters: { properties: Record<string, { description?: string }> };
	annotations?: { readOnlyHint?: boolean };
};

const MODELS = [
	{ provider: "anthropic", id: "claude-sonnet-5-5" },
	{ provider: "anthropic", id: "claude-opus-5-5" },
	{ provider: "openai", id: "gpt-6.1-sol" },
];

/** Every measured provider healthy, so routing keeps the model each test expects. */
function healthyRouting(): RoutingDeps {
	const now = Date.now() / 1000;
	const reading = (provider: Allowance["provider"]): Allowance => ({
		provider,
		status: "ok",
		windows: [
			{ name: "5h", leftPercent: 90 },
			{ name: "weekly", leftPercent: 90 },
		],
		fetchedAt: now,
	});
	return {
		snapshot: async () => (["gpt", "gemini", "claude", "venice"] as const).map(reading),
		local: async () => ({ availability: "unreachable" }),
		records: () => listDelegations(Number.POSITIVE_INFINITY),
		now: () => now,
	};
}

function harness(
	defaultModel?: { provider: string; modelId: string; thinkingLevel: string },
	routing: RoutingDeps = healthyRouting(),
) {
	const tools = new Map<string, Tool>();
	const events = new Map<string, Handler>();
	const commands = new Map<string, Handler>();
	let sessionName: string | undefined;
	// pi.events: the bus claude-delegate talks to this extension on.
	const bus = new EventEmitter();
	const pi = {
		events: {
			emit: (channel: string, data: unknown) => bus.emit(channel, data),
			on: (channel: string, handler: (data: unknown) => void) => {
				bus.on(channel, handler);
				return () => bus.off(channel, handler);
			},
		},
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: (name: string, options: { handler: Handler }) =>
			commands.set(name, options.handler),
		on: (event: string, handler: Handler) => events.set(event, handler),
		getThinkingLevel: () => "high",
		getActiveTools: () => ["read"],
		setActiveTools: vi.fn(),
		getSessionName: () => sessionName,
		setSessionName: (name: string) => {
			sessionName = name;
		},
		appendEntry: vi.fn(),
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
	};
	let nextId = 0;
	const acb = {
		create: vi.fn(async () => `worker-${++nextId}`),
		prompt: vi.fn(async () => {}),
		defaultModel: vi.fn(async () => defaultModel),
	};
	const telegram = vi.fn();
	registerDelegate(pi as never, acb as never, telegram, routing);
	const ctx = (sessionId: string, branch: unknown[] = []) => ({
		sessionManager: { getSessionId: () => sessionId, getBranch: () => branch },
		model: { provider: "openai", id: "gpt-6.1-sol" },
		modelRegistry: {
			find: (p: string, id: string) => MODELS.find((m) => m.provider === p && m.id === id),
			getAvailable: () => MODELS,
		},
		ui: { notify: vi.fn(), setStatus: vi.fn(), select: vi.fn() },
		isIdle: () => true,
	});
	return { pi, acb, telegram, tools, events, commands, ctx };
}

let recordsDir: string;
let settingsFile: string;
beforeEach(() => {
	recordsDir = mkdtempSync(join(tmpdir(), "acb-delegations-"));
	settingsFile = join(recordsDir, "pi-settings.json");
	vi.stubEnv("ACB_DELEGATIONS_DIR", recordsDir);
	vi.stubEnv("AGENTCHATBOX_PI_SETTINGS_FILE", settingsFile);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(recordsDir, { recursive: true, force: true });
});

function saveWorker(id: string, overrides: Partial<Delegation> = {}): Delegation {
	const model = { provider: "openai", modelId: "gpt-6.1-sol", thinkingLevel: "high" };
	const record: Delegation = {
		id,
		title: "Fix journal",
		task: "Restore the journal page; verify with the journal tests.",
		cwd: tmpdir(),
		parentSessionId: "parent-1",
		parentModel: model,
		workerModel: model,
		status: "working",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T01:00:00.000Z",
		reportSeq: 0,
		...overrides,
	};
	writeDelegation(record);
	return record;
}

async function workerStatus(h: ReturnType<typeof harness>, params = {}) {
	const result = (await h.tools.get("delegate_status")!.execute("call", params)) as {
		content: Array<{ text: string }>;
		structuredContent: {
			note: string;
			total: number;
			offset: number;
			nextOffset: number | null;
			workers: Array<
				Pick<
					Delegation,
					"id" | "title" | "task" | "cwd" | "parentSessionId" | "status" | "updatedAt"
				> & {
					recordPath: string;
					url: string;
					parentUrl: string;
					summary: string | null;
				}
			>;
		};
	};
	expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
	return result.structuredContent;
}

describe("delegate extension", () => {
	it("starts a worker chat in the given folder with the parent's model", async () => {
		const h = harness();
		const result = (await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Fix page", task: "Fix the journal page", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			)) as { content: Array<{ text: string }> };
		const model = { provider: "openai", modelId: "gpt-6.1-sol", thinkingLevel: "high" };
		expect(h.acb.create).toHaveBeenCalledWith(tmpdir(), model);
		expect(h.acb.prompt).toHaveBeenCalledWith("worker-1", "/delegate start worker-1", model);
		// The worker's own copy of the extension then sends the brief.
		await h.commands.get("delegate")!("start worker-1", h.ctx("worker-1"));
		const brief = h.pi.sendUserMessage.mock.calls[0][0];
		expect(brief).toContain("Fix the journal page");
		expect(brief).toContain("[main chat](/s/parent-1)");
		expect(brief).toContain("delegation_report");
		expect(result.content[0].text).toContain("[Fix page](/s/worker-1)");
		expect(readDelegation("worker-1")).toMatchObject({
			parentSessionId: "parent-1",
			status: "working",
		});
	});

	it("uses a named model only when asked", async () => {
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "T", task: "t", cwd: tmpdir(), model: "sonnet" },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		expect(h.acb.create.mock.calls[0][1]).toEqual({
			provider: "anthropic",
			modelId: "claude-sonnet-5-5",
			thinkingLevel: "high",
		});
	});

	it("uses ACB's default model for workers while keeping parentModel for reporting", async () => {
		const acbDefault = {
			provider: "antigravity-acp",
			modelId: "gemini-4-hydrogen",
			thinkingLevel: "high",
		};
		const h = harness(acbDefault);
		h.pi.getThinkingLevel = () => "off";
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Fix seed", task: "Fix it", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		expect(h.acb.create).toHaveBeenCalledWith(tmpdir(), acbDefault);
		expect(readDelegation("worker-1")).toMatchObject({
			parentModel: { provider: "openai", modelId: "gpt-6.1-sol", thinkingLevel: "off" },
			workerModel: acbDefault,
		});
	});

	it("uses the target model's saved thinking level and allows explicit thinkingLevel override", async () => {
		writeFileSync(
			settingsFile,
			JSON.stringify({ modelThinkingLevels: { "anthropic/claude-sonnet-5-5": "low" } }),
		);
		const h = harness({
			provider: "antigravity-acp",
			modelId: "gemini-4-hydrogen",
			thinkingLevel: "high",
		});
		h.pi.getThinkingLevel = () => "off";
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "T1", task: "t", cwd: tmpdir(), model: "sonnet" },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		expect(h.acb.create.mock.calls[0][1]).toEqual({
			provider: "anthropic",
			modelId: "claude-sonnet-5-5",
			thinkingLevel: "low",
		});

		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "T2", task: "t", cwd: tmpdir(), thinkingLevel: "xhigh" },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		expect(h.acb.create.mock.calls[1][1]).toEqual({
			provider: "antigravity-acp",
			modelId: "gemini-4-hydrogen",
			thinkingLevel: "xhigh",
		});
	});

	it("rejects a folder that does not exist", async () => {
		const h = harness();
		await expect(
			h.tools
				.get("delegate")!
				.execute(
					"call",
					{ title: "T", task: "t", cwd: "/no/such/folder" },
					undefined,
					undefined,
					h.ctx("parent-1"),
				),
		).rejects.toThrow("not an existing folder");
		expect(h.acb.create).not.toHaveBeenCalled();
	});

	it("reports a finished worker to its parent and the owner, once", async () => {
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Fix page", task: "t", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		const ctx = h.ctx("worker-1");
		const worker = {
			...ctx,
			mode: "rpc",
			sessionManager: {
				...ctx.sessionManager,
				getLeafEntry: () => ({
					type: "custom_message",
					id: "report-entry",
					details: h.pi.sendMessage.mock.lastCall?.[0]?.details,
				}),
			},
		};
		await h.events.get("before_agent_start")!({}, worker);
		expect(h.pi.setActiveTools).toHaveBeenCalledWith(["read", "delegation_report"]);

		await h.events.get("message_end")!({ message: { role: "user" } }, worker);
		expect(h.pi.getSessionName()).toBe("Fix page");
		expect(h.pi.appendEntry).toHaveBeenLastCalledWith("delegation", { status: "working" });
		expect(worker.ui.setStatus).toHaveBeenLastCalledWith("delegation", "working");

		await h.tools.get("delegation_report")!.execute(
			"call",
			{
				status: "done",
				oneLiner: "Done; 0 critical, 0 medium, 1 low issue",
				summary: "Fixed; 12 tests pass.\nLow: minor lint note.",
			},
			undefined,
			undefined,
			worker,
		);
		h.acb.prompt.mockClear();
		await h.events.get("agent_settled")!({ aborted: false }, worker);
		expect(readDelegation("worker-1")).toMatchObject({
			status: "done",
			oneLiner: "Done; 0 critical, 0 medium, 1 low issue",
			reportSeq: 1,
		});
		expect(h.telegram).toHaveBeenCalledWith(expect.stringContaining("Fixed; 12 tests pass."));
		expect(worker.ui.setStatus).toHaveBeenCalledWith("worker-report-entry", "report-entry");
		expect(h.acb.prompt).toHaveBeenCalledWith("parent-1", "/delegate report worker-1", {
			provider: "openai",
			modelId: "gpt-6.1-sol",
			thinkingLevel: "high",
		});
		expect(h.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "note",
				content: "✅ Worker done: Fix page\n\nFixed; 12 tests pass.\nLow: minor lint note.",
				display: true,
				details: { source: "delegate-telegram", worker: "worker-1", seq: 1 },
			}),
			{ triggerTurn: false },
		);
		h.pi.sendMessage.mockClear();

		const report = h.commands.get("delegate")!;
		await report("report worker-1", h.ctx("someone-else"));
		expect(h.pi.sendMessage).not.toHaveBeenCalled();
		await report("report worker-1", h.ctx("parent-1"));
		await report("report worker-1", h.ctx("parent-1"));
		expect(h.pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(h.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "note",
				content:
					"✅ **Worker completed** · [Fix page](/s/worker-1) — Done; 0 critical, 0 medium, 1 low issue · [Read report](/s/worker-1)",
				details: { source: "delegate", worker: "worker-1" },
			}),
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	});

	it("reminds resumed Pi workers to report even when they started in Claude Code", async () => {
		const h = harness();
		saveWorker("worker-1", { claude: "opus", status: "needs_input" });
		const reminder = await h.events.get("before_agent_start")!({}, h.ctx("worker-1"));
		expect(h.pi.setActiveTools).toHaveBeenCalledWith(["read", "delegation_report"]);
		expect(reminder).toMatchObject({
			message: {
				customType: "delegation-report-reminder",
				content: expect.stringContaining("call delegation_report"),
				display: false,
			},
		});
		expect(await h.events.get("before_agent_start")!({}, h.ctx("ordinary-chat"))).toBeUndefined();
	});

	it.each([
		[undefined, "done"],
		["opus", "done"],
		["opus", "needs_input"],
		["opus", "failed"],
	] as const)("accepts an explicit status in Pi after starting with %s (%s)", async (claude, status) => {
		const h = harness();
		saveWorker("worker-1", { claude });
		const worker = h.ctx("worker-1", [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: `Result and evidence.\n\nStatus: ${status}` }],
				},
			},
		]);
		await h.events.get("message_end")!({ message: { role: "user" } }, worker);
		await h.events.get("agent_settled")!({}, worker);
		expect(readDelegation("worker-1")).toMatchObject({
			status,
			summary: "Result and evidence.",
			reportSeq: 1,
		});
		expect(h.telegram).toHaveBeenCalledTimes(1);
		expect(h.acb.prompt).toHaveBeenCalledTimes(1);
	});

	it.each([
		["error", {}, "failed"],
		["aborted", {}, "stopped"],
		["stop", { aborted: true }, "stopped"],
	])("does not let a done status override %s / %j", async (stopReason, event, status) => {
		const h = harness();
		saveWorker("worker-1");
		await h.events.get("agent_settled")!(
			event,
			h.ctx("worker-1", [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Status: done" }],
						stopReason,
						errorMessage: "Request failed",
					},
				},
			]),
		);
		expect(readDelegation("worker-1")?.status).toBe(status);
	});

	it("prefers the structured report over a conflicting status line", async () => {
		const h = harness();
		saveWorker("worker-1");
		const worker = h.ctx("worker-1", [
			{
				type: "message",
				message: { role: "assistant", content: "Old text.\nStatus: needs_input" },
			},
		]);
		await h.tools
			.get("delegation_report")!
			.execute(
				"call",
				{ status: "done", summary: "Verified completion." },
				undefined,
				undefined,
				worker,
			);
		await h.events.get("agent_settled")!({}, worker);
		expect(readDelegation("worker-1")).toMatchObject({
			status: "done",
			summary: "Verified completion.",
		});
	});

	it("treats stopping without a report as needing the owner", async () => {
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Q", task: "t", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		const branch = [
			{
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: "Which DB?" }] },
			},
		];
		await h.events.get("agent_settled")!({}, h.ctx("worker-1", branch));
		expect(readDelegation("worker-1")).toMatchObject({
			status: "needs_input",
			summary: "Which DB?",
		});
	});

	it("waits for auto-continue to resume a reply cut off at the output limit", async () => {
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Q", task: "t", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		const cutOff = [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Half of the answ" }],
					stopReason: "length",
				},
			},
		];
		const settled = () => new Promise((resolve) => setImmediate(resolve));
		const worker = h.ctx("worker-1", cutOff);
		h.acb.prompt.mockClear();

		// auto-continue's handler may run after this extension's.
		await h.events.get("agent_settled")!({}, worker);
		h.pi.events.emit("auto-continue:resume", {});
		await settled();
		expect(h.telegram).not.toHaveBeenCalled();
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(readDelegation("worker-1")).toMatchObject({ status: "working", reportSeq: 0 });

		// Past auto-continue's budget nothing resumes it, so the cut-off reply is the report.
		await h.events.get("message_end")!({ message: { role: "user" } }, worker);
		await h.events.get("agent_settled")!({}, worker);
		await settled();
		expect(readDelegation("worker-1")).toMatchObject({
			status: "needs_input",
			summary: "Half of the answ",
			reportSeq: 1,
		});
		expect(h.acb.prompt).toHaveBeenCalledWith(
			"parent-1",
			"/delegate report worker-1",
			expect.anything(),
		);
	});

	it("does not wake anyone when the owner stops a worker", async () => {
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Q", task: "t", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		h.acb.prompt.mockClear();
		await h.events.get("agent_settled")!({ aborted: true }, h.ctx("worker-1"));
		expect(readDelegation("worker-1")?.status).toBe("stopped");
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(h.telegram).not.toHaveBeenCalled();
		expect(h.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("ignores ordinary chats", async () => {
		const h = harness();
		await h.events.get("message_end")!({ message: { role: "user" } }, h.ctx("plain"));
		await h.events.get("agent_settled")!({}, h.ctx("plain"));
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		expect(h.acb.prompt).not.toHaveBeenCalled();
	});

	it("turns /delegate [model] <task> into a delegate request", async () => {
		const h = harness();
		const command = h.commands.get("delegate")!;
		await command("opus fix uploads", h.ctx("parent-1"));
		expect(h.pi.sendUserMessage).toHaveBeenLastCalledWith(
			expect.stringMatching(/model anthropic\/claude-opus-5-5[\s\S]*Task: fix uploads$/),
		);
		await command("fix uploads", h.ctx("parent-1"));
		expect(h.pi.sendUserMessage).toHaveBeenLastCalledWith(
			expect.stringMatching(/delegate tool or delegate_message[\s\S]*Task: fix uploads$/),
		);
	});

	it("lists the last delegations with links", async () => {
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Fix page", task: "t", cwd: "/tmp" },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		await h.commands.get("delegate")!("status", h.ctx("parent-1"));
		expect(h.pi.sendMessage.mock.calls[0][0].content).toContain(
			"🟢 [Fix page](/s/worker-1) · working (recorded) · /tmp",
		);
		expect(h.pi.sendMessage.mock.calls[0][0].content).toContain(STATUS_NOTE);
	});
});

describe("quota-aware delegation in the extension", () => {
	const startArgs = (extra = {}) => ({ title: "T", task: "t", cwd: tmpdir(), ...extra });
	const run = (h: ReturnType<typeof harness>, name: string, params: object) =>
		h.tools.get(name)!.execute("call", params, undefined, undefined, h.ctx("parent-1"));

	it("tells the model which worker model was chosen and why", async () => {
		const h = harness();
		const result = (await run(h, "delegate", startArgs())) as { content: Array<{ text: string }> };
		expect(result.content[0].text).toContain("Routing: ");
		expect(readDelegation("worker-1")?.routing).toBeDefined();
	});

	it("starts nothing and says why when no model has enough allowance", async () => {
		const h = harness(undefined, { ...healthyRouting(), snapshot: async () => [] });
		const create = h.acb.create;
		await expect(run(h, "delegate", startArgs())).rejects.toThrow(
			/Not started.*Nothing was started/s,
		);
		expect(create).not.toHaveBeenCalled();
		expect(listDelegations(10)).toHaveLength(0);
	});

	it("marks a provider quota refusal as such and points at the single safe re-run", async () => {
		const h = harness();
		await run(h, "delegate", startArgs());
		const branch = [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: '402 "Insufficient USD or Diem balance"',
				},
			},
		];
		await h.events.get("agent_settled")!({}, h.ctx("worker-1", branch));
		const record = readDelegation("worker-1");
		expect(record).toMatchObject({ status: "failed", quotaFailure: true });
		expect(record?.summary).toContain("delegate_retry worker-1");
		expect(record?.oneLiner).toContain("402");
	});

	it("does not label ordinary failures as quota refusals", async () => {
		const h = harness();
		await run(h, "delegate", startArgs());
		const branch = [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "tool crashed",
				},
			},
		];
		await h.events.get("agent_settled")!({}, h.ctx("worker-1", branch));
		expect(readDelegation("worker-1")?.quotaFailure).toBeUndefined();
	});

	it("re-runs a quota failure once through the retry tool", async () => {
		const h = harness();
		saveWorker("old", { status: "failed", summary: "402 Insufficient balance" });
		const result = (await run(h, "delegate_retry", { worker: "old" })) as {
			content: Array<{ text: string }>;
		};
		expect(result.content[0].text).toContain("Re-run started");
		await expect(run(h, "delegate_retry", { worker: "old" })).rejects.toThrow(/already re-run/);
	});

	it("sends significant decisions to the delegating chat, without reserving them for one model", () => {
		const brief = buildBrief({
			title: "T",
			task: "t",
			cwd: "/x",
			parentSessionId: "p",
			claude: undefined,
		});
		expect(brief).not.toMatch(/astra/i);
		expect(brief).toContain("never approve your own work");
		expect(brief).toContain("Surface significant decisions");
	});
});

describe("delegation guidance and context reuse", () => {
	it("keeps full reporting instructions in the Pi tool or Claude brief, not both", () => {
		const h = harness();
		const task = [
			"Goal and why: Restore the journal so the owner can read it.",
			"Known facts: src/page.ts fails with 'missing journal'; owner said 'fix this'.",
			"Done when: Journal tests pass; return the changed paths and test output.",
		].join("\n");
		const brief = buildBrief(saveWorker("worker-1", { task }));
		expect(brief).toContain(task);
		expect(brief).toContain("You are not alone. Other workers may be editing this repository");
		expect(brief).toContain("preserve their changes and do not undo them");
		expect(brief).toContain("rather than inventing facts or asking the owner unnecessarily");
		expect(brief).not.toContain(REPORT_GUIDANCE);
		expect(buildBrief(saveWorker("worker-2", { task, claude: "opus" }))).toContain(REPORT_GUIDANCE);
		expect(h.tools.get("delegation_report")!.description).not.toContain(REPORT_GUIDANCE);
		expect(h.tools.get("delegate")!.parameters.properties.task.description).toBe(BRIEF_GUIDANCE);
		expect(h.tools.get("delegation_report")!.parameters.properties.summary.description).toBe(
			REPORT_GUIDANCE,
		);
	});

	it("guides independent dispatches, topic reuse and no speculative progress", async () => {
		const h = harness();
		const tool = h.tools.get("delegate")!;
		expect(tool.exposure).toBe("deferred");
		expect(h.tools.get("delegate_status")!.exposure).toBe("deferred");
		expect(h.tools.get("delegate_message")!.exposure).toBe("deferred");
		expect(tool.promptGuidelines).toEqual([...DISPATCH_GUIDANCE, BRIEF_GUIDANCE]);
		expect(tool.description).not.toContain("ordinary requests are not approval");
		for (const rule of [...DISPATCH_GUIDANCE, BRIEF_GUIDANCE])
			expect(tool.description).not.toContain(rule);
		expect(h.tools.get("delegate_message")!.description).toContain("retains context");
		expect(h.tools.get("delegate_status")!.promptGuidelines?.join(" ")).toContain(
			"never guess results or progress",
		);
		await h.commands.get("d")!("fix uploads and investigate the printer", h.ctx("parent-1"));
		const prompt = h.pi.sendUserMessage.mock.calls[0][0];
		for (const guidance of [...DISPATCH_GUIDANCE, BRIEF_GUIDANCE])
			expect(prompt).toContain(guidance);
		expect(prompt).toContain("Task: fix uploads and investigate the printer");
	});

	it("allows independent workers to be dispatched concurrently in the same repository", async () => {
		const h = harness();
		const results = await Promise.all(
			["Fix uploads", "Fix journal"].map((title) =>
				h.tools
					.get("delegate")!
					.execute(
						"call",
						{ title, task: title, cwd: tmpdir() },
						undefined,
						undefined,
						h.ctx("parent-1"),
					),
			),
		);
		expect(h.acb.create).toHaveBeenCalledTimes(2);
		expect(results).toHaveLength(2);
		expect(readDelegation("worker-1")?.title).toBe("Fix uploads");
		expect(readDelegation("worker-2")?.title).toBe("Fix journal");
	});

	it("finds and resumes the same-topic worker without a new chat or model/parent change", async () => {
		const h = harness();
		const record = saveWorker("journal-worker", {
			status: "done",
			workerModel: { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "low" },
		});
		const data = await workerStatus(h, { query: "journal restore", parentSessionId: "parent-1" });
		expect(data.workers.map((r) => r.id)).toEqual([record.id]);
		await h.tools.get("delegate_message")!.execute("call", {
			worker: data.workers[0].id,
			message: "Also cover the missing-journal regression.",
		});
		expect(h.acb.create).not.toHaveBeenCalled();
		expect(h.acb.prompt).toHaveBeenCalledWith(
			record.id,
			"Also cover the missing-journal regression.",
			record.workerModel,
		);
		await h.events.get("message_end")!({ message: { role: "user" } }, h.ctx(record.id));
		expect(readDelegation(record.id)).toMatchObject({
			parentSessionId: "parent-1",
			workerModel: record.workerModel,
			status: "working",
		});
	});

	it.each([
		"needs_input",
		"failed",
	] as const)("keeps full %s report in worker and Telegram while posting a one-liner in parent", async (status) => {
		const h = harness();
		saveWorker("worker-1");
		const summary =
			status === "needs_input"
				? "Result: Need a database choice.\nEvidence: Found SQLite and Postgres configs.\nOpen questions: Use SQLite? Recommended for this local task."
				: "Result: Blocked by missing fixtures.\nEvidence: Test runner reports ENOENT; no files changed.\nOpen questions: Restore fixtures, then rerun journal tests.";
		await h.tools
			.get("delegation_report")!
			.execute("call", { status, summary }, undefined, undefined, h.ctx("worker-1"));
		await h.events.get("agent_settled")!({}, h.ctx("worker-1"));
		expect(readDelegation("worker-1")).toMatchObject({ status, summary, reportSeq: 1 });
		expect(h.telegram).toHaveBeenCalledWith(expect.stringContaining(summary));
		expect(h.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "note",
				content: expect.stringContaining(summary),
				details: { source: "delegate-telegram", worker: "worker-1", seq: 1 },
			}),
			{ triggerTurn: false },
		);
		h.pi.sendMessage.mockClear();
		await h.commands.get("d")!("report worker-1", { ...h.ctx("parent-1"), isIdle: () => false });
		const parentMsg = h.pi.sendMessage.mock.calls[0][0].content as string;
		expect(parentMsg).toContain("[Fix journal](/s/worker-1)");
		expect(parentMsg).toContain("[Read report](/s/worker-1)");
		expect(parentMsg).not.toContain("Evidence:");
		expect(parentMsg).not.toContain("Open questions:");
		expect(h.pi.sendMessage.mock.calls[0][1]).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	});
});

describe("record-backed delegate_status", () => {
	it("returns factual task/status/repo/parent metadata without observing or mutating workers", async () => {
		const h = harness();
		const record = saveWorker("old-worker", { summary: "Previous report only." });
		const file = join(recordsDir, `${record.id}.json`);
		const before = readFileSync(file, "utf8");
		const data = await workerStatus(h, { worker: record.id });
		expect(data).toMatchObject({ total: 1, offset: 0, nextOffset: null, note: STATUS_NOTE });
		expect(data.workers[0]).toEqual({
			id: record.id,
			title: record.title,
			task: record.task,
			recordPath: file,
			cwd: record.cwd,
			parentSessionId: record.parentSessionId,
			status: "working",
			createdAt: record.createdAt,
			updatedAt: record.updatedAt,
			summary: "Previous report only.",
			url: "/s/old-worker",
			parentUrl: "/s/parent-1",
		});
		expect(data.note).toContain("not proof that it is still running");
		expect(data.note).toContain("may predate the current turn");
		expect(h.tools.get("delegate_status")!.annotations?.readOnlyHint).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(h.acb.create).not.toHaveBeenCalled();
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(h.telegram).not.toHaveBeenCalled();
	});

	it("pages the last ten and searches older task/title records before limiting", async () => {
		const h = harness();
		saveWorker("older-journal");
		for (let day = 2; day <= 13; day++) {
			saveWorker(`uploads-${day}`, {
				title: "Uploads",
				task: "Fix uploads",
				createdAt: `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`,
			});
		}
		const first = await workerStatus(h);
		expect(first).toMatchObject({ total: 13, offset: 0, nextOffset: 10 });
		expect(first.workers).toHaveLength(10);
		expect(first.workers[0].id).toBe("uploads-13");
		const next = await workerStatus(h, { offset: first.nextOffset });
		expect(next).toMatchObject({ total: 13, offset: 10, nextOffset: null });
		expect(next.workers.map((r) => r.id)).toEqual(["uploads-3", "uploads-2", "older-journal"]);
		const topic = await workerStatus(h, { query: "RESTORE journal", cwd: tmpdir(), limit: 1 });
		expect(topic.workers.map((r) => r.id)).toEqual(["older-journal"]);
		expect(topic.total).toBe(1);
		await h.commands.get("d")!("status", h.ctx("parent-1"));
		expect(h.pi.sendMessage.mock.calls[0][0].content).toContain("Last 10 delegations");
		expect(h.pi.sendMessage.mock.calls[0][0].content).not.toContain("older-journal");
	});

	it("bounds long task/report excerpts but searches and links to the complete saved context", async () => {
		const h = harness();
		const record = saveWorker("long-brief", {
			task: `${"Known facts. ".repeat(500)} Searchable ending.`,
			summary: "Evidence. ".repeat(500),
		});
		const data = await workerStatus(h, { query: "searchable ending" });
		expect(data.total).toBe(1);
		const result = data.workers[0];
		expect(result.task.length).toBeLessThan(1_100);
		expect(result.summary!.length).toBeLessThan(1_100);
		expect(result.task).toContain("[truncated; read recordPath for full text]");
		expect(JSON.parse(readFileSync(result.recordPath, "utf8"))).toMatchObject({
			task: record.task,
			summary: record.summary,
		});
	});

	it("filters exact worker, parent and cwd, and tolerates absent/corrupt records", async () => {
		const h = harness();
		expect(await workerStatus(h)).toMatchObject({ total: 0, workers: [], nextOffset: null });
		saveWorker("worker-1", { status: "needs_input" });
		saveWorker("worker-2", { status: "failed", parentSessionId: "parent-2" });
		writeFileSync(join(recordsDir, "broken.json"), "{");
		expect((await workerStatus(h, { parentSessionId: "parent-2" })).workers[0].status).toBe(
			"failed",
		);
		expect((await workerStatus(h, { worker: "worker-1" })).workers[0].status).toBe("needs_input");
		for (const params of [
			{ worker: "unknown" },
			{ cwd: "/another/repo" },
			{ query: "unrelated" },
		]) {
			expect(await workerStatus(h, params)).toMatchObject({ total: 0, workers: [] });
		}
	});
});

describe("delegate helpers", () => {
	it("parses /delegate arguments", () => {
		expect(parseDelegateArgs("")).toEqual({ kind: "usage" });
		expect(parseDelegateArgs(" status ")).toEqual({ kind: "status" });
		expect(parseDelegateArgs("report abc")).toEqual({ kind: "report", id: "abc" });
		expect(parseDelegateArgs("sonnet do it")).toEqual({
			kind: "task",
			task: "sonnet do it",
			first: "sonnet",
			rest: "do it",
		});
	});

	it("matches model words exactly or uniquely", () => {
		expect(resolveModelToken("openai/gpt-6.1-sol", MODELS)?.id).toBe("gpt-6.1-sol");
		expect(resolveModelToken("opus", MODELS)?.id).toBe("claude-opus-5-5");
		expect(resolveModelToken("claude", MODELS)).toBeUndefined();
		expect(resolveModelToken("fix", MODELS)).toBeUndefined();
	});

	it("says when there is nothing to list", () => {
		expect(formatStatusList([])).toBe("No delegations yet.");
	});

	it("keeps full summary without self-URL in workerTelegramNote", () => {
		const longSummary = "A".repeat(750);
		const record = saveWorker("worker-1", { status: "done", summary: longSummary });
		const note = workerTelegramNote(record);
		const tg = telegramText(record, "https://acb.example");
		expect(note).toBe(`✅ Worker done: Fix journal\n\n${longSummary}`);
		expect(note).not.toContain("/s/worker-1");
		expect(tg).toContain("…");
		expect(tg).toContain("https://acb.example/s/worker-1");
	});
});

describe("delegate when the chat limit is reached", () => {
	it("tells the owner when a worker cannot wake its main chat", async () => {
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Fix page", task: "t", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		h.acb.prompt.mockRejectedValueOnce(new Error("ACB: Chat limit reached"));
		await h.events.get("agent_settled")!({}, h.ctx("worker-1"));
		expect(h.telegram).toHaveBeenLastCalledWith(
			expect.stringContaining(
				'Worker "Fix page" could not report to the main chat: ACB: Chat limit reached',
			),
		);
	});
});

describe("/d shortcut", () => {
	it("is the same command as /delegate", async () => {
		const h = harness();
		expect(h.commands.get("d")).toBe(h.commands.get("delegate"));
		await h.commands.get("d")!("status", h.ctx("parent-1"));
		expect(h.pi.sendMessage.mock.calls[0][0].content).toBe("No delegations yet.");
	});
});

describe("Claude Code workers", () => {
	function claudeChat(h: ReturnType<typeof harness>, mode = "opus") {
		const starts: Array<{ mode: string; task: string }> = [];
		h.pi.events.on("claude-delegate:query", (data) =>
			(data as { reply(mode?: string): void }).reply(mode),
		);
		h.pi.events.on("claude-delegate:start", (data) => {
			const start = data as { mode: string; task: string; accept(): void };
			start.accept();
			starts.push({ mode: start.mode, task: start.task });
		});
		return starts;
	}

	async function delegate(h: ReturnType<typeof harness>, model?: string) {
		return (await h.tools.get("delegate")!.execute(
			"call",
			{
				title: "Fix page",
				task: "Fix the journal page",
				cwd: tmpdir(),
				...(model ? { model } : {}),
			},
			undefined,
			undefined,
			h.ctx("parent-1"),
		)) as { content: Array<{ text: string }> };
	}

	it("follow the main chat's Claude Code mode and report with a status line", async () => {
		const h = harness();
		const starts = claudeChat(h);
		const result = await delegate(h);
		expect(readDelegation("worker-1")?.claude).toBe("opus");
		expect(result.content[0].text).toContain("(Claude Code opus)");
		await h.commands.get("delegate")!("start worker-1", h.ctx("worker-1"));
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(starts).toHaveLength(1);
		expect(starts[0].mode).toBe("opus");
		expect(starts[0].task).toContain("Status: done");
		expect(starts[0].task).not.toContain("call delegation_report");
		expect(starts[0].task).toContain(`work in ${tmpdir()}, and first read the AGENTS.md there`);
	});

	it("use a named Claude Code model", async () => {
		const h = harness();
		claudeChat(h);
		await delegate(h, "sonnet");
		expect(readDelegation("worker-1")?.claude).toBe("sonnet");
	});

	it("report through the same path as pi workers when a run ends", async () => {
		const h = harness();
		claudeChat(h);
		await delegate(h);
		const worker = h.ctx("worker-1");
		h.pi.events.emit("claude-delegate:run-start", { ctx: worker });
		expect(readDelegation("worker-1")?.status).toBe("working");
		expect(worker.ui.setStatus).toHaveBeenLastCalledWith("delegation", "working");
		h.acb.prompt.mockClear();
		h.pi.events.emit("claude-delegate:run-end", {
			ctx: worker,
			text: "Fixed the page; 12 tests pass.\n\nStatus: done",
		});
		await vi.waitFor(() => expect(h.acb.prompt).toHaveBeenCalled());
		expect(readDelegation("worker-1")).toMatchObject({
			status: "done",
			summary: "Fixed the page; 12 tests pass.",
			reportSeq: 1,
		});
		expect(h.acb.prompt).toHaveBeenCalledWith(
			"parent-1",
			"/delegate report worker-1",
			expect.anything(),
		);
		expect(h.telegram).toHaveBeenCalledWith(expect.stringContaining("✅ Worker done"));
		expect(h.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "note",
				content: "✅ Worker done: Fix page\n\nFixed the page; 12 tests pass.",
				display: true,
				details: { source: "delegate-telegram", worker: "worker-1", seq: 1 },
			}),
			{ triggerTurn: false },
		);
	});

	it("treat a missing status line as needing the owner, and a stop as stopped", async () => {
		const h = harness();
		claudeChat(h);
		await delegate(h);
		const worker = h.ctx("worker-1");
		h.pi.events.emit("claude-delegate:run-end", { ctx: worker, text: "Which DB?" });
		await vi.waitFor(() => expect(readDelegation("worker-1")?.status).toBe("needs_input"));
		h.acb.prompt.mockClear();
		h.telegram.mockClear();
		h.pi.sendMessage.mockClear();
		h.pi.events.emit("claude-delegate:run-end", { ctx: worker, cancelled: true });
		await vi.waitFor(() => expect(readDelegation("worker-1")?.status).toBe("stopped"));
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(h.telegram).not.toHaveBeenCalled();
		expect(h.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("ignore a pi run that is not the worker's own", async () => {
		const h = harness();
		claudeChat(h);
		await delegate(h);
		h.acb.prompt.mockClear();
		await h.events.get("agent_settled")!({}, h.ctx("worker-1"));
		expect(readDelegation("worker-1")?.status).toBe("working");
		expect(h.acb.prompt).not.toHaveBeenCalled();
	});

	it("stops instead of spending the parent plan when Claude Code is unavailable", async () => {
		const h = harness();
		h.pi.events.on("claude-delegate:query", (data) =>
			(data as { reply(mode?: string): void }).reply("opus"),
		);
		await delegate(h);
		await h.commands.get("delegate")!("start worker-1", h.ctx("worker-1"));
		expect(readDelegation("worker-1")).toMatchObject({ claude: "opus", status: "needs_input" });
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("read the closing status and optional one-liner lines", () => {
		expect(parseStatusLine("All good.\nStatus: done")).toEqual({
			status: "done",
			summary: "All good.",
		});
		expect(
			parseStatusLine(
				"Full report.\n\nOne-liner: Audited auth; 1 critical, 0 medium, 2 low issues.\nStatus: done",
			),
		).toEqual({
			status: "done",
			oneLiner: "Audited auth; 1 critical, 0 medium, 2 low issues.",
			summary: "Full report.",
		});
		expect(parseStatusLine("Q?\n**Status:** needs input")).toEqual({
			status: "needs_input",
			summary: "Q?",
		});
		expect(parseStatusLine("Status: failed — no access")).toEqual({
			status: "failed",
			summary: "",
		});
		expect(parseStatusLine("Cancelled by owner.\nStatus: stopped")).toEqual({
			status: "stopped",
			summary: "Cancelled by owner.",
		});
		expect(parseStatusLine("No status here")).toEqual({ summary: "No status here" });
	});

	it("derives clean one-liners from explicit text or multi-line summaries", () => {
		expect(resolveOneLiner("Done; 0 critical, 1 medium\nissues", "Long body")).toBe(
			"Done; 0 critical, 1 medium issues",
		);
		expect(
			resolveOneLiner(undefined, "### Result\n- Fixed login bug.\n\n### Evidence\nTests pass"),
		).toBe("Fixed login bug.");
		expect(resolveOneLiner(undefined, "")).toBe("");
	});
});

describe("parent continuation on worker reports", () => {
	it("routes the report to Claude Code instead of waking the underlying Pi model", async () => {
		const h = harness();
		saveWorker("worker-9", { status: "done", oneLiner: "Fixed routes", reportSeq: 1 });
		h.pi.events.on("claude-delegate:query", (d) =>
			(d as { reply(m?: string): void }).reply("opus"),
		);
		const run = vi.fn((d: unknown) => (d as { accept(): void }).accept());
		h.pi.events.on("claude-delegate:worker-report", run);
		const parent = h.ctx("parent-1");
		await h.commands.get("delegate")!("report worker-9", parent);
		await h.commands.get("delegate")!("report worker-9", parent);
		expect(run).toHaveBeenCalledOnce();
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({
				ctx: parent,
				task: expect.stringContaining("Fixed routes"),
				note: expect.objectContaining({ details: { source: "delegate", worker: "worker-9" } }),
			}),
		);
		expect(h.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("parks a parent worker without a false blocker, then resumes it on a child's report", async () => {
		const h = harness();
		saveWorker("parent-worker", { parentSessionId: "root", status: "working" });
		const child = saveWorker("child", { parentSessionId: "parent-worker" });
		const parent = h.ctx("parent-worker");
		await h.events.get("agent_settled")!({}, parent);
		expect(readDelegation("parent-worker")).toMatchObject({ status: "waiting", reportSeq: 0 });
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(h.telegram).not.toHaveBeenCalled();

		writeDelegation({ ...child, status: "done", summary: "Child result", reportSeq: 1 });
		await h.commands.get("delegate")!("report child", parent);
		const [message, options] = h.pi.sendMessage.mock.lastCall!;
		expect(options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
		const reminder = await h.events.get("before_agent_start")!(
			{ messageType: "custom", message },
			parent,
		);
		expect(reminder).toMatchObject({
			message: { content: expect.stringContaining("not a new instruction from the owner") },
		});
		expect(readDelegation("parent-worker")?.status).toBe("working");

		await h.tools
			.get("delegation_report")!
			.execute(
				"call",
				{ status: "done", summary: "Integrated the result" },
				undefined,
				undefined,
				parent,
			);
		await h.events.get("agent_settled")!({}, parent);
		expect(readDelegation("parent-worker")).toMatchObject({ status: "done", reportSeq: 1 });
		expect(h.acb.prompt).toHaveBeenCalledWith(
			"root",
			"/delegate report parent-worker",
			expect.anything(),
		);
	});

	// A child that ends without a report must not leave its waiting parent asleep.
	const endings: Array<[string, (h: ReturnType<typeof harness>) => Promise<unknown>]> = [
		[
			"the Stop button",
			async (h) => {
				const child = h.ctx("child");
				const user = { message: { role: "user", content: "go" } };
				await h.events.get("message_end")!(user, child);
				await h.events.get("agent_settled")!({ aborted: true }, child);
			},
		],
		["/d stop", (h) => h.commands.get("d")!("stop child", h.ctx("root"))],
		["/d done", (h) => h.commands.get("d")!("done child", h.ctx("root"))],
	];
	it.each(endings)("resumes a waiting parent worker when its child ends by %s", async (_, end) => {
		saveWorker("parent-worker", { parentSessionId: "root", status: "waiting" });
		saveWorker("child", { parentSessionId: "parent-worker", oneLiner: "Old report" });
		const h = harness();
		await end(h);
		await vi.waitFor(() => expect(h.acb.prompt).toHaveBeenCalledOnce());
		expect(h.acb.prompt).toHaveBeenCalledWith(
			"parent-worker",
			"/delegate report child",
			expect.anything(),
		);
		expect(h.telegram).not.toHaveBeenCalled();

		const parent = harness();
		const report = parent.commands.get("delegate")!;
		await report("report child", parent.ctx("parent-worker"));
		await report("report child", parent.ctx("parent-worker"));
		expect(parent.pi.sendMessage).toHaveBeenCalledOnce();
		const [note, options] = parent.pi.sendMessage.mock.lastCall!;
		expect(note.content).toContain("no result is coming");
		expect(note.content).not.toContain("Old report");
		expect(options).toEqual({ triggerTurn: true, deliverAs: "followUp" });

		// With nothing left to wait for, the resumed parent always reports.
		await parent.events.get("agent_settled")!({}, parent.ctx("parent-worker"));
		expect(readDelegation("parent-worker")).toMatchObject({ status: "needs_input", reportSeq: 1 });
	});

	it.each([
		["the parent still has another child running", "waiting", "working"],
		["the parent is not waiting", "needs_input", "done"],
	] as const)("stays quiet about a stopped child when %s", async (_, parentStatus, sibling) => {
		saveWorker("parent-worker", { parentSessionId: "root", status: parentStatus });
		saveWorker("child", { parentSessionId: "parent-worker" });
		saveWorker("sibling", { parentSessionId: "parent-worker", status: sibling });
		const h = harness();
		await h.commands.get("d")!("stop child", h.ctx("root"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(readDelegation("child")).toMatchObject({ status: "stopped", reportSeq: 0 });
	});

	it("does not wake a stopped parent or re-deliver a stopped child's old report", async () => {
		const h = harness();
		saveWorker("parent-1", { status: "stopped" });
		saveWorker("child", { status: "done", reportSeq: 1 });
		saveWorker("cancelled", { status: "stopped", reportSeq: 2 });
		const report = h.commands.get("delegate")!;
		await report("report child", h.ctx("parent-1"));
		await report("report cancelled", h.ctx("parent-1"));
		expect(h.pi.sendMessage).toHaveBeenCalledOnce();
		expect(h.pi.sendMessage.mock.lastCall?.[1]).toEqual({ triggerTurn: false });
	});

	it("keeps a late report visible without undoing a top-level chat's Stop", async () => {
		const origin = "http://127.0.0.1:3500";
		vi.stubEnv("ACB_INTERNAL_URL", origin);
		vi.stubEnv("ACB_TRANSPORT_STATE_DIR", recordsDir);
		const h = harness();
		saveWorker("child", { status: "done", reportSeq: 1 });
		recordTransportStop(origin, "parent-1");
		await h.commands.get("delegate")!("report child", h.ctx("parent-1"));
		expect(h.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				content: expect.stringContaining("Worker completed"),
				display: true,
			}),
			{ triggerTurn: false },
		);
	});

	it("still wakes Relay voice sessions when a worker reports", async () => {
		const h = harness();
		saveWorker("worker-relay", {
			status: "done",
			oneLiner: "Done; 0 issues",
			summary: "Detailed report.",
			reportSeq: 1,
		});
		await h.commands.get("delegate")!(
			"report worker-relay",
			h.ctx("parent-1", [{ type: "custom", customType: "acb-relay-state", data: {} }]),
		);
		expect(h.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "note",
				details: { source: "delegate", worker: "worker-relay" },
			}),
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	});
});

describe("worker recovery lifecycle", () => {
	const origin = "http://127.0.0.1:3500";
	function recoverable(id = "worker-1") {
		return saveWorker(id, {
			recovery: { version: 1, origin, bootId: "boot-1", startedAt: Date.now() - 1000 },
		});
	}

	it("enrols only new workers, then records the actual run start", async () => {
		vi.stubEnv("ACB_INTERNAL_URL", origin);
		vi.stubEnv("ACB_BOOT_ID", "boot-2");
		const h = harness();
		await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "T", task: "t", cwd: tmpdir() },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		expect(readDelegation("worker-1")?.recovery).toMatchObject({
			version: 1,
			bootId: "boot-2",
			startedAt: 0,
		});
		await h.events.get("message_end")!({ message: { role: "user" } }, h.ctx("worker-1"));
		expect(readDelegation("worker-1")!.recovery!.startedAt).toBeGreaterThan(0);
		saveWorker("legacy");
		await h.events.get("message_end")!({ message: { role: "user" } }, h.ctx("legacy"));
		expect(readDelegation("legacy")?.recovery).toBeUndefined();
	});

	it("recovery uses the existing conversation and requires checking external state", async () => {
		recoverable();
		const h = harness();
		await h.commands.get("delegate")!("recover worker-1", h.ctx("worker-1"));
		expect(h.acb.create).not.toHaveBeenCalled();
		const instruction = h.pi.sendUserMessage.mock.calls[0][0];
		expect(instruction).toContain("one automatic recovery attempt");
		expect(instruction).toContain("Verify commits, pushes, deployments");
		expect(instruction).toContain("latest instructions in this session");
	});

	it("does not revive completed or legacy workers through the recovery command", async () => {
		saveWorker("legacy");
		recoverable();
		const record = readDelegation("worker-1")!;
		writeDelegation({ ...record, status: "done" });
		const h = harness();
		await h.commands.get("delegate")!("recover legacy", h.ctx("legacy"));
		await h.commands.get("delegate")!("recover worker-1", h.ctx("worker-1"));
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("preserves unfinished Pi and Claude work on extension teardown", async () => {
		recoverable();
		const h = harness();
		await h.events.get("session_shutdown")!({}, h.ctx("worker-1"));
		await h.events.get("agent_settled")!({ aborted: true }, h.ctx("worker-1"));
		expect(readDelegation("worker-1")?.status).toBe("working");
		const cc = recoverable("cc-worker");
		writeDelegation({ ...cc, claude: "opus" });
		h.pi.events.emit("claude-delegate:run-end", { ctx: h.ctx("cc-worker"), cancelled: true });
		await new Promise((resolve) => setImmediate(resolve));
		expect(readDelegation("cc-worker")?.status).toBe("working");
		expect(h.acb.prompt).not.toHaveBeenCalled();
	});

	it("persists pending approval waits and does not clear them during teardown", async () => {
		recoverable();
		const h = harness();
		const ctx = h.ctx("worker-1");
		await h.events.get("ui_prompt_start")!({}, ctx);
		expect(readDelegation("worker-1")?.recovery?.waitingForInput).toBe(true);
		await h.events.get("session_shutdown")!({}, ctx);
		await h.events.get("ui_prompt_end")!({}, ctx);
		expect(readDelegation("worker-1")?.recovery?.waitingForInput).toBe(true);
	});
});

describe("manual worker close (/d done and /d stop)", () => {
	it("parses done/stop/stopped with optional id while leaving multi-word tasks as tasks", () => {
		expect(parseDelegateArgs("done")).toEqual({ kind: "close", status: "done" });
		expect(parseDelegateArgs("stop")).toEqual({ kind: "close", status: "stopped" });
		expect(parseDelegateArgs("stopped")).toEqual({ kind: "close", status: "stopped" });
		expect(parseDelegateArgs("done worker-1")).toEqual({
			kind: "close",
			status: "done",
			id: "worker-1",
		});
		expect(parseDelegateArgs("stop worker-2")).toEqual({
			kind: "close",
			status: "stopped",
			id: "worker-2",
		});
		expect(parseDelegateArgs("stop the water heater")).toMatchObject({
			kind: "task",
			task: "stop the water heater",
		});
		expect(parseDelegateArgs("done with tests, deploy now")).toMatchObject({
			kind: "task",
			task: "done with tests, deploy now",
		});
	});

	it("publishes recorded status on session_start for workers only", async () => {
		saveWorker("worker-1", { status: "needs_input" });
		const h = harness();
		const workerCtx = h.ctx("worker-1");
		await h.events.get("session_start")!({}, workerCtx);
		expect(workerCtx.ui.setStatus).toHaveBeenCalledWith("delegation", "needs_input");

		const plainCtx = h.ctx("parent-1");
		await h.events.get("session_start")!({}, plainCtx);
		expect(plainCtx.ui.setStatus).not.toHaveBeenCalled();
	});

	it("quietly closes the current worker with /d done or /d stop without waking AI or parent", async () => {
		saveWorker("worker-1", {
			status: "needs_input",
			recovery: {
				version: 1,
				origin: "http://127.0.0.1:3500",
				bootId: "boot-1",
				startedAt: 1,
				waitingForInput: true,
			},
		});
		const h = harness();
		const ctx = h.ctx("worker-1");
		await h.commands.get("d")!("done", ctx);
		const updated = readDelegation("worker-1")!;
		expect(updated.status).toBe("done");
		expect(updated.recovery?.waitingForInput).toBeUndefined();
		expect(h.pi.appendEntry).toHaveBeenCalledWith("delegation", { status: "done" });
		expect(ctx.ui.setStatus).toHaveBeenCalledWith("delegation", "done");
		expect(h.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(h.telegram).not.toHaveBeenCalled();

		await h.commands.get("delegate")!("stop", ctx);
		expect(readDelegation("worker-1")?.status).toBe("stopped");
		expect(ctx.ui.setStatus).toHaveBeenCalledWith("delegation", "stopped");
	});

	it("refuses to manually close the current worker while it is still running", async () => {
		saveWorker("worker-1", { status: "working" });
		const h = harness();
		const ctx = { ...h.ctx("worker-1"), isIdle: () => false };
		await h.commands.get("d")!("done", ctx);
		expect(readDelegation("worker-1")?.status).toBe("working");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("still running"), "warning");
	});

	it("marks a remote worker stopped without claiming to cancel its execution", async () => {
		saveWorker("worker-1", { status: "needs_input", title: "Audit infra" });
		const h = harness();
		const parentCtx = h.ctx("parent-1");
		await h.commands.get("d")!("stop worker-1", parentCtx);
		expect(readDelegation("worker-1")?.status).toBe("stopped");
		expect(parentCtx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("does not cancel"),
			"info",
		);
		expect(parentCtx.ui.setStatus).toHaveBeenCalledWith("delegation", undefined);
		expect(h.pi.appendEntry).not.toHaveBeenCalled();
		expect(h.acb.prompt).not.toHaveBeenCalled();
		expect(h.telegram).not.toHaveBeenCalled();

		await h.commands.get("d")!("done missing-id", parentCtx);
		expect(parentCtx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("No delegated worker found"),
			"warning",
		);
	});

	it("opens a picker of open workers when /d done is run outside a worker without an id", async () => {
		saveWorker("w-done", { status: "done", title: "Already finished" });
		saveWorker("w-wait", {
			status: "needs_input",
			title: "Clinic audit",
			updatedAt: "2026-12-02T05:00:00.000Z",
		});
		saveWorker("w-work", {
			status: "working",
			title: "Old running",
			updatedAt: "2026-12-03T05:00:00.000Z",
		});
		const h = harness();
		const parentCtx = h.ctx("parent-1");
		parentCtx.ui.select.mockImplementationOnce(async (_title: string, options: string[]) => {
			expect(options).toHaveLength(2);
			expect(options[0]).toContain("Clinic audit");
			expect(options[1]).toContain("Old running");
			return options[0];
		});
		await h.commands.get("d")!("done", parentCtx);
		expect(readDelegation("w-wait")?.status).toBe("done");
		expect(readDelegation("w-work")?.status).toBe("working");
		expect(parentCtx.ui.setStatus).toHaveBeenCalledWith("delegation", undefined);
	});

	it("notifies when no open workers exist for the picker", async () => {
		saveWorker("w-done", { status: "done" });
		const h = harness();
		const parentCtx = h.ctx("parent-1");
		await h.commands.get("d")!("stop", parentCtx);
		expect(parentCtx.ui.select).not.toHaveBeenCalled();
		expect(parentCtx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("No open delegated workers"),
			"info",
		);
	});

	it("allows explicitly delegating to Claude Code from a normal Pi chat via claude-code", async () => {
		const h = harness();
		const res = await h.tools
			.get("delegate")!
			.execute(
				"call",
				{ title: "Claude task", task: "Inspect repo", cwd: tmpdir(), model: "claude-code/opus" },
				undefined,
				undefined,
				h.ctx("parent-1"),
			);
		expect(res.content[0].text).toContain("Claude Code opus");
		expect(readDelegation("worker-1")?.claude).toBe("opus");
	});
});

