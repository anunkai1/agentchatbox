/**
 * Regression suite for OmniVoice playback smoothness (adaptive playout cushion,
 * boundary de-clicking, soft ducking) and echo-resistant barge-in in OmniStream.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OmniSpeaker, u8ToB64 } from "../src/client/omni-media.js";

const hoisted = vi.hoisted(() => ({
	vadOptions: null as Record<string, (...args: unknown[]) => void> | null,
	vadDestroy: vi.fn(async () => {}),
	wakeLock: vi.fn(),
}));

vi.mock("../src/client/relay-wake-lock.js", () => ({
	createRelayWakeLock: () => hoisted.wakeLock,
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

function pcmB64(samples: number[]): string {
	const f32 = Float32Array.from(samples);
	return u8ToB64(new Uint8Array(f32.buffer));
}

function constantChunkB64(value: number, length = 24_000): string {
	const f32 = new Float32Array(length);
	f32.fill(value);
	return u8ToB64(new Uint8Array(f32.buffer));
}

function speechFrame(amplitude: number, length = 512): Float32Array {
	const f32 = new Float32Array(length);
	f32.fill(amplitude);
	return f32;
}

class MockGainParam {
	value = 1;
	targets: Array<{ target: number; startTime: number; tc: number }> = [];
	ramps: Array<{ value: number; endTime: number }> = [];
	cancelScheduledValues() {}
	setValueAtTime(v: number) {
		this.value = v;
	}
	setTargetAtTime(target: number, startTime: number, tc: number) {
		this.value = target;
		this.targets.push({ target, startTime, tc });
	}
	linearRampToValueAtTime(value: number, endTime: number) {
		this.ramps.push({ value, endTime });
	}
}

class MockAudioContext {
	state: "running" | "suspended" | "closed" = "running";
	currentTime = 0;
	destination = { kind: "destination" };
	scheduled: Array<{
		startAt: number;
		duration: number;
		samples: Float32Array;
		stoppedAt?: number;
		stopped: boolean;
		onended: (() => void) | null;
	}> = [];
	gains: Array<{ gain: MockGainParam; disconnected: boolean }> = [];

	async resume() {
		if (this.state !== "closed") this.state = "running";
	}
	async suspend() {
		if (this.state !== "closed") this.state = "suspended";
	}
	async close() {
		this.state = "closed";
	}
	addEventListener() {}
	createGain() {
		const node = {
			gain: new MockGainParam(),
			disconnected: false,
			connect() {},
			disconnect() {
				this.disconnected = true;
			},
		};
		this.gains.push(node);
		return node;
	}
	createBuffer(_channels: number, length: number, sampleRate: number) {
		const data = new Float32Array(length);
		return {
			duration: length / sampleRate,
			_data: data,
			copyToChannel(src: Float32Array) {
				data.set(src);
			},
		};
	}
	createBufferSource() {
		const rec = {
			startAt: -1,
			duration: 0,
			samples: new Float32Array(0),
			stoppedAt: undefined as number | undefined,
			stopped: false,
			onended: null as (() => void) | null,
		};
		const ctx = this;
		return {
			buffer: null as { duration: number; _data: Float32Array } | null,
			connect() {},
			disconnect() {},
			set onended(fn: (() => void) | null) {
				rec.onended = fn;
			},
			get onended() {
				return rec.onended;
			},
			start(when = 0) {
				rec.startAt = when;
				rec.duration = this.buffer?.duration ?? 0;
				rec.samples = this.buffer?._data.slice() ?? new Float32Array(0);
				ctx.scheduled.push(rec);
			},
			stop(when?: number) {
				rec.stopped = true;
				rec.stoppedAt = when;
			},
		};
	}
}

describe("OmniSpeaker adaptive playout & de-clicking", () => {
	it("absorbs moderate arrival jitter without underruns and adapts cushion when a chunk stalls", () => {
		const ctx = new MockAudioContext();
		const speaker = new OmniSpeaker();
		const audioCtx = ctx as unknown as AudioContext;

		// Turn starts at t=1.0 -> scheduled with 250ms initial cushion at 1.25..2.25.
		ctx.currentTime = 1.0;
		speaker.play(audioCtx, constantChunkB64(0.5));
		expect(ctx.scheduled[0].startAt).toBeCloseTo(1.25, 3);
		expect(speaker.stats(audioCtx).underruns).toBe(0);
		// Attack fades in from 0 so starting from silence never clicks.
		expect(ctx.scheduled[0].samples[0]).toBe(0);
		expect(ctx.scheduled[0].samples[200]).toBeCloseTo(0.5, 4);

		// Chunk 2 arrives 180ms late (at t=2.18, headroom=70ms) -> still seamless, no underrun!
		ctx.currentTime = 2.18;
		speaker.play(audioCtx, constantChunkB64(0.5));
		expect(ctx.scheduled[1].startAt).toBeCloseTo(2.25, 3);
		expect(speaker.stats(audioCtx).underruns).toBe(0);
		// Continuous waveform (step = 0) is left untouched (no dip or comb-filtering).
		expect(ctx.scheduled[1].samples[0]).toBeCloseTo(0.5, 4);

		// Chunk 3 arrives with a waveform step discontinuity (0.5 -> -0.5) -> smoothly de-clicked.
		ctx.currentTime = 3.0;
		speaker.play(audioCtx, constantChunkB64(-0.5));
		expect(ctx.scheduled[2].startAt).toBeCloseTo(3.25, 3);
		expect(ctx.scheduled[2].samples[0]).toBeCloseTo(0.5, 3);
		expect(ctx.scheduled[2].samples[200]).toBeCloseTo(-0.5, 3);

		// Chunk 4 stalls badly (arrives 450ms after chunk 3 ended at 4.25 -> t=4.70):
		// underrun detected, cushion widens (min(750ms, max(400ms, 600ms)) = 600ms).
		ctx.currentTime = 4.7;
		speaker.play(audioCtx, constantChunkB64(0.25));
		expect(speaker.stats(audioCtx).underruns).toBe(1);
		expect(speaker.stats(audioCtx).targetLeadMs).toBeGreaterThanOrEqual(400);
		expect(speaker.stats(audioCtx).targetLeadMs).toBeLessThanOrEqual(750);
		expect(ctx.scheduled[3].startAt).toBeCloseTo(
			4.7 + speaker.stats(audioCtx).targetLeadMs / 1000,
			3,
		);
		// Post-underrun attack also ramps in cleanly from 0.
		expect(ctx.scheduled[3].samples[0]).toBe(0);

		// Normal silence between turns (>2.5s after previous end) is NOT an underrun and decays cushion.
		const widenedLead = speaker.stats(audioCtx).targetLeadMs;
		ctx.currentTime = 12.0;
		speaker.play(audioCtx, constantChunkB64(0.1));
		expect(speaker.stats(audioCtx).underruns).toBe(1);
		expect(speaker.stats(audioCtx).targetLeadMs).toBeLessThan(widenedLead);
	});

	it("tracks speaking state with echo tail, ducks gently, and fades out on stop", () => {
		const ctx = new MockAudioContext();
		const speaker = new OmniSpeaker();
		const audioCtx = ctx as unknown as AudioContext;

		expect(speaker.isSpeaking(audioCtx)).toBe(false);
		ctx.currentTime = 0;
		speaker.play(audioCtx, constantChunkB64(0.2, 24_000)); // plays 0.25..1.25
		expect(speaker.isSpeaking(audioCtx)).toBe(true);
		ctx.currentTime = 1.4; // within 350ms acoustic echo tail
		expect(speaker.isSpeaking(audioCtx)).toBe(true);
		ctx.currentTime = 1.7; // past tail
		expect(speaker.isSpeaking(audioCtx)).toBe(false);

		// Soft ducking and clean gain fade-out on stop.
		ctx.currentTime = 2.0;
		speaker.play(audioCtx, pcmB64([0.2, 0.2, 0.2, 0.2]), 24_000);
		speaker.setDucked(audioCtx, true);
		expect(ctx.gains[0].gain.targets.at(-1)?.target).toBeLessThan(0.5);
		speaker.setDucked(audioCtx, false);
		expect(ctx.gains[0].gain.targets.at(-1)?.target).toBe(1);

		speaker.stop();
		expect(speaker.isSpeaking(audioCtx)).toBe(false);
		expect(ctx.gains[0].gain.ramps.at(-1)?.value).toBe(0);
		expect(ctx.scheduled.at(-1)?.stopped).toBe(true);
	});
});

class FakeSocket {
	static OPEN = 1;
	static CLOSED = 3;
	static last: FakeSocket | null = null;
	readyState = 0;
	sent: Record<string, unknown>[] = [];
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	constructor(readonly url: string) {
		FakeSocket.last = this;
	}
	open() {
		this.readyState = FakeSocket.OPEN;
		this.onopen?.();
	}
	send(raw: string) {
		this.sent.push(JSON.parse(raw));
	}
	msg(payload: unknown) {
		this.onmessage?.({ data: JSON.stringify(payload) });
	}
	close() {
		this.readyState = FakeSocket.CLOSED;
	}
}

describe("OmniStream echo-resistant barge-in", () => {
	let audioCtx: MockAudioContext;

	beforeEach(() => {
		vi.useFakeTimers();
		hoisted.vadOptions = null;
		FakeSocket.last = null;
		audioCtx = new MockAudioContext();
		vi.stubGlobal("WebSocket", FakeSocket);
		vi.stubGlobal(
			"AudioContext",
			class extends MockAudioContext {
				constructor() {
					super();
					audioCtx = this;
				}
			},
		);
		vi.stubGlobal("location", { protocol: "http:", host: "acb.test" });
		vi.stubGlobal("document", {
			hidden: false,
			createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => "" }),
		});
		vi.stubGlobal("navigator", {
			mediaDevices: {
				getUserMedia: async () => ({
					getTracks: () => [
						{ enabled: true, readyState: "live", stop() {}, addEventListener() {} },
					],
					getVideoTracks: () => [],
				}),
			},
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	async function startStream() {
		const { startOmniStream } = await import("../src/client/omni-stream.js");
		const statuses: string[] = [];
		const texts: string[] = [];
		let turns = 0;
		const stream = startOmniStream(
			{ system_prompt: "Omni", tools: [] },
			{} as HTMLVideoElement,
			false,
			{
				status: (text) => statuses.push(text),
				lag: () => {},
				line: () => ({}) as HTMLElement,
				delta: (text) => texts.push(text),
				turn: () => {
					turns++;
				},
				request: () => {},
				ended: () => {},
			},
		);
		for (let i = 0; i < 40; i++) await Promise.resolve();
		const ws = FakeSocket.last!;
		ws.open();
		ws.msg({ type: "ready", assistant: true });
		return {
			stream,
			ws,
			statuses,
			texts,
			turns: () => turns,
			sendFrame: (prob: number, amplitude: number, samples = 512) => {
				hoisted.vadOptions?.onFrameProcessed?.({ isSpeech: prob }, speechFrame(amplitude, samples));
			},
		};
	}

	it("ignores brief echo/cough bursts while Omni is speaking instead of cutting off mid-word", async () => {
		const s = await startStream();
		// Send 1 full second unit (u1) and receive Omni's first audio chunk.
		s.sendFrame(0, 0, 16_000);
		s.ws.msg({ type: "audio", input_id: "u1", audio: constantChunkB64(0.2, 24_000) });
		s.ws.msg({ type: "text", input_id: "u1", text: "Hello there" });
		expect(audioCtx.scheduled).toHaveLength(1);

		// Simulate echo/cough: Silero triggers onSpeechRealStart after ~192ms of moderate prob (0.7)
		// or brief 160ms loud burst, then ends 500ms later.
		hoisted.vadOptions?.onSpeechStart?.();
		for (let i = 0; i < 5; i++) s.sendFrame(0.72, 0.05, 512); // 160ms < 380ms and prob < 0.8
		hoisted.vadOptions?.onSpeechRealStart?.();
		for (let i = 0; i < 10; i++) s.sendFrame(0.1, 0.002, 512);
		hoisted.vadOptions?.onSpeechEnd?.(new Float32Array(512));

		// Omni must NOT have stopped, turned, or dropped the next chunk (u2)!
		expect(audioCtx.scheduled[0].stopped).toBe(false);
		expect(s.turns()).toBe(0);
		expect(s.statuses).not.toContain("Hearing you…");

		s.sendFrame(0, 0, 16_000); // sends u2
		s.ws.msg({ type: "audio", input_id: "u2", audio: constantChunkB64(0.2, 24_000) });
		s.ws.msg({ type: "text", input_id: "u2", text: " still talking." });
		expect(audioCtx.scheduled).toHaveLength(2);
		expect(s.texts).toEqual(["Hello there", " still talking."]);

		s.stream.stop();
	});

	it("ducks softly on tentative barge-in and stops playback once sustained human speech confirms", async () => {
		const s = await startStream();
		s.sendFrame(0, 0, 16_000); // u1
		s.ws.msg({ type: "audio", input_id: "u1", audio: constantChunkB64(0.2, 24_000) });
		expect(audioCtx.scheduled).toHaveLength(1);

		// 6 frames = 192ms of strong human speech -> ducks softly without stopping yet.
		hoisted.vadOptions?.onSpeechStart?.();
		for (let i = 0; i < 6; i++) s.sendFrame(0.92, 0.08, 512);
		hoisted.vadOptions?.onSpeechRealStart?.();
		expect(audioCtx.gains[0].gain.targets.at(-1)?.target).toBeLessThan(0.5);
		expect(audioCtx.scheduled[0].stopped).toBe(false);

		// 7 more frames (total 416ms >= 380ms) -> confirmed barge-in!
		for (let i = 0; i < 7; i++) s.sendFrame(0.92, 0.08, 512);
		expect(audioCtx.scheduled[0].stopped).toBe(true);
		expect(s.statuses).toContain("Hearing you…");

		// Stale audio from u1 arriving during user speech is dropped.
		s.ws.msg({ type: "audio", input_id: "u1", audio: constantChunkB64(0.2, 24_000) });
		expect(audioCtx.scheduled).toHaveLength(1);

		// Finish unit u2 cleanly (13*512 = 6656 samples already buffered; 9344 completes u2).
		s.sendFrame(0.9, 0.08, 16_000 - 13 * 512); // sends u2 with lastSpeech = 2
		// A weak trailing breath frame (prob 0.55 < 0.65) in u3 must not bump lastSpeech past u2.
		s.sendFrame(0.55, 0.02, 512);
		hoisted.vadOptions?.onSpeechEnd?.(new Float32Array(512));
		s.ws.msg({ type: "audio", input_id: "u2", audio: constantChunkB64(0.2, 24_000) });
		expect(audioCtx.scheduled).toHaveLength(2);

		s.stream.stop();
	});

	it("recovers via silence failsafe if VAD misses onSpeechEnd after confirmed barge-in", async () => {
		const s = await startStream();
		s.sendFrame(0, 0, 16_000); // u1
		s.ws.msg({ type: "audio", input_id: "u1", audio: constantChunkB64(0.2, 24_000) });

		// Trigger confirmed barge-in (416ms strong speech).
		for (let i = 0; i < 13; i++) s.sendFrame(0.95, 0.1, 512);
		expect(audioCtx.scheduled[0].stopped).toBe(true);

		// Send >= 900ms of silence without calling onSpeechEnd.
		s.sendFrame(0.05, 0.001, 16_000); // 1000ms silence -> triggers failsafe endUserTurn()
		expect(s.statuses.at(-1)).toBe("Listening");

		// Omni's reply on u2 plays cleanly instead of staying permanently muted.
		s.ws.msg({ type: "audio", input_id: "u2", audio: constantChunkB64(0.2, 24_000) });
		expect(audioCtx.scheduled).toHaveLength(2);

		s.stream.stop();
	});
});
