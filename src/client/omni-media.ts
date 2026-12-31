/** Common low-latency media primitives for the two different Omni protocols. */
export function u8ToB64(u8: Uint8Array): string {
	let bin = "";
	const step = 0x8000;
	for (let i = 0; i < u8.length; i += step) {
		bin += String.fromCharCode(...u8.subarray(i, i + step));
	}
	return btoa(bin);
}

export function cameraJpeg(video: HTMLVideoElement, canvas: HTMLCanvasElement): string | null {
	const vw = video.videoWidth;
	const vh = video.videoHeight;
	const ctx = canvas.getContext("2d");
	if (!vw || !vh || !ctx) return null;
	const scale = Math.min(1, 448 / Math.max(vw, vh));
	const w = Math.max(64, Math.round((vw * scale) / 16) * 16);
	const h = Math.max(64, Math.round((vh * scale) / 16) * 16);
	if (canvas.width !== w) canvas.width = w;
	if (canvas.height !== h) canvas.height = h;
	ctx.drawImage(video, 0, 0, w, h);
	return canvas.toDataURL("image/jpeg", 0.72).split(",")[1] || null;
}

function mediaStamp(): string {
	return new Date()
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "")
		.replace("T", "-");
}

function dataUrlToBlob(dataUrl: string, fallbackMime: string): Blob {
	const [header, b64] = dataUrl.split(",");
	const mime = header?.match(/^data:([^;]+)/)?.[1] || fallbackMime;
	const bin = atob(b64 ?? "");
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return new Blob([bytes], { type: mime });
}

/** Snap a full-quality JPEG from the live camera preview without interrupting the stream. */
export async function captureCameraPhoto(video: HTMLVideoElement, maxSide = 1280): Promise<File> {
	const vw = video.videoWidth;
	const vh = video.videoHeight;
	if (!vw || !vh) throw new Error("Camera is still starting. Wait a moment and try again.");
	const scale = Math.min(1, maxSide / Math.max(vw, vh));
	const w = Math.max(64, Math.round(vw * scale));
	const h = Math.max(64, Math.round(vh * scale));
	const canvas = document.createElement("canvas");
	canvas.width = w;
	canvas.height = h;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Could not capture camera frame.");
	ctx.drawImage(video, 0, 0, w, h);
	const blob =
		typeof canvas.toBlob === "function"
			? await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88))
			: dataUrlToBlob(canvas.toDataURL("image/jpeg", 0.88), "image/jpeg");
	if (!blob || !blob.size) throw new Error("Could not encode camera photo.");
	return new File([blob], `omni-photo-${mediaStamp()}.jpg`, { type: "image/jpeg" });
}

export interface CameraClipRecorder {
	readonly maxSeconds: number;
	readonly promise: Promise<File>;
	stop(): void;
	cancel(): void;
}

function pickVideoMimeType(): { mimeType: string; ext: string } {
	if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
		return { mimeType: "", ext: ".webm" };
	}
	for (const candidate of [
		{ mimeType: "video/webm;codecs=vp9", ext: ".webm" },
		{ mimeType: "video/webm;codecs=vp8", ext: ".webm" },
		{ mimeType: "video/webm", ext: ".webm" },
		{ mimeType: "video/mp4", ext: ".mp4" },
	]) {
		if (MediaRecorder.isTypeSupported(candidate.mimeType)) return candidate;
	}
	return { mimeType: "", ext: ".webm" };
}

