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

export class OmniSpeaker {
	private nextPlayTime = 0;
	private sources = new Set<AudioBufferSourceNode>();

	stop(): void {
		for (const src of this.sources) {
			try {
				src.stop();
			} catch {
				// Already stopped.
			}
		}
		this.sources.clear();
		this.nextPlayTime = 0;
	}

	play(context: AudioContext, b64: string, rate = 24000): void {
		const bin = atob(b64);
		const len = bin.length - (bin.length % 4);
		if (!len) return;
		const u8 = new Uint8Array(len);
		for (let i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
		if (context.state === "suspended") context.resume().catch(() => {});
		const buf = context.createBuffer(1, len / 4, rate);
		buf.copyToChannel(new Float32Array(u8.buffer), 0);
		const src = context.createBufferSource();
		src.buffer = buf;
		src.connect(context.destination);
		const now = context.currentTime;
		if (this.nextPlayTime < now + 0.03) this.nextPlayTime = now + 0.05;
		src.start(this.nextPlayTime);
		this.nextPlayTime += buf.duration;
		this.sources.add(src);
		src.onended = () => this.sources.delete(src);
	}
}
