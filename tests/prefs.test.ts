import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applySessionPrefs,
	reloadDisplayPrefs,
	reloadVoiceMode,
	savePlaybackSpeed,
	saveSessionPrefs,
} from "../src/client/prefs.js";
import { state } from "../src/client/state.js";
import { nextVoiceMode } from "../src/client/voice-mode.js";

class MemoryStorage implements Storage {
	private values = new Map<string, string>();

	get length(): number {
		return this.values.size;
	}

	clear(): void {
		this.values.clear();
	}

	getItem(key: string): string | null {
		return this.values.get(key) ?? null;
	}

	key(index: number): string | null {
		return Array.from(this.values.keys())[index] ?? null;
	}

	removeItem(key: string): void {
		this.values.delete(key);
	}

	setItem(key: string, value: string): void {
		this.values.set(key, value);
	}
}

const originalLocalStorage = globalThis.localStorage;
let storage: MemoryStorage;

beforeEach(() => {
	storage = new MemoryStorage();
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
	state.sessionId = "prefs-test-session";
	state.showThinking = true;
	state.showToolCalls = true;
	state.ttsEngine = null;
	state.ttsDefaultVoice = null;
});

afterEach(() => {
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: originalLocalStorage,
	});
});

describe("chat display preferences", () => {
	it("defaults both internal detail toggles to hidden when no session prefs exist", () => {
		applySessionPrefs();

		expect(state.showThinking).toBe(false);
		expect(state.showToolCalls).toBe(false);
	});

	it("persists thinking and tool-call visibility independently", () => {
		state.showThinking = true;
		state.showToolCalls = false;
		saveSessionPrefs();

		state.showThinking = false;
		state.showToolCalls = true;
		state.sessionId = "another-session";
		applySessionPrefs();

		expect(state.showThinking).toBe(true);
		expect(state.showToolCalls).toBe(false);
	});

	it("saves display choices before a session id exists", () => {
		state.sessionId = null;
		state.showThinking = true;
		state.showToolCalls = true;
		saveSessionPrefs();

		state.sessionId = "new-session";
		state.showThinking = false;
		state.showToolCalls = false;
		applySessionPrefs();

		expect(state.showThinking).toBe(true);
		expect(state.showToolCalls).toBe(true);
	});

	it("migrates legacy per-session display choices", () => {
		storage.setItem(
			"acb:prefs:legacy-session",
			JSON.stringify({ showThinking: true, showToolCalls: false }),
		);
		state.sessionId = "legacy-session";
		applySessionPrefs();

		expect(state.showThinking).toBe(true);
		expect(state.showToolCalls).toBe(false);

		state.sessionId = "another-session";
		applySessionPrefs();
		expect(state.showThinking).toBe(true);
		expect(state.showToolCalls).toBe(false);
	});
});

describe("Zonos voice preferences", () => {
	it("ignores retired voice preferences but keeps and clamps the saved speed", () => {
		const key = "acb:prefs:prefs-test-session";
		storage.setItem(key, JSON.stringify({ ttsVoice: "af_heart", ttsSpeed: 2 }));
		applySessionPrefs();
		expect(state.ttsSpeed).toBe(1.4);
		savePlaybackSpeed();
		expect(state).not.toHaveProperty("ttsVoice");
		expect(JSON.parse(storage.getItem(key) ?? "{}")).toMatchObject({ ttsSpeed: 1.4 });
	});

	it("does not inherit or save another chat's speed when saving a display preference", () => {
		state.ttsSpeed = 0.75;
		savePlaybackSpeed();
		state.sessionId = "untouched";
		applySessionPrefs();
		expect(state.ttsSpeed).toBe(1.25);
		saveSessionPrefs();
		expect(storage.getItem("acb:prefs:untouched")).toBeNull();
		state.sessionId = "prefs-test-session";
		applySessionPrefs();
		expect(state.ttsSpeed).toBe(0.75);
	});
});

describe("voice mode preference", () => {
	it("is off by default and follows the device across sessions", () => {
		applySessionPrefs();
		expect(state.voiceMode).toBe("off");

		state.voiceMode = "send";
		saveSessionPrefs();

		state.sessionId = "another-session";
		state.voiceMode = "off";
		applySessionPrefs();
		expect(state.voiceMode).toBe("send");
	});

	it.each(["off", "send", "reply"] as const)("persists and reloads %s across tabs", (mode) => {
		state.voiceMode = mode;
		saveSessionPrefs();
		state.voiceMode = nextVoiceMode(mode);
		reloadVoiceMode();
		expect(state.voiceMode).toBe(mode);
	});

	it.each([
		[true, "reply"],
		[false, "off"],
		["unknown", "off"],
		[null, "off"],
	])("migrates or safely defaults stored value %s", (stored, expected) => {
		storage.setItem("acb:prefs:display-defaults", JSON.stringify({ voiceMode: stored }));
		applySessionPrefs();
		expect(state.voiceMode).toBe(expected);
	});

	it("cycles Off → V → V+ → Off", () => {
		expect(nextVoiceMode("off")).toBe("send");
		expect(nextVoiceMode("send")).toBe("reply");
		expect(nextVoiceMode("reply")).toBe("off");
	});
});

describe("voice auto-stop preference", () => {
	it("defaults to true and persists across sessions and tabs", () => {
		applySessionPrefs();
		expect(state.voiceAutoStop).toBe(true);

		state.voiceAutoStop = false;
		saveSessionPrefs();

		state.sessionId = "another-session";
		state.voiceAutoStop = true;
		applySessionPrefs();
		expect(state.voiceAutoStop).toBe(false);

		state.voiceAutoStop = true;
		reloadDisplayPrefs();
		expect(state.voiceAutoStop).toBe(false);
	});

	it.each([
		["manual", true],
		[null, true],
		[false, false],
		[true, true],
	])("safely handles stored value %s", (stored, expected) => {
		storage.setItem("acb:prefs:display-defaults", JSON.stringify({ voiceAutoStop: stored }));
		applySessionPrefs();
		expect(state.voiceAutoStop).toBe(expected);
	});
});