/** Record a short video-only clip from the active camera stream (2–15 seconds). */
export function startCameraClip(
	stream: MediaStream,
	options: {
		durationSeconds?: number;
		onTick?: (elapsedSec: number, maxSec: number) => void;
	} = {},
): CameraClipRecorder {
	if (typeof MediaRecorder === "undefined") {
		throw new Error("Video clip recording is not supported in this browser.");
	}
	const videoTracks = stream.getVideoTracks().filter((track) => track.readyState !== "ended");
	if (!videoTracks.length) throw new Error("Camera is not active.");
	const maxSeconds = Math.min(15, Math.max(2, Math.round(options.durationSeconds ?? 5)));
	const { mimeType, ext } = pickVideoMimeType();
	const source = typeof MediaStream === "function" ? new MediaStream(videoTracks) : stream;
	const recorder = new MediaRecorder(source, {
		...(mimeType ? { mimeType } : {}),
		videoBitsPerSecond: 1_500_000,
	});
	const chunks: BlobPart[] = [];
	let cancelled = false;
	let settled = false;
	let elapsed = 0;
	let tickTimer: ReturnType<typeof setInterval> | undefined;
	let stopTimer: ReturnType<typeof setTimeout> | undefined;

	const clearTimers = () => {
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = undefined;
		}
		if (stopTimer) {
			clearTimeout(stopTimer);
			stopTimer = undefined;
		}
	};

	const promise = new Promise<File>((resolve, reject) => {
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimers();
			reject(error);
		};
		recorder.ondataavailable = (event: BlobEvent) => {
			if (event.data && event.data.size > 0) chunks.push(event.data);
		};
		recorder.onerror = () => fail(new Error("Video recording failed."));
		recorder.onstop = () => {
			clearTimers();
			if (settled) return;
			settled = true;
			if (cancelled) {
				reject(new Error("Video recording cancelled."));
				return;
			}
			const baseMime = (recorder.mimeType || mimeType || "video/webm").split(";")[0];
			const finalExt = baseMime.includes("mp4") ? ".mp4" : ext;
			const blob = new Blob(chunks, { type: baseMime });
			if (!blob.size) {
				reject(new Error("Recorded video clip was empty."));
				return;
			}
			resolve(new File([blob], `omni-clip-${mediaStamp()}${finalExt}`, { type: baseMime }));
		};
		try {
			options.onTick?.(0, maxSeconds);
			recorder.start(250);
			tickTimer = setInterval(() => {
				elapsed = Math.min(maxSeconds, elapsed + 1);
				options.onTick?.(elapsed, maxSeconds);
			}, 1_000);
			stopTimer = setTimeout(() => {
				if (recorder.state !== "inactive") recorder.stop();
			}, maxSeconds * 1_000);
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
		}
	});

	return {
		maxSeconds,
		promise,
		stop() {
			clearTimers();
			if (recorder.state !== "inactive") recorder.stop();
		},
		cancel() {
			cancelled = true;
			clearTimers();
			if (recorder.state !== "inactive") recorder.stop();
		},
	};
}

const INITIAL_LEAD_SEC = 0.25;
const MAX_LEAD_SEC = 0.75;
const MIN_HEADROOM_SEC = 0.02;
const TURN_GAP_SEC = 2.5;
const UNDERRUN_STEP_SEC = 0.15;
const HEALTHY_HEADROOM_SEC = 0.12;
const SMOOTH_DECAY_AFTER = 6;
const DECAY_STEP_SEC = 0.04;
const RAMP_SEC = 0.004;
const STEP_DECLICK_THRESHOLD = 0.02;
const DUCK_GAIN = 0.32;
const SPEAKING_TAIL_SEC = 0.35;

export interface OmniSpeakerStats {
	targetLeadMs: number;
	underruns: number;
	headroomMs: number;
}

export class OmniSpeaker {
	private nextPlayTime = 0;
	private targetLead = INITIAL_LEAD_SEC;
	private smoothChunks = 0;
	private underruns = 0;
	private lastSample = 0;
	private sources = new Set<AudioBufferSourceNode>();
	private gainNode: GainNode | null = null;
	private gainContext: AudioContext | null = null;
	private ducked = false;

	private ensureOutput(context: AudioContext): AudioNode {
		if (typeof context.createGain !== "function") return context.destination;
		if (!this.gainNode || this.gainContext !== context) {
			this.gainNode = context.createGain();
			this.gainNode.gain.value = this.ducked ? DUCK_GAIN : 1;
			this.gainNode.connect(context.destination);
			this.gainContext = context;
		}
		return this.gainNode;
	}

	/** True while scheduled Omni audio is playing or within its short acoustic echo tail. */
	isSpeaking(context: AudioContext, tailSec = SPEAKING_TAIL_SEC): boolean {
		if (this.nextPlayTime <= 0) return false;
		return context.currentTime < this.nextPlayTime + tailSec;
	}

	/** Gently lower/restore speaker gain during tentative barge-in without cutting audio. */
	setDucked(context: AudioContext, next: boolean): void {
		if (this.ducked === next) return;
		this.ducked = next;
		if (!this.gainNode || this.gainContext !== context) return;
		const param = this.gainNode.gain;
		if (typeof param.setTargetAtTime === "function") {
			param.cancelScheduledValues?.(context.currentTime);
			param.setTargetAtTime(next ? DUCK_GAIN : 1, context.currentTime, next ? 0.025 : 0.05);
		} else {
			param.value = next ? DUCK_GAIN : 1;
		}
	}

	stats(context?: AudioContext): OmniSpeakerStats {
		const headroomSec =
			context && this.nextPlayTime > 0 ? Math.max(0, this.nextPlayTime - context.currentTime) : 0;
		return {
			targetLeadMs: Math.round(this.targetLead * 1000),
			underruns: this.underruns,
			headroomMs: Math.round(headroomSec * 1000),
		};
	}

