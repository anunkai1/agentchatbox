import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_MESSAGE } from "../src/shared/relay.js";

const drawerState = {
	lastStatus: "",
	statuses: [] as string[],
	onDismiss: null as (() => void) | null,
	mounts: 0,
	reveals: 0,
};

function makeEl(tag: string) {
	return {
		tagName: tag.toUpperCase(),
		textContent: "",
		title: "",
		value: "",
		href: "",
		hidden: false,
		disabled: false,
		dataset: {} as Record<string, string>,
		attrs: new Map<string, string>(),
		childNodes: [] as unknown[],
		scrollHeight: 0,
		clientHeight: 0,
		scrollTop: 0,
		setAttribute(name: string, val: string) {
			this.attrs.set(name, val);
		},
		hasAttribute(name: string) {
			return this.attrs.has(name);
		},
		append(...nodes: unknown[]) {
			this.childNodes.push(...nodes);
		},
		replaceChildren(...nodes: unknown[]) {
			this.childNodes = [...nodes];
		},
		querySelector: () => null,
		click() {},
	};
}

vi.mock("../src/client/dom.js", () => ({
	el: (tag: string) => makeEl(tag),
	mountModal: () => ({ dismiss: vi.fn() }),
	uuid: () => "test-uuid",
}));
vi.mock("../src/client/linkify.js", () => ({
	setRichText: vi.fn(),
	setUserRichText: vi.fn(),
}));
vi.mock("../src/client/relay-drawer.js", () => ({
	mountRelayDrawer: (_box: unknown, onDismiss: () => void) => {
		drawerState.mounts++;
		drawerState.onDismiss = onDismiss;
		return {
			setStatus: (text: string) => {
				drawerState.lastStatus = text;
				drawerState.statuses.push(text);
			},
			setPause: vi.fn(),
			reveal: () => {
				drawerState.reveals++;
			},
			dismiss: () => onDismiss(),
		};
	},
}));
vi.mock("../src/client/aligned-tts.js", () => ({
	createZonosSpeaker: () => ({
		connect: vi.fn(),
		disconnect: vi.fn(),
		stop: vi.fn(),
		close: vi.fn(),
		pause: vi.fn(async () => {}),
		resume: vi.fn(async () => {}),
		beginUtterance: vi.fn(),
		enqueueSegment: vi.fn(),
		finishUtterance: vi.fn(),
		hasAudio: false,
	}),
	formatPlayedHistory: vi.fn(() => ""),
}));
vi.mock("../src/client/relay-wake-lock.js", () => ({
	createRelayWakeLock: () => vi.fn(),
}));
vi.mock("../src/client/voice.js", () => ({
	cancelVoiceRecord: vi.fn(),
	captureConversation: vi.fn(),
	stopAllVoice: vi.fn(),
}));

import { services } from "../src/client/services.js";
import { state } from "../src/client/state.js";
import { endRelayVoice, openRelay } from "../src/client/voice-test.js";

