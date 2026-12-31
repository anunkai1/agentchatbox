/**
 * Focused lifecycle regression suite for Omni Assistant:
 * Android pause/privacy, AudioContext transitions, half-open Pi & voice sockets
 * (respecting Server4 cold boot), 4001 takeover races, BFCache pagehide/pageshow
 * restore, and paused report accounting.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_MESSAGE, type RelayEvent } from "../src/shared/relay.js";

interface FakeEl {
	tag: string;
	id?: string;
	type?: string;
	role?: string;
	className: string;
	textContent: string;
	disabled: boolean;
	hidden: boolean;
	checked: boolean;
	value: string;
	style: Record<string, string>;
	srcObject: unknown;
	videoWidth: number;
	videoHeight: number;
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
	attrs: Record<string, string>;
	children: (FakeEl | string)[];
	parentElement: FakeEl | null;
	onclick?: () => void;
	onsubmit?: (ev: { preventDefault(): void }) => void;
	classList: {
		add: (...names: string[]) => void;
		remove: (...names: string[]) => void;
		toggle: (name: string, force?: boolean) => void;
		contains: (name: string) => boolean;
	};
	setAttribute: (k: string, v: string) => void;
	getAttribute: (k: string) => string | null;
	append: (...nodes: (FakeEl | string)[]) => void;
	replaceChildren: (...nodes: (FakeEl | string)[]) => void;
	remove: () => void;
	play: () => Promise<void>;
	getContext: () => { drawImage: () => void };
	toDataURL: () => string;
}

const hoisted = vi.hoisted(() => ({
	seq: 0,
	elems: [] as FakeEl[],
	mountedModal: null as { overlay: FakeEl; dismiss: () => void } | null,
	vadOptions: null as Record<string, (...args: unknown[]) => void> | null,
	vadDestroy: vi.fn(async () => {}),
	wakeLock: vi.fn(),
	transcribe: vi.fn(async () => "transcribed display text"),
	uploadFile: vi.fn(async (file: File) => ({
		id: `up-${++hoisted.seq}`,
		filename: file.name,
		mimeType: file.type,
		size: file.size,
		url: `/uploads/${file.name}`,
	})),
	state: {
		currentProvider: "openai",
		currentModelId: "work-model",
		currentThinking: "high",
		sessionId: "original-chat",
	},
}));

function makeEl(
	tag: string,
	props: Record<string, unknown> = {},
	...children: (FakeEl | string)[]
): FakeEl {
	const classes = new Set(
		typeof props.class === "string" ? props.class.split(/\s+/).filter(Boolean) : [],
	);
	const attrs: Record<string, string> = {};
	const node: FakeEl = {
		tag,
		id: typeof props.id === "string" ? props.id : undefined,
		type: typeof props.type === "string" ? props.type : undefined,
		role: typeof props.role === "string" ? props.role : undefined,
		get className() {
			return [...classes].join(" ");
		},
		set className(v: string) {
			classes.clear();
			for (const c of v.split(/\s+/).filter(Boolean)) classes.add(c);
		},
		textContent: "",
		disabled: Boolean(props.disabled),
		hidden: Boolean(props.hidden),
		checked: Boolean(props.checked),
		value: typeof props.value === "string" ? props.value : "",
		style: {},
		srcObject: null,
		videoWidth: 320,
		videoHeight: 240,
		scrollTop: 0,
		scrollHeight: 0,
		clientHeight: 200,
		attrs,
		children: [],
		parentElement: null,
		classList: {
			add: (...names) => {
				for (const n of names) classes.add(n);
			},
			remove: (...names) => {
				for (const n of names) classes.delete(n);
			},
			toggle: (name, force) => {
				const on = force === undefined ? !classes.has(name) : force;
				if (on) classes.add(name);
				else classes.delete(name);
			},
			contains: (name) => classes.has(name),
		},
		setAttribute: (k, v) => {
			attrs[k] = v;
		},
		getAttribute: (k) => attrs[k] ?? null,
		append: (...nodes) => {
			for (const n of nodes) {
				node.children.push(n);
				if (typeof n === "string") node.textContent += n;
				else n.parentElement = node;
			}
		},
		replaceChildren: (...nodes) => {
			node.children = [];
			node.textContent = "";
			node.append(...nodes);
		},
		remove: () => {
			if (!node.parentElement) return;
			node.parentElement.children = node.parentElement.children.filter((c) => c !== node);
			node.parentElement = null;
		},
		play: async () => {},
		getContext: () => ({ drawImage: () => {} }),
		toDataURL: () => "data:image/jpeg;base64,/9j/stub",
	};
	for (const [k, v] of Object.entries(props)) {
		if (k.startsWith("aria-") && typeof v === "string") attrs[k] = v;
	}
	node.append(...children);
	hoisted.elems.push(node);
	return node;
}

vi.mock("../src/client/dom.js", () => ({
	el: makeEl,
	uuid: () => `id-${++hoisted.seq}`,
	mountModal: (overlay: FakeEl, _box: FakeEl, options?: { onDismiss?: () => void }) => {
		const modal = {
			overlay,
			dismiss: () => {
				if (hoisted.mountedModal !== modal) return;
				hoisted.mountedModal = null;
				options?.onDismiss?.();
			},
		};
		hoisted.mountedModal = modal;
		return modal;
	},
}));
vi.mock("../src/client/state.js", () => ({ state: hoisted.state }));
vi.mock("../src/client/extension-ui.js", () => ({ handleExtensionUiRequest: vi.fn() }));
vi.mock("../src/client/relay-wake-lock.js", () => ({
	createRelayWakeLock: () => hoisted.wakeLock,
}));
vi.mock("../src/client/api.js", () => ({
	transcribeAudio: (...args: unknown[]) => hoisted.transcribe(...args),
	uploadFile: (file: File, ...rest: unknown[]) => hoisted.uploadFile(file, ...rest),
}));
vi.mock("@ricky0123/vad-web", () => ({
	MicVAD: {
		new: async (options: Record<string, (...args: unknown[]) => void>) => {
			hoisted.vadOptions = options;
			return { start: async () => {}, destroy: hoisted.vadDestroy };
		},
	},
	utils: { encodeWAV: (audio: Float32Array) => audio.slice().buffer },
}));

class FakeSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	static instances: FakeSocket[] = [];
	readyState = FakeSocket.CONNECTING;
	sent: Record<string, unknown>[] = [];
	onopen: (() => void) | null = null;
	onclose: ((ev: { code: number }) => void) | null = null;
	onerror: ((ev: unknown) => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	constructor(readonly url: string) {
		FakeSocket.instances.push(this);
	}
	open() {
		if (this.readyState !== FakeSocket.CONNECTING) return;
		this.readyState = FakeSocket.OPEN;
		this.onopen?.();
	}
	send(raw: string) {
		this.sent.push(JSON.parse(raw));
	}
	msg(payload: unknown) {
		this.onmessage?.({ data: JSON.stringify(payload) });
	}
	close(code = 1000) {
		if (this.readyState === FakeSocket.CLOSED) return;
		this.readyState = FakeSocket.CLOSED;
		this.onclose?.({ code });
	}
}

interface FakeTrack {
	kind: "audio" | "video";
	enabled: boolean;
	readyState: "live" | "ended";
	stopped: boolean;
	stop: () => void;
	addEventListener: (type: string, fn: () => void) => void;
}

class FakeAudioContext {
	static instances: FakeAudioContext[] = [];
	state: "suspended" | "running" | "closed" = "running";
	currentTime = 0;
	resumeImpl?: () => Promise<void>;
	suspendImpl?: () => Promise<void>;
	constructor() {
		FakeAudioContext.instances.push(this);
	}
	async resume() {
		if (this.resumeImpl) return this.resumeImpl();
		if (this.state !== "closed") this.state = "running";
	}
	async suspend() {
		if (this.suspendImpl) return this.suspendImpl();
		if (this.state !== "closed") this.state = "suspended";
	}
	async close() {
		this.state = "closed";
	}
	addEventListener() {}
	createBuffer(_channels: number, length: number, sampleRate: number) {
		return { copyToChannel() {}, duration: length / sampleRate };
	}
	createBufferSource() {
		return {
			buffer: null,
			connect() {},
			start() {
				playedChunks++;
			},
			stop() {},
			onended: null as (() => void) | null,
		};
	}
}

let playedChunks = 0;
let tracks: FakeTrack[] = [];
let docHidden = false;
let docListeners = new Map<string, Set<(ev?: unknown) => void>>();
let winListeners = new Map<string, Set<(ev?: unknown) => void>>();
let nextResumeImpl: (() => Promise<void>) | undefined;
let permissionMode: "grant" | "deny" | "pending" = "grant";
let denyCamera = false;
let grantPendingPermission: (() => void) | undefined;

const emitTarget = (map: Map<string, Set<(ev?: unknown) => void>>, type: string, ev?: unknown) => {
	for (const fn of [...(map.get(type) ?? [])]) fn(ev);
};
const flush = async (rounds = 60) => {
	for (let i = 0; i < rounds; i++) await Promise.resolve();
};
const advanceWithPiPings = (pi: FakeSocket, totalMs: number, stepMs = 15_000) => {
	let remaining = totalMs;
	while (remaining > 0) {
		const chunk = Math.min(stepMs, remaining);
		vi.advanceTimersByTime(chunk);
		remaining -= chunk;
		if (pi.readyState === FakeSocket.OPEN) pi.msg({ type: "ping" });
	}
};

async function bootOmni(options?: {
	camera?: boolean;
	startVoice?: boolean;
	bridgeReady?: boolean;
	permission?: "grant" | "deny" | "pending";
	initialResume?: () => Promise<void>;
}) {
	permissionMode = options?.permission ?? "grant";
	nextResumeImpl = options?.initialResume;
	vi.resetModules();
	const { openOmniAssistant, isOmniOpen } = await import("../src/client/omni-assistant.js");
	openOmniAssistant();

	const pi = FakeSocket.instances[0];
	const readyMsg = { type: "ready", sessionId: "omni-work-1", isStreaming: false };
	const relay = (sock: FakeSocket, details: RelayEvent) =>
		sock.msg({
			type: "event",
			event: { type: "message_end", message: { customType: RELAY_MESSAGE, details } },
		});
	const findBtn = (label: string) =>
		hoisted.elems.find((e) => e.tag === "button" && e.textContent === label);
	const btn = (label: string) => {
		const found = findBtn(label);
		if (!found) throw new Error(`Button not found: ${label}`);
		return found;
	};
	const piSockets = () => FakeSocket.instances.filter((s) => s.url.includes("/api/chat"));
	const voiceSockets = () => FakeSocket.instances.filter((s) => s.url.includes("/omni-live/ws"));

	pi.open();
	pi.msg(readyMsg);
	pi.msg({ type: "capabilities", commands: [{ name: "relay" }] });
	relay(pi, {
		kind: "ready",
		model: "openai/work-model",
		workerModel: { provider: "openai", modelId: "work-model", thinkingLevel: "high" },
		omni: {
			system_prompt: "You are Omni.",
			tools: [{ type: "function", function: { name: "get_time" } }],
		},
	});

	if (options?.camera) {
		btn("Camera off").onclick?.();
	}
	let voice: FakeSocket | undefined;
	if (options?.startVoice !== false) {
		btn("Start voice").onclick?.();
		await flush();
		voice = voiceSockets().at(-1);
		if (voice && options?.bridgeReady !== false) {
			voice.open();
			voice.msg({ type: "ready", assistant: true, optional_video_frames: true });
		}
	}

	return {
		pi,
		voice,
		ctx: () => FakeAudioContext.instances.at(-1)!,
		isOmniOpen,
		readyMsg,
		relay,
		btn,
		findBtn,
		videoEl: () => hoisted.elems.find((e) => e.tag === "video")!,
		statusEl: () => hoisted.elems.find((e) => e.role === "status")!,
		setDenyCamera: (v: boolean) => {
			denyCamera = v;
		},
		setHidden: (hidden: boolean) => {
			docHidden = hidden;
			emitTarget(docListeners, "visibilitychange");
		},
		fireWindow: (type: string, ev?: unknown) => emitTarget(winListeners, type, ev),
		frame: (speech = false) =>
			hoisted.vadOptions?.onFrameProcessed?.(
				{ isSpeech: speech ? 0.9 : 0 },
				new Float32Array(16_000),
			),
		piSockets,
		voiceSockets,
		tracks: () => tracks,
		played: () => playedChunks,
		unitsOf: (s: FakeSocket) => s.sent.filter((m) => m.type === "unit"),
		eventsOf: (s: FakeSocket) => s.sent.filter((m) => m.type === "standalone_event"),
		toolResultsOf: (s: FakeSocket) => s.sent.filter((m) => m.type === "tool_result"),
		grantPending: () => grantPendingPermission?.(),
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-31T04:00:00.000Z"));
	hoisted.seq = 0;
	hoisted.elems = [];
	hoisted.mountedModal = null;
	hoisted.vadOptions = null;
	hoisted.vadDestroy.mockClear();
	hoisted.wakeLock.mockClear();
	hoisted.transcribe.mockReset();
	hoisted.transcribe.mockResolvedValue("transcribed display text");
	hoisted.uploadFile.mockClear();
	FakeSocket.instances = [];
	FakeAudioContext.instances = [];
	playedChunks = 0;
	tracks = [];
	docHidden = false;
	docListeners = new Map();
	winListeners = new Map();
	nextResumeImpl = undefined;
	permissionMode = "grant";
	denyCamera = false;
	grantPendingPermission = undefined;

	vi.stubGlobal("WebSocket", FakeSocket);
	vi.stubGlobal(
		"MediaRecorder",
		class FakeMediaRecorder {
			static isTypeSupported = (mime: string) => mime === "video/webm";
			state: "inactive" | "recording" = "inactive";
			mimeType: string;
			ondataavailable: ((ev: { data: Blob }) => void) | null = null;
			onstop: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(_stream: unknown, opts?: { mimeType?: string }) {
				this.mimeType = opts?.mimeType || "video/webm";
			}
			start() {
				this.state = "recording";
			}
			stop() {
				if (this.state === "inactive") return;
				this.state = "inactive";
				this.ondataavailable?.({ data: new Blob(["fake-webm-video"], { type: this.mimeType }) });
				this.onstop?.();
			}
		},
	);
	vi.stubGlobal(
		"AudioContext",
		class extends FakeAudioContext {
			constructor() {
				super();
				if (nextResumeImpl) {
					this.resumeImpl = nextResumeImpl;
					nextResumeImpl = undefined;
				}
			}
		},
	);
	vi.stubGlobal("location", { protocol: "http:", host: "acb.test" });
	vi.stubGlobal("document", {
		get hidden() {
			return docHidden;
		},
		get visibilityState() {
			return docHidden ? "hidden" : "visible";
		},
		getElementById: (id: string) =>
			id === "omni-assistant" && hoisted.mountedModal ? hoisted.mountedModal.overlay : null,
		createElement: (tag: string) => makeEl(tag),
		addEventListener: (type: string, fn: (ev?: unknown) => void) => {
			if (!docListeners.has(type)) docListeners.set(type, new Set());
			docListeners.get(type)!.add(fn);
		},
		removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
			docListeners.get(type)?.delete(fn);
		},
	});
	vi.stubGlobal("window", {
		addEventListener: (type: string, fn: (ev?: unknown) => void) => {
			if (!winListeners.has(type)) winListeners.set(type, new Set());
			winListeners.get(type)!.add(fn);
		},
		removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
			winListeners.get(type)?.delete(fn);
		},
	});
	vi.stubGlobal("navigator", {
		mediaDevices: {
			getUserMedia: async (constraints: { audio?: unknown; video?: unknown }) => {
				if (permissionMode === "deny" && constraints.audio) throw new Error("permission denied");
				if (denyCamera && constraints.video) {
					const err = new Error("Camera permission denied");
					err.name = "NotAllowedError";
					throw err;
				}
				const kind: "audio" | "video" = constraints.video ? "video" : "audio";
				const track: FakeTrack = {
					kind,
					enabled: true,
					readyState: "live",
					stopped: false,
					stop() {
						this.stopped = true;
						this.enabled = false;
						this.readyState = "ended";
					},
					addEventListener() {},
				};
				tracks.push(track);
				if (permissionMode === "pending") {
					await new Promise<void>((resolve) => {
						grantPendingPermission = resolve;
					});
				}
				return {
					getTracks: () => [track],
					getVideoTracks: () => (kind === "video" ? [track] : []),
				};
			},
		},
	});
});

afterEach(() => {
	hoisted.mountedModal?.dismiss();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("Omni Assistant lifecycle controls", () => {
	it("survives a 5-minute paused hide with 4001 before return, deduplicates reports, and cleans up on unpaused hide", async () => {
		const a = await bootOmni({ camera: true });
		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(1);

		a.btn("Pause mic").onclick?.();
		await flush();
		a.setHidden(true);
		a.pi.close(4001);
		vi.advanceTimersByTime(300_000);
		a.frame();
		expect(a.tracks().every((t) => !t.enabled)).toBe(true);
		expect(a.unitsOf(a.voice!)).toHaveLength(1);
		expect(a.voice!.readyState).toBe(FakeSocket.OPEN);

		a.setHidden(false);
		const reattached = a.piSockets().at(-1)!;
		expect(reattached).not.toBe(a.pi);
		reattached.open();
		expect(reattached.sent[0]).toMatchObject({ type: "init", sessionId: "omni-work-1" });
		reattached.msg(a.readyMsg);

		a.relay(reattached, { kind: "voice_result", report: true, id: "dup", text: "once" });
		a.relay(reattached, { kind: "voice_result", report: true, id: "dup", text: "once" });
		a.btn("Resume mic").onclick?.();
		await flush();
		expect(a.eventsOf(a.voice!).map((e) => e.content)).toEqual(["once"]);

		a.voice!.msg({ type: "audio", input_id: "u1", audio: "AAAAAA==" });
		expect(a.played()).toBe(0);
		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(2);

		a.setHidden(true);
		expect(a.tracks().every((t) => t.stopped)).toBe(true);
		expect(a.ctx().state).toBe("closed");
		expect(reattached.readyState).toBe(FakeSocket.OPEN);
	});

	it("dispatches MiniCPM tool calls directly without local STT, splits turns, and isolates Stop speaking / Stop voice", async () => {
		const a = await bootOmni();
		a.frame(false);
		a.voice!.msg({ type: "text", input_id: "u1", text: "First reply." });
		hoisted.vadOptions?.onSpeechStart?.();
		hoisted.vadOptions?.onSpeechRealStart?.();
		a.frame(true);
		hoisted.vadOptions?.onSpeechEnd?.(new Float32Array(1000));
		expect(hoisted.transcribe).not.toHaveBeenCalled();
		a.voice!.msg({ type: "text", input_id: "u2", text: "Second reply." });
		const turns = hoisted.elems
			.filter((e) => e.className === "omni-turn")
			.map((e) => e.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(""));
		expect(turns.filter((t) => t.startsWith("Omni  "))).toEqual([
			"Omni  First reply.",
			"Omni  Second reply.",
		]);
		expect(turns.some((t) => t.startsWith("You  "))).toBe(false);
		a.voice!.msg({
			type: "tool_call",
			input_id: "u2",
			tool_call_id: "tc-1",
			name: "get_time",
			arguments: { city: "Brisbane" },
		});
		expect(
			a.pi.sent.some((m) => m.type === "prompt" && String(m.text).includes("/relay omni-call")),
		).toBe(true);

		a.btn("Stop speaking").onclick?.();
		a.voice!.msg({ type: "audio", input_id: "u2", audio: "AAAAAA==" });
		expect(a.played()).toBe(0);

		a.btn("Stop voice").onclick?.();
		a.btn("Start voice").onclick?.();
		await flush();
		a.voice!.msg({ type: "audio", input_id: "u1", audio: "AAAAAA==" });
		expect(a.played()).toBe(0);
		expect(a.voiceSockets()).toHaveLength(2);
		expect(a.pi.readyState).toBe(FakeSocket.OPEN);
	});

	it("does not auto-reconnect (no ping-pong) on side-by-side 4001 while stably visible, and manual Reconnect Pi works", async () => {
		const a = await bootOmni();
		vi.advanceTimersByTime(10_000);
		a.pi.close(4001);
		vi.advanceTimersByTime(60_000);
		expect(a.piSockets()).toHaveLength(1);
		expect(a.btn("Reconnect Pi").hidden).toBe(false);
		expect(a.btn("Ask Pi").disabled).toBe(true);

		a.btn("Reconnect Pi").onclick?.();
		expect(a.piSockets()).toHaveLength(2);
		const nextPi = a.piSockets()[1];
		nextPi.open();
		expect(nextPi.sent[0]).toMatchObject({ type: "init", sessionId: "omni-work-1" });
		nextPi.msg(a.readyMsg);
		expect(a.btn("Ask Pi").disabled).toBe(false);
	});

	it("cleans up tracks and AudioContext on permission denial or Stop before permission grant", async () => {
		const denied = await bootOmni({ permission: "deny" });
		expect(denied.tracks().every((t) => t.stopped)).toBe(true);
		expect(denied.ctx().state).toBe("closed");
		hoisted.mountedModal?.dismiss();

		FakeSocket.instances = [];
		FakeAudioContext.instances = [];
		tracks = [];
		hoisted.elems = [];

		const pending = await bootOmni({ permission: "pending", bridgeReady: false });
		pending.btn("Stop voice").onclick?.();
		pending.grantPending();
		await flush();
		expect(pending.tracks().every((t) => t.stopped)).toBe(true);
		expect(pending.ctx().state).toBe("closed");
	});

	it("toggles camera on and off mid-session without restarting the MiniCPM WebSocket", async () => {
		const a = await bootOmni();
		expect(a.voice!.sent[0]).toMatchObject({ type: "start", assistant: true, input_mode: "omni" });
		expect(a.videoEl().hidden).toBe(true);
		expect(a.tracks().filter((t) => t.kind === "video")).toHaveLength(0);

		// Voice-only unit omits frame.
		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(1);
		expect(a.unitsOf(a.voice!)[0].frame).toBeUndefined();

		// Turn camera on mid-call in the same session.
		a.btn("Camera off").onclick?.();
		await flush();
		expect(a.voiceSockets()).toHaveLength(1);
		expect(a.btn("Camera on").getAttribute("aria-pressed")).toBe("true");
		expect(a.videoEl().hidden).toBe(false);
		const videoTracks = a.tracks().filter((t) => t.kind === "video");
		expect(videoTracks).toHaveLength(1);
		expect(videoTracks[0].stopped).toBe(false);
		const onNotice = a.eventsOf(a.voice!).at(-1)!;
		expect(String(onNotice.content)).toMatch(/Camera turned on/i);
		// Camera notices must not trigger Pi report ack lines.
		a.voice!.msg({ type: "event_ack", event_id: onNotice.event_id });
		expect(
			hoisted.elems.some((e) => e.textContent.includes("Update received by Omni")),
		).toBe(false);

		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(2);
		expect(a.unitsOf(a.voice!)[1].frame).toBe("/9j/stub");

		// Turn camera back off mid-call and keep talking on the same WebSocket.
		a.btn("Camera on").onclick?.();
		await flush();
		expect(a.voiceSockets()).toHaveLength(1);
		expect(a.btn("Camera off").getAttribute("aria-pressed")).toBe("false");
		expect(a.videoEl().hidden).toBe(true);
		expect(videoTracks[0].stopped).toBe(true);
		expect(String(a.eventsOf(a.voice!).at(-1)?.content)).toMatch(/Camera turned off/i);

		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(3);
		expect(a.unitsOf(a.voice!)[2].frame).toBeUndefined();
	});

	it("keeps voice running when mid-session camera permission is denied, and disables toggle if bridge lacks optional_video_frames", async () => {
		const a = await bootOmni();
		a.setDenyCamera(true);
		a.btn("Camera off").onclick?.();
		await flush();

		expect(a.voice!.readyState).toBe(FakeSocket.OPEN);
		expect(a.btn("Camera off").disabled).toBe(false);
		expect(a.videoEl().hidden).toBe(true);
		expect(hoisted.elems.some((e) => e.textContent.includes("Camera access blocked"))).toBe(true);
		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(1);
		expect(a.unitsOf(a.voice!)[0].frame).toBeUndefined();

		// Unpatched bridge reporting optional_video_frames: false disables mid-call camera toggle.
		a.btn("Stop voice").onclick?.();
		a.setDenyCamera(false);
		a.btn("Start voice").onclick?.();
		await flush();
		const oldBridge = a.voiceSockets().at(-1)!;
		oldBridge.open();
		oldBridge.msg({ type: "ready", assistant: true, optional_video_frames: false });
		expect(a.btn("Camera off").disabled).toBe(true);
	});

	it("captures photos and video clips via buttons or voice and attaches them to Pi / delegate calls", async () => {
		const a = await bootOmni();
		a.frame();

		// Voice capture="photo" while camera is off returns guidance without touching Pi.
		a.voice!.msg({
			type: "tool_call",
			input_id: "u1",
			tool_call_id: "tc-cam-off",
			name: "ask_pi",
			arguments: { message: "Read this label", capture: "photo" },
		});
		await flush();
		expect(a.toolResultsOf(a.voice!)).toHaveLength(1);
		expect(String(a.toolResultsOf(a.voice!)[0].content)).toMatch(/camera is off/i);
		expect(a.pi.sent.filter((m) => String(m.text ?? "").includes("omni-call"))).toHaveLength(0);

		// Turn camera on -> Photo and Clip buttons become visible.
		a.btn("Camera off").onclick?.();
		await flush();
		expect(a.btn("Photo").hidden).toBe(false);
		expect(a.btn("Clip").hidden).toBe(false);

		// 1. Photo button captures, uploads, stages chip, and Ask Pi submits even with empty text.
		a.btn("Photo").onclick?.();
		await flush();
		expect(hoisted.uploadFile).toHaveBeenCalledTimes(1);
		const formEl = hoisted.elems.find((e) => e.tag === "form")!;
		formEl.onsubmit?.({ preventDefault() {} });
		const textPrompt = a.pi.sent.find((m) => String(m.text ?? "").includes("/relay omni-text "));
		expect(textPrompt).toBeDefined();
		const decodedText = JSON.parse(
			Buffer.from(String(textPrompt!.text).split(" ")[3], "base64url").toString("utf8"),
		);
		expect(decodedText.attachments).toHaveLength(1);
		expect(decodedText.attachments[0]).toMatchObject({ kind: "photo", mimeType: "image/jpeg" });

		// 2. Clip button starts recording, tapping Stop clip finishes early, stages clip, and next voice delegate_task attaches it.
		a.btn("Clip").onclick?.();
		await flush();
		const stopClipBtn = hoisted.elems.find(
			(e) => e.tag === "button" && e.textContent.startsWith("Stop clip"),
		);
		expect(stopClipBtn).toBeDefined();
		stopClipBtn!.onclick?.();
		await flush();
		expect(hoisted.uploadFile).toHaveBeenCalledTimes(2);
		a.voice!.msg({
			type: "tool_call",
			input_id: "u1",
			tool_call_id: "tc-staged-clip",
			name: "delegate_task",
			arguments: { message: "Check the blinking light in this clip" },
		});
		await flush();
		const stagedCall = a.pi.sent
			.filter((m) => String(m.text ?? "").includes("/relay omni-call "))
			.at(-1)!;
		const decodedStaged = JSON.parse(
			Buffer.from(String(stagedCall.text).split(" ")[3], "base64url").toString("utf8"),
		);
		expect(decodedStaged.name).toBe("delegate_task");
		expect(decodedStaged.attachments).toHaveLength(1);
		expect(decodedStaged.attachments[0]).toMatchObject({ kind: "video", mimeType: "video/webm" });

		// 3. Voice capture="photo" snaps a fresh photo and sends it directly to Pi.
		a.voice!.msg({
			type: "tool_call",
			input_id: "u1",
			tool_call_id: "tc-voice-photo",
			name: "delegate_task",
			arguments: { message: "Look up this part number", capture: "photo" },
		});
		await flush();
		expect(hoisted.uploadFile).toHaveBeenCalledTimes(3);
		const voicePhotoCall = a.pi.sent
			.filter((m) => String(m.text ?? "").includes("/relay omni-call "))
			.at(-1)!;
		const decodedVoicePhoto = JSON.parse(
			Buffer.from(String(voicePhotoCall.text).split(" ")[3], "base64url").toString("utf8"),
		);
		expect(decodedVoicePhoto.attachments).toHaveLength(1);
		expect(decodedVoicePhoto.attachments[0]).toMatchObject({ kind: "photo" });

		// 4. Voice capture="video" immediately acknowledges recording to MiniCPM, then uploads and sends to Pi after duration.
		a.voice!.msg({
			type: "tool_call",
			input_id: "u1",
			tool_call_id: "tc-voice-video",
			name: "ask_pi",
			arguments: { message: "Diagnose the beep pattern", capture: "video", duration_seconds: 4 },
		});
		await flush();
		const videoAck = a.toolResultsOf(a.voice!).find((r) => r.tool_call_id === "tc-voice-video");
		expect(String(videoAck?.content)).toMatch(/Recording a 4-second video clip/i);
		const callsBeforeEnd = a.pi.sent.filter((m) =>
			String(m.text ?? "").includes("/relay omni-call "),
		).length;
		vi.advanceTimersByTime(4_100);
		await flush();
		expect(hoisted.uploadFile).toHaveBeenCalledTimes(4);
		const callsAfterEnd = a.pi.sent.filter((m) =>
			String(m.text ?? "").includes("/relay omni-call "),
		);
		expect(callsAfterEnd).toHaveLength(callsBeforeEnd + 1);
		const decodedVoiceVideo = JSON.parse(
			Buffer.from(String(callsAfterEnd.at(-1)!.text).split(" ")[3], "base64url").toString("utf8"),
		);
		expect(decodedVoiceVideo.attachments).toHaveLength(1);
		expect(decodedVoiceVideo.attachments[0]).toMatchObject({ kind: "video", mimeType: "video/webm" });
	});
});

describe("Omni Assistant Android reliability regressions", () => {
	it("1. hide during delayed Resume stops stream, keeps mic/camera muted, and emits no hidden units", async () => {
		const a = await bootOmni({ camera: true });
		a.btn("Pause mic").onclick?.();
		await flush();
		expect(a.tracks().every((t) => !t.enabled)).toBe(true);

		const resumeDeferred = Promise.withResolvers<void>();
		a.ctx().resumeImpl = () => resumeDeferred.promise;

		a.btn("Resume mic").onclick?.();
		// Camera must stay disabled while AudioContext.resume() is still pending.
		expect(a.tracks().every((t) => !t.enabled)).toBe(true);

		a.setHidden(true);
		resumeDeferred.resolve();
		await flush();
		a.frame();

		expect(a.tracks().every((t) => t.stopped && !t.enabled)).toBe(true);
		expect(a.ctx().state).toBe("closed");
		expect(a.unitsOf(a.voice!)).toHaveLength(0);
		expect(a.statusEl().textContent).not.toMatch(/Listening/i);
	});

	it("1b. hide immediately after tapping Pause mic (before suspend resolves) preserves muted stream and resumes cleanly", async () => {
		const a = await bootOmni({ camera: true });
		const context = a.ctx();
		const suspendDeferred = Promise.withResolvers<void>();
		context.suspendImpl = () => suspendDeferred.promise;

		a.btn("Pause mic").onclick?.();
		expect(a.tracks().every((t) => !t.enabled && !t.stopped)).toBe(true);

		// Fast Android app-switch before AudioContext.suspend() resolves.
		a.setHidden(true);
		a.frame();
		expect(a.voice!.readyState).toBe(FakeSocket.OPEN);
		expect(a.unitsOf(a.voice!)).toHaveLength(0);
		expect(a.tracks().every((t) => !t.enabled && !t.stopped)).toBe(true);
		a.relay(a.pi, {
			kind: "voice_result",
			report: true,
			id: "fast-hide",
			text: "queued-while-pausing",
		});

		// Suspend resolves while still hidden.
		context.state = "suspended";
		suspendDeferred.resolve();
		await flush();
		a.frame();
		expect(a.voice!.readyState).toBe(FakeSocket.OPEN);
		expect(a.unitsOf(a.voice!)).toHaveLength(0);
		expect(a.eventsOf(a.voice!)).toHaveLength(0);
		expect(a.tracks().every((t) => !t.enabled && !t.stopped)).toBe(true);
		expect(a.btn("Resume mic").disabled).toBe(false);

		// Return to foreground and resume.
		a.setHidden(false);
		a.btn("Resume mic").onclick?.();
		await flush();
		expect(a.tracks().every((t) => t.enabled && !t.stopped)).toBe(true);
		expect(context.state).toBe("running");
		expect(a.statusEl().textContent).toBe("Listening");
		expect(a.eventsOf(a.voice!).map((e) => e.content)).toEqual(["queued-while-pausing"]);
		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(1);
	});

	it("2a. stuck AudioContext.resume during Resume times out cleanly, stops tracks, and ignores late completion", async () => {
		const a = await bootOmni({ camera: true });
		a.btn("Pause mic").onclick?.();
		await flush();

		const stuckResume = Promise.withResolvers<void>();
		a.ctx().resumeImpl = () => stuckResume.promise;

		a.btn("Resume mic").onclick?.();
		vi.advanceTimersByTime(10_000);
		await flush();

		expect(a.tracks().every((t) => t.stopped && !t.enabled)).toBe(true);
		expect(a.ctx().state).toBe("closed");
		expect(a.btn("Start voice").disabled).toBe(false);
		expect(a.findBtn("Resume mic")).toBeUndefined();

		stuckResume.resolve();
		await flush();
		a.frame();
		expect(a.unitsOf(a.voice!)).toHaveLength(0);
		expect(a.tracks().every((t) => t.stopped)).toBe(true);
	});

	it("2b. stuck AudioContext.suspend during Pause times out cleanly instead of wedging Pause", async () => {
		const a = await bootOmni({ camera: true });
		const stuckSuspend = Promise.withResolvers<void>();
		a.ctx().suspendImpl = () => stuckSuspend.promise;

		a.btn("Pause mic").onclick?.();
		vi.advanceTimersByTime(10_000);
		await flush();

		expect(a.tracks().every((t) => t.stopped && !t.enabled)).toBe(true);
		expect(a.ctx().state).toBe("closed");
		expect(a.btn("Start voice").disabled).toBe(false);

		stuckSuspend.resolve();
		await flush();
		expect(a.tracks().every((t) => t.stopped)).toBe(true);
	});

	it("2c. stuck initial AudioContext.resume on Start voice times out cleanly and allows retry", async () => {
		const stuckInitial = Promise.withResolvers<void>();
		const a = await bootOmni({
			camera: true,
			bridgeReady: false,
			initialResume: () => stuckInitial.promise,
		});

		vi.advanceTimersByTime(10_000);
		await flush();

		expect(a.ctx().state).toBe("closed");
		expect(a.btn("Start voice").disabled).toBe(false);

		stuckInitial.resolve();
		await flush();
		expect(a.voiceSockets()).toHaveLength(0);
		expect(a.tracks()).toHaveLength(0);
	});

	it("keeps the initial Pi handshake deadline through an app switch before ready", async () => {
		vi.resetModules();
		const { openOmniAssistant } = await import("../src/client/omni-assistant.js");
		openOmniAssistant();
		const pi = FakeSocket.instances[0];
		pi.open();
		vi.advanceTimersByTime(5_000);
		docHidden = true;
		emitTarget(docListeners, "visibilitychange");
		vi.advanceTimersByTime(1_000);
		docHidden = false;
		emitTarget(docListeners, "visibilitychange");
		expect(pi.readyState).toBe(FakeSocket.OPEN);
		vi.advanceTimersByTime(15_000);
		expect(pi.readyState).toBe(FakeSocket.CLOSED);
		expect(hoisted.elems.find((e) => e.role === "status")?.textContent).toMatch(/timed out.*reopen/i);
		expect(FakeSocket.instances).toHaveLength(1);
	});

	it("3a. Pi socket reaching OPEN without ready times out instead of wedging Reconnect Pi", async () => {
		const a = await bootOmni();
		a.pi.close(1006);
		vi.advanceTimersByTime(1_100);
		const hungPi = a.piSockets()[1];
		expect(hungPi).toBeDefined();

		hungPi.open();
		expect(hungPi.sent[0]).toMatchObject({ type: "init", sessionId: "omni-work-1" });

		vi.advanceTimersByTime(15_000);
		expect(hungPi.readyState).toBe(FakeSocket.CLOSED);
		const reconnectBtn = a.findBtn("Reconnect Pi") ?? a.findBtn("Reconnecting Pi…");
		expect(reconnectBtn).toBeDefined();
		expect(reconnectBtn!.hidden).toBe(false);
		expect(a.piSockets().length).toBeGreaterThanOrEqual(3);
	});

	it("3b. silent half-open foreground Pi socket is detected by stale watchdog and reconnects", async () => {
		const a = await bootOmni();
		vi.advanceTimersByTime(60_000);

		expect(a.pi.readyState).toBe(FakeSocket.CLOSED);
		expect(a.btn("Ask Pi").disabled).toBe(true);
		expect(a.piSockets().length).toBeGreaterThanOrEqual(2);
	});

	it("3c. silent half-open Voice bridge (unacknowledged units) stops voice visibly while leaving Pi attached", async () => {
		const a = await bootOmni();
		for (let i = 0; i < 35; i++) {
			a.frame();
			vi.advanceTimersByTime(1_000);
			if (i % 15 === 14) a.pi.msg({ type: "ping" });
		}

		expect(a.voice!.readyState).toBe(FakeSocket.CLOSED);
		expect(a.tracks().every((t) => t.stopped)).toBe(true);
		expect(a.btn("Start voice").disabled).toBe(false);
		expect(a.pi.readyState).toBe(FakeSocket.OPEN);
	});

	it("3d. Voice bridge distinguishes silent open timeout from healthy 120s+90s Server4 cold boot", async () => {
		// Case 1: OPEN socket with zero response to start times out cleanly (~20s).
		const silent = await bootOmni({ bridgeReady: false });
		silent.voice!.open();
		expect(silent.voice!.sent[0]).toMatchObject({ type: "start", assistant: true });
		advanceWithPiPings(silent.pi, 25_000);
		expect(silent.voice!.readyState).toBe(FakeSocket.CLOSED);
		expect(silent.tracks().every((t) => t.stopped)).toBe(true);
		expect(silent.btn("Start voice").disabled).toBe(false);
		expect(silent.pi.readyState).toBe(FakeSocket.OPEN);

		// Case 2: Release an idle Live camera profile, then cold boot (120s start + 90s init).
		silent.btn("Start voice").onclick?.();
		await flush();
		const cold = silent.voiceSockets().at(-1)!;
		cold.open();
		cold.msg({ type: "status", message: "Checking the Server4 voice slot…" });
		advanceWithPiPings(silent.pi, 30_000);
		expect(cold.readyState).toBe(FakeSocket.OPEN);
		cold.msg({ type: "status", message: "Starting MiniCPM-o on Server4 (22 RAM layers)…" });
		advanceWithPiPings(silent.pi, 120_000);
		expect(cold.readyState).toBe(FakeSocket.OPEN);

		cold.msg({ type: "status", message: "Opening private tunnel to Server4…" });
		advanceWithPiPings(silent.pi, 2_000);
		cold.msg({ type: "status", message: "Initializing session…" });
		advanceWithPiPings(silent.pi, 90_000);
		expect(cold.readyState).toBe(FakeSocket.OPEN);

		cold.msg({ type: "ready", assistant: true });
		expect(silent.statusEl().textContent).toBe("Listening");
		expect(cold.readyState).toBe(FakeSocket.OPEN);

		// Case 3: Bridge emits initial status then hangs forever (>135s) — times out cleanly.
		silent.btn("Stop voice").onclick?.();
		silent.btn("Start voice").onclick?.();
		await flush();
		const hungBoot = silent.voiceSockets().at(-1)!;
		hungBoot.open();
		hungBoot.msg({ type: "status", message: "Starting MiniCPM-o on Server4 (22 RAM layers)…" });
		advanceWithPiPings(silent.pi, 145_000);
		expect(hungBoot.readyState).toBe(FakeSocket.CLOSED);
		expect(silent.btn("Start voice").disabled).toBe(false);
		expect(silent.pi.readyState).toBe(FakeSocket.OPEN);
	});

	it("3e. resume onto a dead OPEN voice socket detects stalled stream without killing a healthy 5-minute pause", async () => {
		const a = await bootOmni();
		a.btn("Pause mic").onclick?.();
		await flush();

		advanceWithPiPings(a.pi, 300_000);
		expect(a.voice!.readyState).toBe(FakeSocket.OPEN);

		a.btn("Resume mic").onclick?.();
		await flush();
		for (let i = 0; i < 35; i++) {
			a.frame();
			vi.advanceTimersByTime(1_000);
			if (i % 15 === 14) a.pi.msg({ type: "ping" });
		}

		expect(a.voice!.readyState).toBe(FakeSocket.CLOSED);
		expect(a.tracks().every((t) => t.stopped)).toBe(true);
		expect(a.btn("Start voice").disabled).toBe(false);
		expect(a.pi.readyState).toBe(FakeSocket.OPEN);
	});

	it("4a. deferred Pi 4001 right after foreground return triggers one catch-up reattach without ping-pong", async () => {
		const a = await bootOmni();
		a.btn("Pause mic").onclick?.();
		await flush();
		a.setHidden(true);
		vi.advanceTimersByTime(300_000);

		a.setHidden(false);
		vi.advanceTimersByTime(100);
		a.pi.close(4001);
		vi.advanceTimersByTime(2_000);

		expect(a.piSockets()).toHaveLength(2);
		const reattached = a.piSockets()[1];
		reattached.open();
		expect(reattached.sent[0]).toMatchObject({ type: "init", sessionId: "omni-work-1" });
		reattached.msg(a.readyMsg);

		// A second immediate 4001 while visible must NOT loop/ping-pong.
		reattached.close(4001);
		vi.advanceTimersByTime(10_000);
		expect(a.piSockets()).toHaveLength(2);
		expect(a.btn("Reconnect Pi").hidden).toBe(false);
	});

	it("4b. late tool_call while hidden after Pi 4001 must not reconnect Pi or displace Work chat", async () => {
		const a = await bootOmni();
		a.frame();
		a.btn("Pause mic").onclick?.();
		await flush();
		a.setHidden(true);
		a.pi.close(4001);

		a.voice!.msg({
			type: "tool_call",
			input_id: "u1",
			tool_call_id: "late-tc",
			name: "get_time",
			arguments: { city: "Brisbane" },
		});

		expect(a.piSockets()).toHaveLength(1);
		expect(a.toolResultsOf(a.voice!)).toHaveLength(1);
	});

	it("5. persisted pagehide followed by pageshow restores usable Pi state without auto-starting the mic", async () => {
		const a = await bootOmni();
		a.fireWindow("pagehide", { persisted: true });
		expect(a.tracks().every((t) => t.stopped)).toBe(true);
		expect(a.ctx().state).toBe("closed");

		a.fireWindow("pageshow", { persisted: true });
		await flush();

		expect(a.voiceSockets()).toHaveLength(1); // No auto-restarted voice connection.
		expect(a.isOmniOpen()).toBe(true);
		expect(a.piSockets()).toHaveLength(2);
		const restoredPi = a.piSockets()[1];
		restoredPi.open();
		expect(restoredPi.sent[0]).toMatchObject({ type: "init", sessionId: "omni-work-1" });
		restoredPi.msg(a.readyMsg);
		expect(a.btn("Start voice").disabled).toBe(false);
		expect(a.btn("Ask Pi").disabled).toBe(false);

		// Non-persisted pagehide shuts down permanently.
		a.fireWindow("pagehide", { persisted: false });
		expect(a.btn("Start voice").disabled).toBe(true);
	});

	it("6. >8 paused reports plus replay duplicates deliver every update once, and huge bursts report omissions explicitly", async () => {
		const a = await bootOmni();
		a.btn("Pause mic").onclick?.();
		await flush();

		for (let i = 0; i < 10; i++) {
			const n = i % 9;
			a.relay(a.pi, { kind: "voice_result", report: true, id: `r-${n}`, text: `update${n}` });
		}

		a.btn("Resume mic").onclick?.();
		await flush();
		expect(a.eventsOf(a.voice!).map((e) => String(e.content))).toEqual([
			"update0",
			"update1",
			"update2",
			"update3",
			"update4",
			"update5",
			"update6",
			"update7",
			"update8",
		]);

		// Huge burst (>64) accounts for omitted updates explicitly instead of silent drop.
		a.btn("Pause mic").onclick?.();
		await flush();
		for (let i = 0; i < 66; i++) {
			a.relay(a.pi, { kind: "voice_result", report: true, id: `burst-${i}`, text: `b-${i}` });
		}
		a.btn("Resume mic").onclick?.();
		await flush();
		const burstEvents = a
			.eventsOf(a.voice!)
			.slice(9)
			.map((e) => String(e.content));
		expect(burstEvents[0]).toContain("2 earlier updates omitted while paused");
		expect(burstEvents).toHaveLength(65);
		expect(burstEvents.at(-1)).toBe("b-65");
	});
});