	stop(): void {
		const oldSources = [...this.sources];
		this.sources.clear();
		const oldGain = this.gainNode;
		const oldCtx = this.gainContext;
		this.gainNode = null;
		this.gainContext = null;
		this.nextPlayTime = 0;
		this.lastSample = 0;
		this.smoothChunks = 0;
		this.ducked = false;

		if (
			oldGain &&
			oldCtx &&
			oldCtx.state === "running" &&
			oldSources.length > 0 &&
			typeof oldGain.gain.linearRampToValueAtTime === "function"
		) {
			const now = oldCtx.currentTime;
			oldGain.gain.cancelScheduledValues?.(now);
			oldGain.gain.setValueAtTime?.(oldGain.gain.value, now);
			oldGain.gain.linearRampToValueAtTime(0, now + 0.012);
			let remaining = oldSources.length;
			for (const src of oldSources) {
				src.onended = () => {
					try {
						src.disconnect?.();
					} catch {
						// Already disconnected.
					}
					remaining--;
					if (remaining === 0) {
						try {
							oldGain.disconnect?.();
						} catch {
							// Already disconnected.
						}
					}
				};
				try {
					src.stop(now + 0.015);
				} catch {
					remaining--;
				}
			}
			if (remaining <= 0) {
				try {
					oldGain.disconnect?.();
				} catch {
					// Already disconnected.
				}
			}
			return;
		}

		for (const src of oldSources) {
			try {
				src.stop();
			} catch {
				// Already stopped.
			}
		}
		if (oldGain) {
			try {
				oldGain.disconnect?.();
			} catch {
				// Already disconnected.
			}
		}
	}

	play(context: AudioContext, b64: string, rate = 24000): void {
		const bin = atob(b64);
		const len = bin.length - (bin.length % 4);
		if (!len) return;
		const u8 = new Uint8Array(len);
		for (let i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
		const pcm = new Float32Array(u8.buffer);
		if (!pcm.length) return;
		if (context.state === "suspended") context.resume().catch(() => {});

		const now = context.currentTime;
		const isFreshTurn = this.nextPlayTime === 0 || now - this.nextPlayTime > TURN_GAP_SEC;
		let contiguous = false;

		if (isFreshTurn) {
			// Gently decay cushion halfway back toward baseline on fresh turns.
			this.targetLead = Math.max(
				INITIAL_LEAD_SEC,
				INITIAL_LEAD_SEC + (this.targetLead - INITIAL_LEAD_SEC) * 0.5,
			);
			this.smoothChunks = 0;
			this.nextPlayTime = now + this.targetLead;
		} else if (this.nextPlayTime < now + MIN_HEADROOM_SEC) {
			// Mid-turn underrun: widen cushion so consecutive late chunks do not keep stuttering.
			const lateness = Math.max(0, now - this.nextPlayTime);
			this.targetLead = Math.min(
				MAX_LEAD_SEC,
				Math.max(this.targetLead + UNDERRUN_STEP_SEC, lateness + 0.15),
			);
			this.smoothChunks = 0;
			this.underruns++;
			this.nextPlayTime = now + this.targetLead;
		} else {
			contiguous = true;
			const headroom = this.nextPlayTime - now;
			if (headroom >= HEALTHY_HEADROOM_SEC) {
				this.smoothChunks++;
				if (this.smoothChunks >= SMOOTH_DECAY_AFTER && this.targetLead > INITIAL_LEAD_SEC) {
					this.targetLead = Math.max(INITIAL_LEAD_SEC, this.targetLead - DECAY_STEP_SEC);
				}
			} else {
				this.smoothChunks = 0;
			}
		}

		// Smooth attack after silence/underrun, or remove step jumps across contiguous boundaries
		// without overlapping waveform-continuous causal HiFT output.
		const rampSamples = Math.min(pcm.length, Math.max(1, Math.round(rate * RAMP_SEC)));
		if (!contiguous) {
			for (let i = 0; i < rampSamples; i++) pcm[i] *= i / rampSamples;
		} else {
			const step = this.lastSample - pcm[0];
			if (Math.abs(step) > STEP_DECLICK_THRESHOLD) {
				for (let i = 0; i < rampSamples; i++) pcm[i] += step * (1 - i / rampSamples);
			}
		}
		this.lastSample = pcm[pcm.length - 1] ?? 0;

		const buf = context.createBuffer(1, pcm.length, rate);
		buf.copyToChannel(pcm, 0);
		const src = context.createBufferSource();
		src.buffer = buf;
		src.connect(this.ensureOutput(context));
		src.start(this.nextPlayTime);
		this.nextPlayTime += buf.duration;
		this.sources.add(src);
		src.onended = () => this.sources.delete(src);
	}
}