describe("Relay startup and open behaviour", () => {
	let storage: Map<string, string>;

	beforeEach(() => {
		vi.useFakeTimers();
		storage = new Map();
		drawerState.lastStatus = "";
		drawerState.statuses = [];
		drawerState.onDismiss = null;
		drawerState.mounts = 0;
		drawerState.reveals = 0;
		state.currentProvider = "openai";
		state.currentModelId = "work-model";
		state.currentThinking = "high";
		state.sessionId = null;
		state.messages = [];
		vi.stubGlobal("document", {
			visibilityState: "visible",
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		});
		vi.stubGlobal("window", {
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		});
		vi.stubGlobal("localStorage", {
			getItem: vi.fn((key: string) => storage.get(key) ?? null),
			setItem: vi.fn((key: string, val: string) => {
				storage.set(key, val);
			}),
			removeItem: vi.fn((key: string) => {
				storage.delete(key);
			}),
		});
	});

	afterEach(() => {
		endRelayVoice();
		services.openRelayChat = undefined;
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("settles immediately on pre-ready error without firing the 20 s startup timer or closing the socket", () => {
		let onMessage!: (wire: Record<string, unknown>) => void;
		const sent: unknown[] = [];
		const close = vi.fn();
		services.openRelayChat = (opts) => {
			onMessage = opts.onMessage;
			return {
				send: (msg) => {
					sent.push(msg);
					return true;
				},
				close,
				isOpen: () => true,
			};
		};

		openRelay(true);
		onMessage({ type: "ready", sessionId: "relay-s1" });
		onMessage({ type: "capabilities", commands: [{ name: "relay" }] });

		const startPrompts = () =>
			sent.filter(
				(msg) =>
					typeof msg === "object" &&
					msg !== null &&
					"type" in msg &&
					msg.type === "prompt" &&
					"text" in msg &&
					typeof msg.text === "string" &&
					msg.text.startsWith("/relay start"),
			);
		expect(startPrompts()).toHaveLength(1);

		const busyMessage = "Wait for the current reply to finish or stop it before starting Relay";
		onMessage({
			type: "event",
			event: {
				type: "message_end",
				message: {
					role: "custom",
					customType: RELAY_MESSAGE,
					details: { kind: "error", text: busyMessage },
				},
			},
		});

		expect(drawerState.lastStatus).toBe(`Error: ${busyMessage}`);
		expect(close).not.toHaveBeenCalled();

		// Past the 20 s startupTimer window: must NOT overwrite the error or close the socket.
		vi.advanceTimersByTime(25_000);
		expect(drawerState.lastStatus).toBe(`Error: ${busyMessage}`);
		expect(close).not.toHaveBeenCalled();

		// startSent was reset to false, so a subsequent capabilities round-trip can retry /relay start.
		onMessage({ type: "capabilities", commands: [{ name: "relay" }] });
		expect(startPrompts()).toHaveLength(2);
	});

	it("openRelay(false) attaches to the open chat whether empty or carrying messages, ignoring stale saved sessions", () => {
		const requested: Array<string | null> = [];
		services.openRelayChat = (opts) => {
			requested.push(opts.sessionId);
			return {
				send: () => true,
				close: vi.fn(),
				isOpen: () => true,
			};
		};

		// Empty open chat: continues in that empty chat instead of jumping to an older saved Relay session.
		storage.set("acb-relay-session", "old-relay-session");
		state.sessionId = "empty-chat";
		state.messages = [];
		openRelay(false);
		expect(requested).toEqual(["empty-chat"]);
		expect(storage.get("acb-relay-session")).toBe("empty-chat");
		endRelayVoice();

		// Open chat with messages: continues in that exact chat.
		storage.set("acb-relay-session", "old-relay-session");
		state.sessionId = "existing-chat";
		state.messages = [{ role: "user", text: "Existing message" } as never];
		openRelay(false);
		expect(requested).toEqual(["empty-chat", "existing-chat"]);
		expect(storage.get("acb-relay-session")).toBe("existing-chat");
		endRelayVoice();

		// No open session yet: falls back to the saved Relay session.
		storage.set("acb-relay-session", "saved-relay-session");
		state.sessionId = null;
		state.messages = [];
		openRelay(false);
		expect(requested).toEqual(["empty-chat", "existing-chat", "saved-relay-session"]);
	});

	it("forceNew clears remembered relay session and ignores the active chat even with messages", () => {
		storage.set("acb-relay-session", "old-relay-session");
		state.sessionId = "existing-chat";
		state.messages = [{ role: "user", text: "Existing message" } as never];

		const requested: Array<string | null> = [];
		services.openRelayChat = (opts) => {
			requested.push(opts.sessionId);
			return {
				send: () => true,
				close: vi.fn(),
				isOpen: () => true,
			};
		};

		openRelay(true);

		expect(requested).toEqual([null]);
		expect(storage.has("acb-relay-session")).toBe(false);
	});

	it("forceNew replaces already-open Relay controls instead of revealing them, while openRelay(false) reveals", () => {
		const calls: Array<{
			sessionId: string | null;
			onMessage: (wire: Record<string, unknown>) => void;
			sent: unknown[];
			close: ReturnType<typeof vi.fn>;
		}> = [];
		services.openRelayChat = (opts) => {
			const entry = {
				sessionId: opts.sessionId,
				onMessage: opts.onMessage,
				sent: [] as unknown[],
				close: vi.fn(),
			};
			calls.push(entry);
			return {
				send: (msg) => {
					entry.sent.push(msg);
					return true;
				},
				close: entry.close,
				isOpen: () => true,
			};
		};

		// First open (forceNew) becomes ready with a captured worker model.
		openRelay(true);
		expect(drawerState.mounts).toBe(1);
		expect(calls).toHaveLength(1);
		expect(calls[0].sessionId).toBeNull();
		calls[0].onMessage({ type: "ready", sessionId: "relay-s1" });
		calls[0].onMessage({ type: "capabilities", commands: [{ name: "relay" }] });
		calls[0].onMessage({
			type: "event",
			event: {
				type: "message_end",
				message: {
					role: "custom",
					customType: RELAY_MESSAGE,
					details: {
						kind: "ready",
						model: "venice/deepseek-v4-1-flash-1214",
						thinkingLevel: "off",
						workerModel: { provider: "openai", modelId: "work-model", thinkingLevel: "high" },
					},
				},
			},
		});

		// Simulate Relay having switched the chat's active model and remembered the session.
		storage.set("acb-relay-session", "relay-s1");
		state.currentProvider = "venice";
		state.currentModelId = "deepseek-v4-1-flash-1214";
		state.currentThinking = "off";

		// Plain /relay (or plain header Relay click) while open reveals the existing controls.
		openRelay(false);
		expect(drawerState.reveals).toBe(1);
		expect(drawerState.mounts).toBe(1);
		expect(calls).toHaveLength(1);
		expect(calls[0].close).not.toHaveBeenCalled();

		// Force-new (Shift+click / /relay new) closes the open controls and starts fresh.
		openRelay(true);
		expect(calls[0].close).toHaveBeenCalledTimes(1);
		expect(drawerState.reveals).toBe(1);
		expect(drawerState.mounts).toBe(2);
		expect(calls).toHaveLength(2);
		expect(calls[1].sessionId).toBeNull();
		expect(storage.has("acb-relay-session")).toBe(false);

		// Preserves the captured worker model instead of capturing DeepSeek Flash.
		calls[1].onMessage({ type: "ready", sessionId: "relay-s2" });
		calls[1].onMessage({ type: "capabilities", commands: [{ name: "relay" }] });
		expect(calls[1].sent).toContainEqual({
			type: "prompt",
			text: "/relay start openai/work-model high",
		});
	});
});
