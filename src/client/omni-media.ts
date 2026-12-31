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
