import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AlignedTtsFrames,
	completedAlignedWords,
	createZonosSpeaker,
	formatPlayedHistory,
	hasReliableAlignedWords,
	validateSynthesisAlignment,
} from "../src/client/aligned-tts.js";
import { type PcmPlayedReport, PlayedAudioClock } from "../src/client/pcm-tts.js";
import { ZONOS3_ALIGNMENT, ZONOS3_SAMPLE_RATE } from "../src/shared/tts-alignment.js";

// Sample timings at 44.1 kHz (ZONOS3-Mini PCM16 stream), never estimated in the client.
const RATE = ZONOS3_SAMPLE_RATE;
const metadata = {
	alignment: ZONOS3_ALIGNMENT,
	sampleRate: RATE,
	submittedText: "Hello world.",
	text: "Hello world.",
	startSample: 0,
	endSample: 66150, // 1.50 s
	alignmentComplete: true,
	unalignedTokens: [],
	words: [
		{ text: "Hello", whitespace: " ", startSample: 13230, endSample: 26460 }, // 0.30–0.60 s
		{ text: "world", whitespace: "", startSample: 26460, endSample: 52920 }, // 0.60–1.20 s
		{ text: ".", whitespace: "", startSample: 52920, endSample: 61740 }, // 1.20–1.40 s
	],
};
const bracketMetadata = {
	...metadata,
	submittedText: "[code block]",
	text: "[code block]",
	words: [
		{ text: "[code", whitespace: " ", startSample: 13230, endSample: 26460 },
		{ text: "block", whitespace: "", startSample: 26460, endSample: 61740 },
	],
};
const priceMetadata = {
	...metadata,
	submittedText: "It costs $5.00.",
	text: "It costs $5.00.",
	endSample: 88200, // 2.00 s
	words: [
		{ text: "It", whitespace: " ", startSample: 8820, endSample: 17640 },
		{ text: "costs", whitespace: " ", startSample: 17640, endSample: 35280 },
		{ text: "5.00", whitespace: "", startSample: 35280, endSample: 70560 },
		{ text: ".", whitespace: "", startSample: 70560, endSample: 83790 },
	],
};
function pcm16(samples = 66150): Uint8Array {
	return new Uint8Array(samples * 2);
}
function frame(type: number, payload = new Uint8Array()): Uint8Array {
	const bytes = new Uint8Array(5 + payload.length);
	bytes[0] = type;
	new DataView(bytes.buffer).setUint32(1, payload.length, true);
	bytes.set(payload, 5);
	return bytes;
}
function meta(value: unknown = metadata): Uint8Array {
	return frame(2, new TextEncoder().encode(JSON.stringify(value)));
}
function zonosResponse(parts = [meta(), frame(1, pcm16()), frame(0)]): Response {
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const part of parts) {
					// Split both frame headers and payloads over unrelated network reads.
					for (const piece of [part.slice(0, 3), part.slice(3, 9), part.slice(9)])
						if (piece.length) controller.enqueue(piece);
				}
				controller.close();
			},
		}),
		{ headers: { "X-Zonos-Alignment": ZONOS3_ALIGNMENT } },
	);
}
class AudioNode {
	buffer: { duration: number } | null = null;
	onended: (() => void) | null = null;
	startedAt = 0;
	stopped = false;
	connect() {}
	disconnect() {}
	start(at: number) {
		this.startedAt = at;
	}
	stop() {
		this.stopped = true;
	}
}
class AudioContext {
	static instances: AudioContext[] = [];
	currentTime = 1;
	outputStampTime = 1;
	state = "running";
	baseLatency = 0;
	destination = {};
	nodes: AudioNode[] = [];
	createdRates: number[] = [];
	constructor() {
		AudioContext.instances.push(this);
	}
	getOutputTimestamp() {
		return { performanceTime: 100, contextTime: this.outputStampTime };
	}
	createBuffer(_channels: number, length: number, rate: number) {
		this.createdRates.push(rate);
		return { duration: length / rate, copyToChannel() {} };
	}
	createBufferSource() {
		const node = new AudioNode();
		this.nodes.push(node);
		return node;
	}
	async suspend() {
		this.state = "suspended";
	}
	async resume() {
		this.state = "running";
	}
	async close() {}
}
class NoServer4Socket {
	static OPEN = 1;
	constructor() {
		throw new Error("Aligned TTS must not contact Server4");
	}
}

