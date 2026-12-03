import { describe, expect, it, vi } from "vitest";
import registerAcbWorkflows from "../extensions/acb-workflows/index.js";
import { WORKFLOW_COMMANDS, workflowByName } from "../extensions/acb-workflows/lib.js";

type Context = {
	isIdle(): boolean;
	ui: { notify(message: string, level: string): void };
};
type Handler = (args: string, ctx: Context) => Promise<void>;

function harness(idle = true) {
	const handlers = new Map<string, Handler>();
	const events = new Map<string, (event: unknown, ctx: unknown) => void>();
	const sendUserMessage = vi.fn();
	const notify = vi.fn();
	registerAcbWorkflows({
		registerCommand(name: string, options: { handler: Handler }) {
			handlers.set(name, options.handler);
		},
		on(name: string, handler: (event: unknown, ctx: unknown) => void) {
			events.set(name, handler);
		},
		sendUserMessage,
	} as never);
	return {
		handlers,
		events,
		sendUserMessage,
		notify,
		ctx: { isIdle: () => idle, ui: { notify } },
	};
}

describe("ACB pi workflows", () => {
	it("pulses model-sync when pi changes the model or thinking level", () => {
		const { events } = harness();
		for (const name of ["model_select", "thinking_level_select"]) {
			const setStatus = vi.fn();
			events.get(name)!({}, { ui: { setStatus } });
			expect(setStatus.mock.calls).toEqual([
				["model-sync", "1"],
				["model-sync", undefined],
			]);
		}
	});

	it("publishes the persisted Pi assistant ID, not its timestamp, to RPC clients only", () => {
		const turnEnded = harness().events.get("turn_end");
		const setStatus = vi.fn();
		const event = { messageEntryId: "c012abcd", message: { timestamp: 42 } };
		turnEnded?.(event, { mode: "interactive", ui: { setStatus } });
		expect(setStatus).not.toHaveBeenCalled();
		turnEnded?.(event, { mode: "rpc", ui: { setStatus } });
		expect(setStatus.mock.calls).toEqual([["assistant-entry", "c012abcd"]]);
	});

	it("registers every workflow as a pi command", () => {
		const { handlers } = harness();
		expect([...handlers.keys()]).toEqual(WORKFLOW_COMMANDS.map((command) => command.name));
	});

	it("keeps welcome prompts out of browser code", async () => {
		const { handlers, sendUserMessage, ctx } = harness();
		await handlers.get("where")!("", ctx);
		expect(sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("Where am I working?"));
	});

	it("builds sourced research prompts from trimmed arguments", async () => {
		const { handlers, sendUserMessage, ctx } = harness();
		await handlers.get("research")!("  pi extension commands  ", ctx);
		expect(sendUserMessage).toHaveBeenCalledWith(
			expect.stringContaining("Use web_search to look up: pi extension commands"),
		);
	});

	it("routes code search through the current web_search tool", () => {
		const prompt = workflowByName("codesearch")?.buildPrompt("TypeScript streams");
		expect(prompt).toContain("Use web_search");
		expect(prompt).not.toContain("code_search");
	});

	it("reports usage instead of starting an empty tool workflow", async () => {
		const { handlers, sendUserMessage, notify, ctx } = harness();
		await handlers.get("fetch")!("   ", ctx);
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith("Usage: /fetch <url>", "warning");
	});

	it("queues a follow-up when invoked during an active run", async () => {
		const { handlers, sendUserMessage, notify, ctx } = harness(false);
		await handlers.get("infra")!("", ctx);
		expect(sendUserMessage).toHaveBeenCalledWith(expect.any(String), { deliverAs: "followUp" });
		expect(notify).toHaveBeenCalledWith("/infra queued for the next turn", "info");
	});
});
