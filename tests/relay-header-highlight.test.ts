import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_MESSAGE } from "../src/shared/relay.js";

const captureConversationMock = vi.fn();

vi.mock("../src/client/linkify.js", () => ({
	setRichText: vi.fn(),
	setUserRichText: vi.fn(),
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
	captureConversation: (...args: unknown[]) => captureConversationMock(...args),
	stopAllVoice: vi.fn(),
}));

import { services } from "../src/client/services.js";
import { state } from "../src/client/state.js";
import { endRelayVoice, openRelay } from "../src/client/voice-test.js";

interface FakeElement {
	tagName: string;
	id: string;
	className: string;
	textContent: string;
	title: string;
	value: string;
	href: string;
	hidden: boolean;
	disabled: boolean;
	offsetHeight: number;
	scrollHeight: number;
	clientHeight: number;
	scrollTop: number;
	dataset: Record<string, string>;
	attrs: Map<string, string>;
	childNodes: unknown[];
	firstChild: unknown;
	style: {
		setProperty: (k: string, v: string) => void;
		removeProperty: (k: string) => void;
	};
	classList: {
		add: (...names: string[]) => void;
		remove: (...names: string[]) => void;
		toggle: (name: string, force?: boolean) => boolean;
		contains: (name: string) => boolean;
	};
	onclick?: (() => void) | null;
	setAttribute: (name: string, value: string) => void;
	getAttribute: (name: string) => string | null;
	removeAttribute: (name: string) => void;
	hasAttribute: (name: string) => boolean;
	append: (...nodes: unknown[]) => void;
	insertBefore: (node: unknown, ref: unknown) => void;
	replaceChildren: (...nodes: unknown[]) => void;
	addEventListener: (event: string, fn: () => void) => void;
	removeEventListener: (event: string, fn: () => void) => void;
	contains: (node: unknown) => boolean;
	remove: () => void;
	focus: () => void;
	click: () => void;
	querySelector: () => null;
}

function makeFakeElement(tag: string): FakeElement {
	const classes = new Set<string>();
	const attrs = new Map<string, string>();
	const el: FakeElement = {
		tagName: tag.toUpperCase(),
		id: "",
		className: "",
		textContent: "",
		title: "",
		value: "",
		href: "",
		hidden: false,
		disabled: false,
		offsetHeight: 40,
		scrollHeight: 0,
		clientHeight: 0,
		scrollTop: 0,
		dataset: {},
		attrs,
		childNodes: [],
		get firstChild() {
			return this.childNodes[0] ?? null;
		},
		style: {
			setProperty: () => {},
			removeProperty: () => {},
		},
		classList: {
			add: (...names: string[]) => {
				for (const n of names) classes.add(n);
			},
			remove: (...names: string[]) => {
				for (const n of names) classes.delete(n);
			},
			toggle: (name: string, force?: boolean) => {
				const next = force ?? !classes.has(name);
				if (next) classes.add(name);
				else classes.delete(name);
				return next;
			},
			contains: (name: string) => classes.has(name),
		},
		setAttribute(name, value) {
			attrs.set(name, value);
		},
		getAttribute(name) {
			return attrs.get(name) ?? null;
		},
		removeAttribute(name) {
			attrs.delete(name);
		},
		hasAttribute(name) {
			return attrs.has(name);
		},
		append(...nodes) {
			for (const n of nodes) {
				if (typeof n === "string") this.textContent += n;
				else this.childNodes.push(n);
			}
		},
		insertBefore(node, ref) {
			const idx = this.childNodes.indexOf(ref);
			if (idx === -1) this.childNodes.unshift(node);
			else this.childNodes.splice(idx, 0, node);
		},
		replaceChildren(...nodes) {
			this.childNodes = [];
			this.textContent = "";
			this.append(...nodes);
		},
		addEventListener() {},
		removeEventListener() {},
		contains() {
			return false;
		},
		remove() {},
		focus() {},
		click() {
			this.onclick?.();
		},
		querySelector: () => null,
	};
	return el;
}