function harness() {
	const reports: PcmPlayedReport[] = [];
	const error = vi.fn();
	const speaker = createZonosSpeaker({
		onStatus: vi.fn(),
		onPlaying: vi.fn(),
		onIdle: vi.fn(),
		onError: error,
	});
	const begin = (text = "Hello world.") => {
		speaker.beginUtterance("turn-one", 0, (report) => reports.push(report));
		speaker.enqueueSegment(text);
		speaker.finishUtterance();
	};
	return { speaker, reports, error, begin, clock: () => AudioContext.instances[0] };
}

describe("ZONOS3-Mini aligned TTS transport and shared playback clock", () => {
	beforeEach(() => {
		AudioContext.instances = [];
		vi.stubGlobal("AudioContext", AudioContext);
		vi.stubGlobal("WebSocket", NoServer4Socket);
		vi.stubGlobal("navigator", {});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("parses negotiated metadata/PCM16 into the shared player and retains only completed words", async () => {
		const fetch = vi.fn(async () => zonosResponse());
		vi.stubGlobal("fetch", fetch);
		const h = harness();
		const rendered = "Hello world.";
		h.begin(rendered);
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(1));
		expect(fetch.mock.calls[0]).toMatchObject([
			"/api/tts/zonos-relay-stream",
			{
				headers: { "X-Zonos-Alignment": ZONOS3_ALIGNMENT },
				body: JSON.stringify({ text: rendered, speed: 1 }),
			},
		]);
		const ctx = h.clock();
		expect(ctx.createdRates).toContain(RATE);
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 0.9;
		h.speaker.stop(true);
		expect(h.reports[0]).toMatchObject({
			playedMs: 900,
			text: "Hello",
			complete: false,
			uncertain: false,
			submittedTexts: [rendered],
			alignment: ZONOS3_ALIGNMENT,
		});
		expect(ctx.nodes).toHaveLength(2);
		expect(ctx.nodes[1].buffer?.duration).toBe(0.03); // Same playback-gated tick.
		expect(formatPlayedHistory(h.reports[0])).toContain("Pronunciation not verified");
		h.speaker.close();
	});

	it("never rounds a partially played word up, including exact sample boundaries and gaps", () => {
		const clock = new PlayedAudioClock();
		clock.add(1, 1.5);
		clock.add(3, 0.2);
		expect(completedAlignedWords(metadata.words, clock.samples(1 + 26459 / RATE, RATE))).toBe("");
		expect(completedAlignedWords(metadata.words, clock.samples(1 + 26460 / RATE, RATE))).toBe(
			"Hello",
		);
		expect(completedAlignedWords(metadata.words, 52919)).toBe("Hello");
		expect(completedAlignedWords(metadata.words, 52920)).toBe("Hello world");
		expect(clock.samples(2.8, RATE)).toBe(66150); // Scheduling silence isn't played PCM.
		expect(completedAlignedWords(metadata.words, 0)).toBe("");
	});

	it("bounds saved history without inventing partial-word fragments", () => {
		const word = "supercalifragilisticexpialidocious";
		const history = formatPlayedHistory({
			utterance: "bounded",
			playedMs: 900,
			text: `${word} `.repeat(1000),
			complete: true,
			uncertain: false,
		});
		expect(history.length).toBeLessThanOrEqual(16000);
		expect(new TextEncoder().encode(JSON.stringify({ text: history })).length).toBeLessThanOrEqual(
			17000,
		);
		expect(history).toContain(`[Earlier completed input words omitted] ${word}`);
	});

	it("keeps zero-play empty and never ticks for queued/idle audio", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => zonosResponse()),
		);
		const h = harness();
		h.speaker.stop(true);
		h.begin();
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(1));
		h.speaker.stop(true); // 25 ms scheduled ahead; output clock has not passed it.
		expect(h.reports[0]).toMatchObject({ playedMs: 0, text: "", complete: false });
		expect(h.clock().nodes).toHaveLength(1);
		expect(formatPlayedHistory(h.reports[0])).toContain("No generated speech was played");
		h.speaker.close();
	});

	it("records authoritative 380-character synthesis input and labels truncation", async () => {
		const submitted = "x".repeat(380);
		const m = {
			...metadata,
			submittedText: submitted,
			text: submitted,
			endSample: 882,
			words: [{ text: submitted, whitespace: "", startSample: 0, endSample: 441 }],
		};
		const fetch = vi.fn(async () => zonosResponse([meta(m), frame(1, pcm16(882)), frame(0)]));
		vi.stubGlobal("fetch", fetch);
		const h = harness();
		h.begin("x".repeat(400));
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(1));
		const ctx = h.clock();
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 0.02;
		ctx.nodes[0].onended?.();
		expect(h.reports[0]).toMatchObject({
			submittedTexts: [submitted],
			complete: false,
			uncertain: true,
		});
		expect(h.reports[0].issues?.join(" ")).toContain("truncated");
		expect(
			JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).text,
		).toHaveLength(380);
		h.speaker.close();
	});

	it("retains validated played words on synthesis failure, without ASR or retry", async () => {
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const fetch = vi.fn(
			async () =>
				new Response(
					new ReadableStream({
						start(c) {
							controller = c;
							c.enqueue(meta());
							c.enqueue(frame(1, pcm16()));
						},
					}),
					{ headers: { "X-Zonos-Alignment": ZONOS3_ALIGNMENT } },
				),
		);
		vi.stubGlobal("fetch", fetch);
		const h = harness();
		h.begin();
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(1));
		const ctx = h.clock();
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 0.9;
		controller.enqueue(frame(128, new TextEncoder().encode("native synthesis failed")));
		controller.close();
		await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
		expect(h.reports[0]).toMatchObject({
			text: "Hello",
			playedMs: 900,
			complete: false,
			uncertain: true,
		});
		expect(h.reports[0].issues).toContain("native synthesis failed");
		expect(fetch).toHaveBeenCalledTimes(1);
		h.speaker.close();
	});

	it("reconciles an omitted closing bracket without inventing source punctuation", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => zonosResponse([meta(bracketMetadata), frame(1, pcm16()), frame(0)])),
		);
		const h = harness();
		h.begin("[code block]");
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(1));
		const ctx = h.clock();
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 0.9;
		h.speaker.stop();
		expect(h.reports[0]).toMatchObject({
			text: "[code",
			uncertain: false,
			submittedTexts: ["[code block]"],
		});
		expect(h.error).not.toHaveBeenCalled();
		h.speaker.close();
	});

	it("retains known words on both sides of an unreconciled played chunk, with an explicit gap", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(zonosResponse())
			.mockResolvedValueOnce(zonosResponse([meta(priceMetadata), frame(1, pcm16(88200)), frame(0)]))
			.mockResolvedValueOnce(zonosResponse());
		vi.stubGlobal("fetch", fetch);
		const h = harness();
		h.speaker.beginUtterance("turn-one", 0, (r) => h.reports.push(r));
		for (const text of ["Hello world.", "It costs $5.00.", "Hello world."])
			h.speaker.enqueueSegment(text);
		h.speaker.finishUtterance();
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(3));
		const ctx = h.clock();
		// 66150 (chunk 1) + 88200 (chunk 2) + 39690 (0.9 s into chunk 3, past "Hello" @ 26460)
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + (66150 + 88200 + 39690) / RATE;
		h.speaker.stop();
		expect(h.reports[0]).toMatchObject({
			text: "Hello world. [UNKNOWN_WORDS:audio_samples=66150–154350] Hello",
			uncertain: true,
			complete: false,
		});
		expect(h.reports[0].text).not.toContain("5.00");
		expect(h.reports[0].issues?.join(" ")).toContain("words unknown");
		expect(h.error).not.toHaveBeenCalled();
		expect(fetch).toHaveBeenCalledTimes(3);
		h.speaker.close();
	});

	it.each([
		0, 39690,
	])("does not taint %s played samples with an unknown chunk still queued", async (samples) => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(zonosResponse())
				.mockResolvedValueOnce(
					zonosResponse([meta(priceMetadata), frame(1, pcm16(88200)), frame(0)]),
				),
		);
		const h = harness();
		h.speaker.beginUtterance("turn-one", 0, (r) => h.reports.push(r));
		h.speaker.enqueueSegment("Hello world.");
		h.speaker.enqueueSegment("It costs $5.00.");
		h.speaker.finishUtterance();
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(2));
		const ctx = h.clock();
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + samples / RATE;
		h.speaker.stop();
		expect(h.reports[0]).toMatchObject({ text: samples ? "Hello" : "", uncertain: false });
		expect(h.error).not.toHaveBeenCalled();
		h.speaker.close();
	});

	it.each([
		"incomplete",
		"unaligned",
		"changed words",
	])("plays %s mappings without claiming their words", async (kind) => {
		const m = {
			...metadata,
			...(kind === "incomplete"
				? { alignmentComplete: false }
				: kind === "unaligned"
					? { unalignedTokens: ["world"] }
					: { words: [{ ...metadata.words[0], text: "Riley" }] }),
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => zonosResponse([meta(m), frame(1, pcm16()), frame(0)])),
		);
		const h = harness();
		h.begin();
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(1));
		const ctx = h.clock();
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 0.9;
		h.speaker.stop();
		expect(h.reports[0]).toMatchObject({ complete: false, uncertain: true });
		expect(h.reports[0].text).toContain("UNKNOWN_WORDS");
		expect(h.reports[0].text).not.toContain("Riley");
		expect(formatPlayedHistory(h.reports[0])).toContain("not spoken text");
		expect(h.error).not.toHaveBeenCalled();
		h.speaker.close();
	});

	it.each([
		"missing negotiation",
		"missing timings",
		"missing END",
		"wrong input",
		"truncated frame",
	])("fails honestly for %s", async (kind) => {
		const parts =
			kind === "missing timings"
				? [frame(1, pcm16()), frame(0)]
				: kind === "wrong input"
					? [
							meta({ ...metadata, submittedText: "Invented chat fallback" }),
							frame(1, pcm16()),
							frame(0),
						]
					: kind === "truncated frame"
						? [meta().slice(0, 10)]
						: [meta(), frame(1, pcm16())];
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				kind === "missing negotiation" ? new Response("old backend") : zonosResponse(parts),
			),
		);
		const h = harness();
		h.begin();
		await vi.waitFor(() => expect(h.error).toHaveBeenCalled());
		expect(h.reports[0]).toMatchObject({ text: "", playedMs: 0, complete: false, uncertain: true });
		h.speaker.close();
	});

	it("rebases word ranges across multiple 380-character wire segments", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => zonosResponse()),
		);
		const h = harness();
		h.speaker.beginUtterance("turn-one", 0, (r) => h.reports.push(r));
		h.speaker.enqueueSegment("Hello world.");
		h.speaker.enqueueSegment("Hello world.");
		h.speaker.finishUtterance();
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(2));
		const ctx = h.clock();
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 1.5 + 0.9;
		h.speaker.stop();
		expect(h.reports[0].text).toBe("Hello world. Hello");
		expect(h.reports[0].submittedTexts).toEqual(["Hello world.", "Hello world."]);
		h.speaker.close();
	});

	it("bounds frame sizes and rejects unreliable token/audio mappings", () => {
		const parser = new AlignedTtsFrames();
		const bad = new Uint8Array(5);
		new DataView(bad.buffer).setUint32(1, 12000001, true);
		expect(() => parser.push(bad)).toThrow("bound");
		expect(() =>
			validateSynthesisAlignment(
				{ ...metadata, words: [{ ...metadata.words[0], endSample: 999999 }] },
				"Hello world.",
				0,
			),
		).toThrow("range");
		expect(
			hasReliableAlignedWords(
				validateSynthesisAlignment({ ...metadata, text: "Riley" }, "Hello world.", 0),
			),
		).toBe(false);
		for (const [source, tokenText] of [
			["Hello   world.", "Hello world."],
			["Hello (world).", "Hello world."],
			["1.5", "15"],
			["$5", "5"],
			["five", "5"],
			["don't", "dont"],
			["foo[bar]", "foobar"],
		]) {
			const m = {
				...metadata,
				text: source,
				words: [{ ...metadata.words[0], text: tokenText, whitespace: "" }],
			};
			expect(hasReliableAlignedWords(validateSynthesisAlignment(m, "Hello world.", 0))).toBe(
				source.startsWith("Hello"),
			);
		}
	});

	it("handles incremental empty-word chunks, cross-chunk word boundaries, and causal interruption at 44.1 kHz", async () => {
		const submitted = "Hello world.";
		// Chunk 1: [0, 8820) — early audio before first word completes (text="", words=[])
		// Chunk 2: [8820, 26460) — word "Hello " starts at 0 (< chunk2.startSample) and ends at 17640
		// Chunk 3: [26460, 44100) — word "world." ends at 44100
		const m1 = {
			alignment: ZONOS3_ALIGNMENT,
			sampleRate: RATE,
			submittedText: submitted,
			text: "",
			startSample: 0,
			endSample: 8820,
			alignmentComplete: true,
			unalignedTokens: [],
			words: [],
		};
		const m2 = {
			alignment: ZONOS3_ALIGNMENT,
			sampleRate: RATE,
			submittedText: submitted,
			text: "Hello ",
			startSample: 8820,
			endSample: 26460,
			alignmentComplete: true,
			unalignedTokens: [],
			words: [{ text: "Hello", whitespace: " ", startSample: 0, endSample: 17640 }],
		};
		const m3 = {
			alignment: ZONOS3_ALIGNMENT,
			sampleRate: RATE,
			submittedText: submitted,
			text: "world.",
			startSample: 26460,
			endSample: 44100,
			alignmentComplete: true,
			unalignedTokens: [],
			words: [{ text: "world.", whitespace: "", startSample: 17640, endSample: 44100 }],
		};
		const fetch = vi.fn(async () =>
			zonosResponse([
				meta(m1),
				frame(1, pcm16(8820)),
				meta(m2),
				frame(1, pcm16(17640)),
				meta(m3),
				frame(1, pcm16(17640)),
				frame(0),
			]),
		);
		vi.stubGlobal("fetch", fetch);

		const h = harness();
		h.begin(submitted);
		await vi.waitFor(() => expect(h.clock().nodes.length).toBeGreaterThanOrEqual(2));
		expect(fetch.mock.calls[0]).toMatchObject([
			"/api/tts/zonos-relay-stream",
			{
				headers: { "X-Zonos-Alignment": ZONOS3_ALIGNMENT },
				body: JSON.stringify({ text: submitted, speed: 1 }),
			},
		]);
		const ctx = h.clock();
		expect(ctx.createdRates).toContain(44_100);
		// Interrupt at 0.50 s = 22050 samples (past "Hello" @ 17640, before "world." @ 44100)
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 0.5;
		h.speaker.stop(true);
		expect(h.error).not.toHaveBeenCalled();
		expect(h.reports[0]).toMatchObject({
			playedMs: 500,
			playedSamples: 22050,
			text: "Hello",
			complete: false,
			uncertain: false,
			alignment: ZONOS3_ALIGNMENT,
			submittedTexts: [submitted],
		});
		expect(formatPlayedHistory(h.reports[0])).toContain(
			"ZONOS3-Mini synthesis alignment (500 ms played",
		);
		h.speaker.close();
	});

	it.each([
		true,
		false,
	])("accounts for EOF tail words with reliable=%s on full playback", async (reliable) => {
		const submitted = "Hello world.";
		const m1 = {
			alignment: ZONOS3_ALIGNMENT,
			sampleRate: RATE,
			submittedText: submitted,
			text: "Hello ",
			startSample: 0,
			endSample: 22050,
			alignmentComplete: true,
			unalignedTokens: [],
			words: [{ text: "Hello", whitespace: " ", startSample: 0, endSample: 17640 }],
		};
		const mTail = {
			alignment: ZONOS3_ALIGNMENT,
			sampleRate: RATE,
			submittedText: submitted,
			text: "world.",
			startSample: 22050,
			endSample: 22050,
			alignmentComplete: reliable,
			unalignedTokens: [],
			words: [{ text: "world.", whitespace: "", startSample: 17640, endSample: 22050 }],
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				zonosResponse([
					meta(m1),
					frame(1, pcm16(22050)),
					meta(mTail),
					frame(1, pcm16(0)),
					frame(0),
				]),
			),
		);
		const h = harness();
		h.begin(submitted);
		await vi.waitFor(() => expect(h.clock().nodes).toHaveLength(1));
		const ctx = h.clock();
		ctx.currentTime = ctx.outputStampTime = ctx.nodes[0].startedAt + 0.5;
		ctx.nodes[0].onended?.();
		expect(h.error).not.toHaveBeenCalled();
		expect(h.reports[0]).toMatchObject({
			playedMs: 500,
			playedSamples: 22050,
			text: reliable ? "Hello world." : "Hello [UNKNOWN_WORDS:audio_samples=22050–22050]",
			complete: reliable,
			uncertain: !reliable,
			alignment: ZONOS3_ALIGNMENT,
		});
		h.speaker.close();
	});

	it("submits non-Latin text to aligned engines rather than silently dropping it", async () => {
		const submitted = "Привет.";
		const m = {
			alignment: ZONOS3_ALIGNMENT,
			sampleRate: RATE,
			submittedText: submitted,
			text: submitted,
			startSample: 0,
			endSample: 22050,
			alignmentComplete: true,
			unalignedTokens: [],
			words: [{ text: submitted, whitespace: "", startSample: 0, endSample: 22050 }],
		};
		const fetch = vi.fn(async () => zonosResponse([meta(m), frame(1, pcm16(22050)), frame(0)]));
		vi.stubGlobal("fetch", fetch);
		const h = harness();
		h.begin(submitted);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
		expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).text).toBe(submitted);
		h.speaker.close();
	});

	it("snapshots Zonos speed per utterance, clamps out-of-range values, and applies changes on the next turn", async () => {
		let speed = 1.25;
		const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
			const { text } = JSON.parse(String(init?.body)) as { text: string };
			const m = {
				alignment: ZONOS3_ALIGNMENT,
				sampleRate: RATE,
				submittedText: text,
				text,
				startSample: 0,
				endSample: 22050,
				alignmentComplete: true,
				unalignedTokens: [],
				words: [{ text, whitespace: "", startSample: 0, endSample: 22050 }],
			};
			return zonosResponse([meta(m), frame(1, pcm16(22050)), frame(0)]);
		});
		vi.stubGlobal("fetch", fetch);

		const speaker = createZonosSpeaker(
			{ onStatus: vi.fn(), onPlaying: vi.fn(), onIdle: vi.fn(), onError: vi.fn() },
			() => speed,
		);

		speaker.beginUtterance("turn-1", 0, vi.fn());
		speaker.enqueueSegment("First.");
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
		// Changing speed mid-turn must not affect later chunks in the same turn.
		speed = 1.4;
		speaker.enqueueSegment("Second.");
		speaker.finishUtterance();
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
		expect(JSON.parse(String((fetch.mock.calls[0][1] as RequestInit).body))).toEqual({
			text: "First.",
			speed: 1.25,
		});
		expect(JSON.parse(String((fetch.mock.calls[1][1] as RequestInit).body))).toEqual({
			text: "Second.",
			speed: 1.25,
		});

		// Next turn picks up the updated speed; out-of-range values clamp to [0.5, 1.4].
		speed = 1.5;
		speaker.beginUtterance("turn-2", 0, vi.fn());
		speaker.enqueueSegment("Third.");
		speaker.finishUtterance();
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
		expect(JSON.parse(String((fetch.mock.calls[2][1] as RequestInit).body))).toEqual({
			text: "Third.",
			speed: 1.4,
		});

		speed = Number.NaN;
		speaker.beginUtterance("turn-3", 0, vi.fn());
		speaker.enqueueSegment("Fourth.");
		speaker.finishUtterance();
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
		expect(JSON.parse(String((fetch.mock.calls[3][1] as RequestInit).body))).toEqual({
			text: "Fourth.",
			speed: 1,
		});
		speaker.close();
	});
});
