/** Browser speech input. Keep unsent audio until its current transcript is accepted. */
export interface CapturedUtterance {
	audio: Blob;
	endedAt: number;
	isCurrent: () => boolean;
	accept: () => boolean;
}

export interface ConversationCapture {
	close: () => void;
	/** Explicit input replacement, not speech-output interruption. */
	discard: () => void;
	/** Mute input and freeze VAD without losing an unfinished segment. */
	pause: () => Promise<void>;
	resume: () => Promise<void>;
}

const INPUT_RATE = 16_000;
export const AUDIO_TRANSITION_TIMEOUT_MS = 4_000;

/** Bound an AudioContext suspend/resume call by timeout and AbortSignal. */
export async function settleAudioTransition(
	op: () => Promise<void>,
	options: {
		signal?: AbortSignal;
		timeoutMs?: number;
		timeoutMessage: string;
	},
): Promise<void> {
	const { signal, timeoutMs = AUDIO_TRANSITION_TIMEOUT_MS, timeoutMessage } = options;
	signal?.throwIfAborted();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			op(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
				if (signal) {
					onAbort = () => reject(signal.reason ?? new Error("Aborted"));
					signal.addEventListener("abort", onAbort, { once: true });
				}
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
	signal?.throwIfAborted();
}

export async function captureConversation(
	onSpeech: () => void,
	onUtterance: (turn: CapturedUtterance) => void,
	onError: (error: unknown) => void,
	maxInputSeconds: 30 | 120 = 30,
	options?: {
		signal: AbortSignal;
		onInterrupted?: () => void;
		/** Optional continuous duplex tap on the same resampled 16 kHz VAD input. */
		onFrame?: (frame: Float32Array, speech: boolean, probability: number) => void;
		onOnset?: () => void;
		context?: AudioContext;
		vad?: {
			positiveSpeechThreshold?: number;
			negativeSpeechThreshold?: number;
			minSpeechMs?: number;
			redemptionMs?: number;
		};
	},
): Promise<ConversationCapture> {
	const signal = options?.signal;
	signal?.throwIfAborted();
	const stream = await navigator.mediaDevices.getUserMedia({
		audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
	});
	let context: AudioContext | null = null;
	let vad: import("@ricky0123/vad-web").MicVAD | null = null;
	let speechTimer: ReturnType<typeof setTimeout> | null = null;
	let closed = false;
	let paused = false;
	let speechRemaining = maxInputSeconds * 1000;
	let speechStartedAt = 0;
	let speaking = false;
	let dropSegment = false;
	let revision = 0;
	let parts: Float32Array[] = [];
	let samples = 0;
	const discard = () => {
		revision++;
		parts = [];
		samples = 0;
		speechRemaining = maxInputSeconds * 1000;
		// A typed replacement must not later submit the old, still-open VAD segment.
		dropSegment = speaking;
	};
	const close = () => {
		if (closed) return;
		closed = true;
		signal?.removeEventListener("abort", close);
		discard();
		if (speechTimer) clearTimeout(speechTimer);
		stream.getTracks().forEach((track) => {
			track.stop();
		});
		void vad?.destroy().catch(() => {});
		void context?.close().catch(() => {});
	};
	try {
		signal?.throwIfAborted();
		signal?.addEventListener("abort", close, { once: true });
		context = options?.context ?? new AudioContext();
		const activeContext = context;
		if (options?.onInterrupted) {
			// A browser can leave resume() pending until it gets another user gesture.
			await settleAudioTransition(() => activeContext.resume(), {
				signal,
				timeoutMessage: "Audio unavailable. Tap Start microphone to retry.",
			});
		} else await activeContext.resume();
		signal?.throwIfAborted();
		const { MicVAD, utils } = await import("@ricky0123/vad-web");
		signal?.throwIfAborted();
		let lastSound = performance.now();
		const armSpeechTimer = () => {
			speechStartedAt = performance.now();
			speechTimer = setTimeout(
				() => {
					close();
					onError(
						new Error(
							`Speech exceeded the ${maxInputSeconds}-second limit; restart the microphone.`,
						),
					);
				},
				Math.max(0, speechRemaining),
			);
		};
		const emit = () => {
			if (closed || paused || speaking || !samples) return;
			const version = revision;
			const merged = new Float32Array(samples);
			let offset = 0;
			for (const part of parts) {
				merged.set(part, offset);
				offset += part.length;
			}
			const isCurrent = () => !closed && !paused && !speaking && version === revision;
			onUtterance({
				audio: new Blob([utils.encodeWAV(merged, 1, INPUT_RATE, 1, 16)], { type: "audio/wav" }),
				endedAt: lastSound,
				isCurrent,
				accept: () => {
					if (!isCurrent()) return false;
					discard();
					return true;
				},
			});
		};
		const nextVad = await MicVAD.new({
			model: "v5",
			startOnLoad: false,
			audioContext: context,
			getStream: async () => stream,
			baseAssetPath: "/voice-vad/vad-0.0.31/",
			onnxWASMBasePath: "/voice-vad/ort-1.31.1/",
			ortConfig: (ort) => {
				ort.env.wasm.numThreads = 1;
				ort.env.wasm.proxy = false;
				ort.env.logLevel = "error";
			},
			positiveSpeechThreshold: options?.vad?.positiveSpeechThreshold ?? 0.5,
			negativeSpeechThreshold: options?.vad?.negativeSpeechThreshold ?? 0.35,
			redemptionMs: options?.vad?.redemptionMs ?? 500,
			preSpeechPadMs: 320,
			minSpeechMs: options?.vad?.minSpeechMs ?? 128,
			submitUserSpeechOnPause: false,
			onFrameProcessed: (probabilities, frame) => {
				const neg = options?.vad?.negativeSpeechThreshold ?? 0.35;
				const pos = options?.vad?.positiveSpeechThreshold ?? 0.5;
				if (probabilities.isSpeech >= neg) lastSound = performance.now();
				if (!closed && !paused)
					options?.onFrame?.(frame, probabilities.isSpeech >= pos, probabilities.isSpeech);
			},
			onSpeechStart: () => {
				if (closed || paused) return;
				// Fence an older ASR result immediately, before the real-start debounce.
				speaking = true;
				options?.onOnset?.();
				dropSegment = false;
				revision++;
			},
			onSpeechRealStart: () => {
				if (closed || paused) return;
				onSpeech();
				if (speechTimer) clearTimeout(speechTimer);
				armSpeechTimer();
			},
			onSpeechEnd: (audio) => {
				if (speechTimer) clearTimeout(speechTimer);
				speechTimer = null;
				speechRemaining = maxInputSeconds * 1000;
				speaking = false;
				if (closed) return;
				if (dropSegment) {
					dropSegment = false;
					return;
				}
				if (samples + audio.length > INPUT_RATE * maxInputSeconds) {
					close();
					onError(
						new Error(
							`Unsent speech exceeded ${maxInputSeconds} seconds; restart the microphone. Nothing was submitted.`,
						),
					);
					return;
				}
				parts.push(audio.slice());
				samples += audio.length;
				revision++;
				emit();
			},
			onVADMisfire: () => {
				if (closed) return;
				speaking = false;
				dropSegment = false;
				revision++;
				// A tiny filler/noise burst must not strand the previous draft.
				emit();
			},
		});
		if (signal?.aborted) {
			await nextVad.destroy();
			signal.throwIfAborted();
		}
		vad = nextVad;
		await vad.start();
		signal?.throwIfAborted();
		const interrupted = () => {
			if (closed) return;
			close();
			if (options?.onInterrupted) options.onInterrupted();
			else onError(new Error("Microphone disconnected"));
		};
		for (const track of stream.getTracks()) {
			if (track.readyState === "ended") throw new Error("Microphone disconnected");
			track.addEventListener("ended", interrupted);
		}
		if (options?.onInterrupted) {
			if (context.state !== "running")
				throw new Error("Audio interrupted. Tap Start microphone to retry.");
			context.addEventListener("statechange", () => {
				if (!paused && context?.state !== "running") interrupted();
			});
		}
		return {
			close,
			discard,
			pause: async () => {
				if (closed || paused) return;
				paused = true;
				revision++;
				// Disable tracks synchronously: no family/public conversation reaches VAD.
				stream.getTracks().forEach((track) => {
					track.enabled = false;
				});
				if (speechTimer) {
					clearTimeout(speechTimer);
					speechTimer = null;
					speechRemaining -= performance.now() - speechStartedAt;
				}
				if (!context) return;
				const current = context;
				await settleAudioTransition(() => current.suspend(), {
					signal,
					timeoutMessage: "Audio could not pause.",
				});
				if (closed || signal?.aborted) return;
				if (
					(options?.onInterrupted || current.state !== undefined) &&
					current.state !== "suspended"
				)
					throw new Error("Audio could not pause.");
			},
			resume: async () => {
				if (closed || !paused) return;
				if (context) {
					const current = context;
					await settleAudioTransition(() => current.resume(), {
						signal,
						timeoutMessage: "Audio could not resume.",
					});
					if (closed || signal?.aborted) return;
					if (
						(options?.onInterrupted || current.state !== undefined) &&
						current.state !== "running"
					)
						throw new Error("Audio could not resume.");
				}
				if (closed || signal?.aborted) return;
				paused = false;
				revision++;
				lastSound = performance.now();
				stream.getTracks().forEach((track) => {
					track.enabled = true;
				});
				if (speaking) armSpeechTimer();
				else emit(); // Only unaccepted audio; accepted requests already cleared it.
			},
		};
	} catch (error) {
		close();
		throw error;
	}
}