function findButton(root: FakeElement, text: string): FakeElement {
	const walk = (node: unknown): FakeElement | null => {
		if (!node || typeof node !== "object") return null;
		const el = node as FakeElement;
		if (el.tagName === "BUTTON" && el.textContent === text) return el;
		for (const child of el.childNodes ?? []) {
			const hit = walk(child);
			if (hit) return hit;
		}
		return null;
	};
	const found = walk(root);
	if (!found) throw new Error(`button not found: ${text}`);
	return found;
}

describe("Header Relay button listening highlight", () => {
	let body: FakeElement;
	let headerRelay: FakeElement;
	let visibilityListeners: Array<() => void>;
	let doc: {
		visibilityState: string;
		body: FakeElement;
		documentElement: FakeElement;
		activeElement: null;
		createElement: (tag: string) => FakeElement;
		getElementById: (id: string) => FakeElement | null;
		querySelector: () => null;
		addEventListener: (event: string, fn: () => void) => void;
		removeEventListener: (event: string, fn: () => void) => void;
	};

	beforeEach(() => {
		captureConversationMock.mockReset();
		body = makeFakeElement("body");
		headerRelay = makeFakeElement("button");
		headerRelay.id = "plus-menu-relay";
		visibilityListeners = [];
		const docEl = makeFakeElement("html");
		doc = {
			visibilityState: "visible",
			body,
			documentElement: docEl,
			activeElement: null,
			createElement: (tag: string) => makeFakeElement(tag),
			getElementById: (id: string) => (id === "plus-menu-relay" ? headerRelay : null),
			querySelector: () => null,
			addEventListener: (event: string, fn: () => void) => {
				if (event === "visibilitychange") visibilityListeners.push(fn);
			},
			removeEventListener: (event: string, fn: () => void) => {
				if (event === "visibilitychange")
					visibilityListeners = visibilityListeners.filter((h) => h !== fn);
			},
		};
		vi.stubGlobal("document", doc);
		vi.stubGlobal("window", {
			innerHeight: 900,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		});
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		vi.stubGlobal(
			"MutationObserver",
			class {
				observe() {}
				disconnect() {}
			},
		);
		vi.stubGlobal("requestAnimationFrame", () => 1);
		vi.stubGlobal("cancelAnimationFrame", () => {});
		vi.stubGlobal("localStorage", {
			getItem: () => null,
			setItem: () => {},
			removeItem: () => {},
		});
		state.currentProvider = "openai";
		state.currentModelId = "work-model";
		state.currentThinking = "high";
		state.sessionId = null;
		state.messages = [];
	});

	afterEach(() => {
		endRelayVoice();
		services.openRelayChat = undefined;
		vi.unstubAllGlobals();
	});

	it("toggles body.relay-voice-listening strictly when Relay mic is on and not paused", async () => {
		let onMessage!: (wire: Record<string, unknown>) => void;
		let onDisconnect!: () => void;
		let socketOpen = true;
		services.openRelayChat = (opts) => {
			onMessage = opts.onMessage;
			onDisconnect = opts.onDisconnect;
			return {
				send: () => socketOpen,
				close: () => {
					socketOpen = false;
				},
				isOpen: () => socketOpen,
			};
		};

		const makeCapture = () => {
			let resumeGate: (() => void) | null = null;
			return {
				close: vi.fn(),
				discard: vi.fn(),
				pause: vi.fn(async () => {}),
				resume: vi.fn(
					() =>
						new Promise<void>((resolve) => {
							resumeGate = resolve;
						}),
				),
				finishResume: () => resumeGate?.(),
			};
		};

		openRelay(true);
		// Expanded on open, but mic is still off — must NOT highlight.
		expect(body.classList.contains("relay-voice-expanded")).toBe(true);
		expect(headerRelay.getAttribute("aria-expanded")).toBe("true");
		expect(body.classList.contains("relay-voice-listening")).toBe(false);

		onMessage({ type: "ready", sessionId: "relay-1" });
		onMessage({ type: "capabilities", commands: [{ name: "relay" }] });
		onMessage({
			type: "event",
			event: {
				type: "message_end",
				message: {
					role: "custom",
					customType: RELAY_MESSAGE,
					details: {
						kind: "ready",
						model: "venice/deepseek",
						thinkingLevel: "off",
						workerModel: { provider: "openai", modelId: "work-model", thinkingLevel: "high" },
					},
				},
			},
		});
		expect(body.classList.contains("relay-voice-listening")).toBe(false);

		// Starting mic stays unhighlighted until capture is actually open.
		const pendingCapture = Promise.withResolvers<ReturnType<typeof makeCapture>>();
		captureConversationMock.mockReturnValueOnce(pendingCapture.promise);
		findButton(body, "Start microphone").click();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);

		const cap1 = makeCapture();
		pendingCapture.resolve(cap1);
		await vi.waitFor(() => expect(body.classList.contains("relay-voice-listening")).toBe(true));

		// Minimising the drawer clears aria-expanded but preserves the listening highlight.
		findButton(body, "Minimise ↓").click();
		expect(body.classList.contains("relay-voice-expanded")).toBe(false);
		expect(headerRelay.getAttribute("aria-expanded")).toBe("false");
		expect(body.classList.contains("relay-voice-listening")).toBe(true);

		// Pausing clears the highlight immediately.
		findButton(body, "Pause voice").click();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);
		await Promise.resolve();
		await Promise.resolve();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);

		// Resuming keeps it cleared while resume is pending, then re-highlights once active.
		findButton(body, "Resume voice").click();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);
		cap1.finishResume();
		await vi.waitFor(() => expect(body.classList.contains("relay-voice-listening")).toBe(true));

		// Hiding the tab clears the highlight.
		doc.visibilityState = "hidden";
		for (const fn of visibilityListeners) fn();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);

		// Returning to the tab re-highlights only once the mic capture restarts.
		const cap2 = makeCapture();
		captureConversationMock.mockResolvedValueOnce(cap2);
		doc.visibilityState = "visible";
		for (const fn of visibilityListeners) fn();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);
		onMessage({ type: "capabilities", commands: [{ name: "relay" }] });
		await vi.waitFor(() => expect(body.classList.contains("relay-voice-listening")).toBe(true));

		// Disconnecting clears the highlight.
		socketOpen = false;
		onDisconnect();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);

		// Reconnecting + restarting mic re-highlights.
		socketOpen = true;
		const cap3 = makeCapture();
		captureConversationMock.mockResolvedValueOnce(cap3);
		onMessage({ type: "ready", sessionId: "relay-1" });
		onMessage({ type: "capabilities", commands: [{ name: "relay" }] });
		await vi.waitFor(() => expect(body.classList.contains("relay-voice-listening")).toBe(true));

		// Stopping the microphone clears the highlight.
		findButton(body, "Stop microphone").click();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);

		// Starting mic again and ending Relay clears the highlight.
		const cap4 = makeCapture();
		captureConversationMock.mockResolvedValueOnce(cap4);
		findButton(body, "Start microphone").click();
		await vi.waitFor(() => expect(body.classList.contains("relay-voice-listening")).toBe(true));
		endRelayVoice();
		expect(body.classList.contains("relay-voice-listening")).toBe(false);
	});

	it("styles #attach-btn highlight off body.relay-voice-listening rather than drawer expansion", () => {
		const css = readFileSync("src/client/styles.css", "utf8");
		expect(css).toContain("body.relay-voice-listening #attach-btn");
		expect(css).not.toContain('#header-relay[aria-expanded="true"]');
	});
});
