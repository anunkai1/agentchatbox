import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import registerModelPolicy, {
	keepMiniMaxModel,
	keepOpenAIModel,
} from "../extensions/openai-models/index.js";

describe("keepOpenAIModel", () => {
	it("keeps GPT-6 and later", () => {
		for (const id of ["gpt-6-sol", "gpt-6.1-sol", "gpt-6-astra", "gpt-7"]) {
			expect(keepOpenAIModel(id)).toBe(true);
		}
	});

	it("drops older and ChatGPT-refused models", () => {
		for (const id of [
			"gpt-4o",
			"gpt-5.5-pro",
			"o3",
			"gpt-daybreak-blue-latest",
			"gpt-realtime-2.1",
		]) {
			expect(keepOpenAIModel(id)).toBe(false);
		}
	});
});

describe("MiniMax chat model policy", () => {
	it.each([
		["venice", "minimax-m4", true],
		["openrouter", "minimax/minimax-m4:free", true],
		["openrouter", "minimax/minimax-m3.1-flash", false],
		["openrouter", "minimax/minimax-m40", false],
		["openrouter", "other/minimax-m3", false],
		["openrouter", "other/other-m4", true],
		["minimax", "MiniMax-M2.7", false],
	])("filters %s/%s", (provider, id, keep) => {
		expect(keepMiniMaxModel(provider, id)).toBe(keep);
	});

	it("retains other ranked models and media, even if MiniMax has no M4", () => {
		const on = vi.fn();
		const registerProvider = vi.fn();
		registerModelPolicy({ on, registerProvider } as unknown as ExtensionAPI);
		const [event, handler] = on.mock.calls[0];
		expect(event).toBe("session_start");
		const otherChat = { id: "deepseek/deepseek-v4-pro" };
		const image = { id: "minimax/image-model", type: "image" };
		const catalogue: Record<string, { id: string }[]> = {
			"openrouter/chat": [otherChat, { id: "minimax/minimax-m3" }],
			"openrouter/image": [image],
			"minimax/chat": [{ id: "MiniMax-M2.7" }],
			"venice/chat": [{ id: "minimax-m4" }],
		};
		const getModelsOfType = (type: string, provider: string) =>
			catalogue[`${provider}/${type}`] ?? [];
		handler({}, { modelRegistry: { getModelsOfType } });
		expect(registerProvider.mock.calls).toEqual([
			["openrouter", { models: [otherChat, image] }],
			["minimax", { models: [] }],
		]);
	});
});
