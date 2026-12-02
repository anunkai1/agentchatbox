import { beforeEach, describe, expect, it, vi } from "vitest";

const gpt = vi.hoisted(() => ({ fetch: vi.fn(), format: vi.fn() }));
const claude = vi.hoisted(() => ({ fetch: vi.fn(), format: vi.fn() }));
const gemini = vi.hoisted(() => ({ fetch: vi.fn(), format: vi.fn() }));
const venice = vi.hoisted(() => ({ load: vi.fn() }));

vi.mock("../extensions/plan-usage/gpt.js", () => ({
	fetchFirstUsage: gpt.fetch,
	formatUsage: gpt.format,
}));
vi.mock("../extensions/plan-usage/claude.js", () => ({
	fetchClaudeUsage: claude.fetch,
	formatClaudeUsage: claude.format,
}));
vi.mock("../extensions/plan-usage/gemini.js", () => ({
	fetchQuota: gemini.fetch,
	formatQuota: gemini.format,
}));
vi.mock("../extensions/venice-key-pool/usage.js", () => ({ loadVeniceUsage: venice.load }));
vi.mock("../extensions/antigravity-account-pool/pool.js", () => ({
	AccountPool: class {
		orderedAccounts() {
			return [{ label: "main", tokenFile: "t.json" }];
		}
		activeAccount() {
			return undefined;
		}
	},
}));

import registerPlanUsage from "../extensions/plan-usage/index.js";

function harness() {
	const handlers = new Map<string, () => Promise<void>>();
	const notes: string[] = [];
	registerPlanUsage({
		registerCommand(name: string, options: { handler: () => Promise<void> }) {
			handlers.set(name, options.handler);
		},
		sendMessage(message: { content: string }) {
			notes.push(message.content);
		},
	} as never);
	return { handlers, notes };
}

describe("plan-usage commands", () => {
	beforeEach(() => {
		gpt.fetch.mockResolvedValue({});
		gpt.format.mockReturnValue(["**📊 /usage-gpt** — ChatGPT Plus", "5-hour: 10% used"]);
		claude.fetch.mockResolvedValue({ report: {}, plan: "pro" });
		claude.format.mockReturnValue(["**📊 /usage-claude** — Claude Pro", "5-hour: 3% used"]);
		gemini.fetch.mockResolvedValue({});
		gemini.format.mockReturnValue(["**📊 /usage-gemini** — Antigravity", "Weekly: 90% left"]);
		venice.load.mockResolvedValue(["**💰 /usage-venice**\n\n- venice: USD 5.00 · usable"]);
	});

	it("names every usage command /usage-<provider>, plus /usage-all", () => {
		const { handlers } = harness();
		expect([...handlers.keys()].sort()).toEqual([
			"usage-all",
			"usage-claude",
			"usage-gemini",
			"usage-gpt",
			"usage-venice",
		]);
	});

	it("reports one provider as a single note", async () => {
		const { handlers, notes } = harness();
		await handlers.get("usage-gpt")!();
		expect(notes).toEqual(["**📊 /usage-gpt** — ChatGPT Plus\n\n5-hour: 10% used"]);
	});

	it("lists every provider in /usage-all, in order", async () => {
		const { handlers, notes } = harness();
		await handlers.get("usage-all")!();
		expect(notes).toHaveLength(1);
		const text = notes[0]!;
		const order = ["/usage-gpt", "/usage-gemini", "/usage-claude", "/usage-venice"].map((name) =>
			text.indexOf(name),
		);
		expect(order.every((at) => at >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
	});

	it("keeps the other providers when one fails", async () => {
		claude.fetch.mockRejectedValue(new Error("sign-in expired"));
		const { handlers, notes } = harness();
		await handlers.get("usage-all")!();
		expect(notes[0]).toContain("**📊 /usage-claude** — sign-in expired");
		expect(notes[0]).toContain("ChatGPT Plus");
		expect(notes[0]).toContain("USD 5.00");
	});
});
