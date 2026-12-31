/**
 * Live camera + voice sheet backed by Server4's MiniCPM-o 5.5 via the
 * dedicated `/omni-live/` bridge service. Pure UI + transport; no ACB
 * server state or agent loop.
 */

import { el, type MountedModal, mountModal } from "./dom.js";

export interface OmniLiveTurn {
	time: string;
	text: string;
}

export interface OmniLiveHandoff {
	transcript: string;
	frameBlob: Blob | null;
}

interface StatusPayload {
	server4_up?: boolean;
	omni_active?: boolean;
	vram_gb?: number | null;
	session_active?: boolean;
	ncmoe?: number | null;
}

interface WakeLockSentinelLike {
	release(): Promise<void>;
}

const OMNI_BASE = "/omni-live";
const DEFAULT_PROMPT =
	"You are a helpful AI assistant watching my live phone camera. Always speak and write in natural Australian English, never Chinese. Briefly comment on what you see and answer my questions.";

/** Format recorded model commentary turns for handoff to the main ACB chat. */
export function formatOmniLiveTranscript(turns: OmniLiveTurn[]): string {
	const cleaned = turns
		.map((t) => ({ time: t.time, text: t.text.trim() }))
		.filter((t) => t.text.length > 0);
	if (cleaned.length === 0) return "";
	const body = cleaned.map((t) => `[${t.time}] ${t.text}`).join("\n");
	return `Live camera transcript (MiniCPM-o 5.5):\n${body}`;
}

function nowStamp(): string {
	return new Date().toLocaleTimeString([], {
		hour12: false,
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	});
}

function u8ToB64(u8: Uint8Array): string {
	let bin = "";
	const step = 0x8000;
	for (let i = 0; i < u8.length; i += step) {
		bin += String.fromCharCode(...u8.subarray(i, i + step));
	}
	return btoa(bin);
}

function b64ToF32(b64: string): Float32Array {
	const bin = atob(b64);
	const len = bin.length - (bin.length % 4);
	const u8 = new Uint8Array(len);
	for (let i = 0; i < len; i++) u8[i] = bin.charCodeAt(i);
	return new Float32Array(u8.buffer);
}

function b64ToJpegBlob(b64: string): Blob {
	const bin = atob(b64);
	const u8 = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
	return new Blob([u8], { type: "image/jpeg" });
}

let activeModal: MountedModal | null = null;

export function openOmniLiveModal(
	onSendToChat: (handoff: OmniLiveHandoff) => Promise<void> | void,
): void {
	if (activeModal) {
		activeModal.dismiss();
		activeModal = null;
	}

	let facingMode: "environment" | "user" = "environment";
	let micEnabled = true;
	let speakerEnabled = true;
	let running = false;
	let sessionReady = false;
	let userSpokeOrUnlocked = false;
	let pendingSnap = false;
	let unitSeq = 0;
	let sendingToChat = false;

	let mediaStream: MediaStream | null = null;
	let audioCtx: AudioContext | null = null;
	let micSource: MediaStreamAudioSourceNode | null = null;
	let workletNode: AudioWorkletNode | null = null;
	let silentGain: GainNode | null = null;
	let fallbackTimer: ReturnType<typeof setInterval> | null = null;
	let ws: WebSocket | null = null;
	let wakeLock: WakeLockSentinelLike | null = null;

	let nextPlayTime = 0;
	const activeSources = new Set<AudioBufferSourceNode>();

	let lastResponseNum: number | null = null;
	let currentTurnEl: HTMLSpanElement | null = null;
	const turns: OmniLiveTurn[] = [];
	let lastFrameB64: string | null = null;

	// ── DOM construction ────────────────────────────────────────────
	const statusDot = el("span", { class: "omni-dot" });
	const statusText = el("span", {}, "Checking Server4…");
	const statusPill = el("div", { class: "omni-pill" }, statusDot, statusText);
	const header = el(
		"div",
		{ class: "omni-topbar" },
		el("h3", { class: "omni-title" }, "Live camera"),
		statusPill,
	);

	const video = el("video", {
		class: "omni-video",
		playsInline: true,
		muted: true,
		autoplay: true,
	});
	video.setAttribute("playsinline", "");
	video.muted = true;

	const frameDot = el("span", { class: "omni-frame-flash" });
	const metricsText = el("span", {}, "Idle");
	const micFill = el("div", { class: "omni-mic-fill" });
	const stage = el(
		"div",
		{ class: "omni-stage" },
		video,
		el(
			"div",
			{ class: "omni-stage-hud" },
			el("div", { class: "omni-hud-tag" }, frameDot, metricsText),
			el(
				"div",
				{ class: "omni-hud-tag" },
				el("span", {}, "Mic"),
				el("div", { class: "omni-mic-bar" }, micFill),
			),
		),
	);

	const startBtn = el("button", { type: "button", class: "omni-btn omni-btn-start" }, "Start");
	const flipBtn = el(
		"button",
		{ type: "button", class: "omni-btn", title: "Switch front/back camera" },
		"Flip",
	);
	const micBtn = el("button", { type: "button", class: "omni-btn omni-btn-on" }, "Mic On");
	const spkBtn = el("button", { type: "button", class: "omni-btn omni-btn-on" }, "Audio On");
	const controls = el("div", { class: "omni-controls" }, startBtn, flipBtn, micBtn, spkBtn);

	const commentBtn = el(
		"button",
		{ type: "button", class: "omni-btn omni-btn-sm", disabled: true },
		"Comment now",
	);
	const snapBtn = el(
		"button",
		{ type: "button", class: "omni-btn omni-btn-sm", disabled: true },
		"Snap frame",
	);
	const unloadBtn = el("button", { type: "button", class: "omni-btn omni-btn-sm" }, "Unload GPU");
	const actionRow = el("div", { class: "omni-action-row" }, commentBtn, snapBtn, unloadBtn);

	// Settings
	const summaryHint = el("span", {}, "Voice+Text · 0.5 fps");
	const replyMode = el(
		"select",
		{ "aria-label": "Reply mode" },
		el("option", { value: "voice", selected: true }, "Voice + Text (~15.1 GB VRAM)"),
		el("option", { value: "text" }, "Text only (~13.3 GB VRAM)"),
	);
	const videoPace = el(
		"select",
		{ "aria-label": "Video pace" },
		el("option", { value: "2", selected: true }, "Every 2s (0.5 fps — smooth)"),
		el("option", { value: "1" }, "Every 1s (1 fps — higher lag)"),
		el("option", { value: "0" }, "Manual snap only"),
	);
	const ncmoeSelect = el(
		"select",
		{ "aria-label": "GPU offload" },
		el("option", { value: "22", selected: true }, "Standard (22 RAM layers)"),
		el("option", { value: "26" }, "Extra VRAM headroom (26 RAM)"),
	);
	const patienceSelect = el(
		"select",
		{ "aria-label": "Reply eagerness" },
		el("option", { value: "1.0", selected: true }, "Chatty (1.0)"),
		el("option", { value: "2.0" }, "Balanced (2.0)"),
		el("option", { value: "3.0" }, "Patient (3.0)"),
	);
	const waitForSpeech = el("input", { type: "checkbox", checked: true });
	const promptInput = el("textarea", {
		"aria-label": "System prompt",
		rows: 2,
		value: DEFAULT_PROMPT,
	});
	promptInput.value = DEFAULT_PROMPT;

	const settings = el(
		"details",
		{ class: "omni-settings" },
		el("summary", {}, el("span", {}, "Settings (Voice/Text, Pace, GPU)"), summaryHint),
		el(
			"div",
			{ class: "omni-settings-grid" },
			el("label", { class: "omni-field" }, el("span", {}, "Reply mode"), replyMode),
			el("label", { class: "omni-field" }, el("span", {}, "Video pace"), videoPace),
			el("label", { class: "omni-field" }, el("span", {}, "GPU offload"), ncmoeSelect),
			el("label", { class: "omni-field" }, el("span", {}, "Reply eagerness"), patienceSelect),
			el(
				"label",
				{ class: "omni-check-row" },
				waitForSpeech,
				el(
					"span",
					{},
					'Wait for me to speak first (avoids Chinese cold-start; tap "Comment now" anytime)',
				),
			),
			el(
				"label",
				{ class: "omni-field omni-field-full" },
				el("span", {}, "System prompt"),
				promptInput,
			),
		),
	);

	const transcriptBox = el(
		"div",
		{ class: "omni-transcript", "aria-live": "polite" },
		el(
			"div",
			{ class: "omni-empty" },
			'Tap Start, point your camera, and ask what it sees — or tap "Comment now" to hear it describe the scene.',
		),
	);

	const handoffMeta = el(
		"span",
		{ class: "omni-handoff-meta" },
		"Stop to send transcript + last frame to chat",
	);
	const sendToChatBtn = el(
		"button",
		{ type: "button", class: "omni-btn omni-btn-send", disabled: true },
		"Send to chat",
	);
	const handoffBar = el("div", { class: "omni-handoff" }, handoffMeta, sendToChatBtn);

	const canvas = el("canvas", { style: "display:none" });
	const ctx2d = canvas.getContext("2d", { willReadFrequently: false });

	const box = el(
		"div",
		{ class: "omni-live-dialog" },
		header,
		stage,
		controls,
		actionRow,
		settings,
		transcriptBox,
		handoffBar,
		canvas,
	);
	const overlay = el("div", { class: "omni-live-overlay", id: "omni-live-overlay" }, box);

	// ── Helpers ─────────────────────────────────────────────────────
	function updateSummaryHint(): void {
		const modeLabel = replyMode.value === "voice" ? "Voice+Text" : "Text only";
		const paceMap: Record<string, string> = { "2": "0.5 fps", "1": "1 fps", "0": "Snap" };
		summaryHint.textContent = `${modeLabel} · ${paceMap[videoPace.value] ?? "0.5 fps"}`;
	}
	replyMode.onchange = updateSummaryHint;
	videoPace.onchange = updateSummaryHint;

	function setStatus(text: string, kind: "" | "live" | "busy" | "err" = ""): void {
		statusText.textContent = text;
		statusDot.className = kind ? `omni-dot ${kind}` : "omni-dot";
	}

	function updateHandoffBar(): void {
		const hasTranscript = turns.some((t) => t.text.trim().length > 0);
		const hasFrame = lastFrameB64 !== null;
		const readyToSend = !sendingToChat && (hasTranscript || hasFrame);
		sendToChatBtn.disabled = !readyToSend;
		sendToChatBtn.classList.toggle("is-ready", readyToSend && !running);

		if (sendingToChat) {
			handoffMeta.textContent = "Sending to chat…";
		} else if (!hasTranscript && !hasFrame) {
			handoffMeta.textContent = "Stop to send transcript + last frame to chat";
		} else {
			const parts: string[] = [];
			if (hasTranscript) {
				const count = turns.filter((t) => t.text.trim().length > 0).length;
				parts.push(`${count} ${count === 1 ? "reply" : "replies"}`);
			}
			if (hasFrame) parts.push("last frame");
			handoffMeta.textContent = running
				? `Captured: ${parts.join(" + ")} (will stop & send)`
				: `Ready to send: ${parts.join(" + ")}`;
		}
	}

	function appendLog(text: string, cls: "sys" | "err" = "sys"): void {
		transcriptBox.querySelector(".omni-empty")?.remove();
		currentTurnEl = null;
		lastResponseNum = null;
		transcriptBox.append(
			el("div", { class: `omni-turn ${cls}` }, el("span", { class: "omni-ts" }, nowStamp()), text),
		);
		transcriptBox.scrollTop = transcriptBox.scrollHeight;
	}

	function appendModelText(chunk: string, responseId: string): void {
		transcriptBox.querySelector(".omni-empty")?.remove();
		const numStr =
			String(responseId || "")
				.split("_")
				.pop() ?? "";
		const num = /^\d+$/.test(numStr) ? Number.parseInt(numStr, 10) : null;
		let targetEl = currentTurnEl;
		if (!targetEl || (num !== null && lastResponseNum !== null && num !== lastResponseNum + 1)) {
			const ts = nowStamp();
			const body = el("span", {});
			transcriptBox.append(
				el("div", { class: "omni-turn" }, el("span", { class: "omni-ts" }, ts), body),
			);
			targetEl = body;
			currentTurnEl = body;
			turns.push({ time: ts, text: "" });
		}
		if (num !== null) lastResponseNum = num;
		const currentText = targetEl.textContent ?? "";
		const needsSpace =
			currentText.length > 0 &&
			!/\s$/.test(currentText) &&
			!/^[\s,.?!;:'")\]}]/.test(chunk) &&
			/[A-Za-z0-9]$/.test(currentText) &&
			/^[A-Za-z0-9]/.test(chunk);
		const joined = (needsSpace ? " " : "") + chunk;
		targetEl.textContent = currentText + joined;
		const lastTurn = turns[turns.length - 1];
		if (lastTurn) lastTurn.text = targetEl.textContent;
		transcriptBox.scrollTop = transcriptBox.scrollHeight;
		updateHandoffBar();
	}

	function stopPlayback(): void {
		for (const src of activeSources) {
			try {
				src.stop();
			} catch {
				// ignore already-stopped sources
			}
		}
		activeSources.clear();
		nextPlayTime = 0;
	}

	function playPcm24k(b64: string): void {
		if (!speakerEnabled || !audioCtx) return;
		const f32 = b64ToF32(b64);
		if (!f32.length) return;
		if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
		const buf = audioCtx.createBuffer(1, f32.length, 24000);
		buf.copyToChannel(f32 as Float32Array<ArrayBuffer>, 0);
		const src = audioCtx.createBufferSource();
		src.buffer = buf;
		src.connect(audioCtx.destination);
		const now = audioCtx.currentTime;
		if (nextPlayTime < now + 0.03) nextPlayTime = now + 0.05;
		src.start(nextPlayTime);
		nextPlayTime += buf.duration;
		activeSources.add(src);
		src.onended = () => activeSources.delete(src);
	}

	function captureJpegB64(): string | null {
		const vw = video.videoWidth;
		const vh = video.videoHeight;
		if (!vw || !vh || !ctx2d) return null;
		const maxSide = 448;
		const scale = Math.min(1, maxSide / Math.max(vw, vh));
		const w = Math.max(64, Math.round((vw * scale) / 16) * 16);
		const h = Math.max(64, Math.round((vh * scale) / 16) * 16);
		if (canvas.width !== w || canvas.height !== h) {
			canvas.width = w;
			canvas.height = h;
		}
		ctx2d.drawImage(video, 0, 0, w, h);
		const url = canvas.toDataURL("image/jpeg", 0.72);
		const b64 = url.slice(url.indexOf(",") + 1);
		if (!b64) return null;
		lastFrameB64 = b64;
		frameDot.classList.add("on");
		setTimeout(() => frameDot.classList.remove("on"), 220);
		updateHandoffBar();
		return b64;
	}

	function sendUnit(pcmF32: Float32Array, rms: number): void {
		if (!running || !sessionReady || !ws || ws.readyState !== WebSocket.OPEN) return;

		const pct = Math.min(100, Math.round(rms * 500));
		micFill.style.width = `${micEnabled ? pct : 0}%`;

		if (micEnabled && rms > 0.015 && !userSpokeOrUnlocked) {
			userSpokeOrUnlocked = true;
		}

		const pace = Number.parseInt(videoPace.value, 10);
		let frame: string | null = null;
		if (pendingSnap) {
			frame = captureJpegB64();
			pendingSnap = false;
		} else if (pace > 0 && unitSeq % pace === 0) {
			frame = captureJpegB64();
		}

		const forceListen = waitForSpeech.checked && !userSpokeOrUnlocked;
		const iid = `u${unitSeq++}`;
		const audioB64 = u8ToB64(new Uint8Array(pcmF32.buffer, pcmF32.byteOffset, pcmF32.byteLength));

		ws.send(
			JSON.stringify({
				type: "unit",
				input_id: iid,
				audio: audioB64,
				frame,
				force_listen: forceListen,
			}),
		);
	}

	function updateMicBtn(): void {
		micBtn.textContent = micEnabled ? "Mic On" : "Mic Off";
		micBtn.className = micEnabled ? "omni-btn omni-btn-on" : "omni-btn omni-btn-off";
		workletNode?.port.postMessage({ muted: !micEnabled });
		if (!micEnabled) micFill.style.width = "0%";
	}

	function updateSpkBtn(): void {
		spkBtn.textContent = speakerEnabled ? "Audio On" : "Muted";
		spkBtn.className = speakerEnabled ? "omni-btn omni-btn-on" : "omni-btn omni-btn-off";
		if (!speakerEnabled) stopPlayback();
	}

	async function startCameraAndMic(): Promise<void> {
		let stream: MediaStream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				video: { facingMode: { ideal: facingMode }, width: { ideal: 640 }, height: { ideal: 480 } },
				audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
			});
		} catch {
			stream = await navigator.mediaDevices.getUserMedia({
				video: { facingMode: { ideal: facingMode }, width: { ideal: 640 }, height: { ideal: 480 } },
				audio: false,
			});
			micEnabled = false;
			updateMicBtn();
			appendLog("Microphone unavailable — watching camera silently.", "sys");
		}
		mediaStream = stream;
		video.srcObject = stream;
		await video.play().catch(() => {});

		const audioTracks = stream.getAudioTracks();
		if (audioTracks.length && audioCtx?.audioWorklet) {
			try {
				await audioCtx.audioWorklet.addModule(`${OMNI_BASE}/pcm-worklet.js`);
				micSource = audioCtx.createMediaStreamSource(stream);
				workletNode = new AudioWorkletNode(audioCtx, "pcm-16k-processor");
				workletNode.port.postMessage({ muted: !micEnabled });
				workletNode.port.onmessage = (e: MessageEvent<{ pcm: Float32Array; rms: number }>) => {
					sendUnit(e.data.pcm, e.data.rms);
				};
				silentGain = audioCtx.createGain();
				silentGain.gain.value = 0;
				micSource.connect(workletNode);
				workletNode.connect(silentGain);
				silentGain.connect(audioCtx.destination);
				return;
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				appendLog(`AudioWorklet fallback: using silent timer (${msg})`, "sys");
			}
		}

		const silence = new Float32Array(16000);
		fallbackTimer = setInterval(() => sendUnit(silence, 0), 1000);
	}

	async function flipCamera(): Promise<void> {
		facingMode = facingMode === "environment" ? "user" : "environment";
		if (!mediaStream) return;
		try {
			for (const track of mediaStream.getVideoTracks()) {
				track.stop();
				mediaStream.removeTrack(track);
			}
			const next = await navigator.mediaDevices.getUserMedia({
				video: { facingMode: { ideal: facingMode }, width: { ideal: 640 }, height: { ideal: 480 } },
				audio: false,
			});
			const track = next.getVideoTracks()[0];
			if (track) {
				mediaStream.addTrack(track);
				video.srcObject = mediaStream;
				await video.play().catch(() => {});
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			appendLog(`Could not switch camera: ${msg}`, "err");
		}
	}

	async function refreshStatus(): Promise<void> {
		try {
			const r = await fetch(`${OMNI_BASE}/api/status`, { cache: "no-store" });
			if (!r.ok) throw new Error(`HTTP ${r.status}`);
			const st = (await r.json()) as StatusPayload;
			if (!st.server4_up) {
				setStatus("Server4 is off", "err");
			} else if (st.omni_active) {
				setStatus(`Warm · ${st.vram_gb ?? "?"} GB VRAM`, "live");
			} else {
				setStatus(`Server4 ready · ${st.vram_gb ?? "?"} GB VRAM`, "");
			}
		} catch {
			setStatus("Status unavailable", "err");
		}
	}

	async function stopSession(preserveFinalFrame = true): Promise<void> {
		if (!running) return;
		if (preserveFinalFrame) {
			captureJpegB64();
		}
		running = false;
		sessionReady = false;
		commentBtn.disabled = true;
		snapBtn.disabled = true;

		if (fallbackTimer) {
			clearInterval(fallbackTimer);
			fallbackTimer = null;
		}
		stopPlayback();

		if (ws) {
			const sock = ws;
			ws = null;
			try {
				if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: "stop" }));
				sock.close();
			} catch {
				// ignore socket close errors
			}
		}

		try {
			workletNode?.disconnect();
		} catch {}
		workletNode = null;
		try {
			micSource?.disconnect();
		} catch {}
		micSource = null;
		try {
			silentGain?.disconnect();
		} catch {}
		silentGain = null;
		if (audioCtx) {
			try {
				await audioCtx.close();
			} catch {}
			audioCtx = null;
		}
		if (mediaStream) {
			for (const t of mediaStream.getTracks()) t.stop();
			mediaStream = null;
		}
		video.srcObject = null;
		if (wakeLock) {
			try {
				await wakeLock.release();
			} catch {}
			wakeLock = null;
		}

		startBtn.textContent = "Start";
		startBtn.className = "omni-btn omni-btn-start";
		micFill.style.width = "0%";
		metricsText.textContent = "Stopped";
		updateHandoffBar();
		void refreshStatus();
	}

	async function startSession(): Promise<void> {
		if (running) return;
		running = true;
		sessionReady = false;
		userSpokeOrUnlocked = false;
		unitSeq = 0;
		pendingSnap = true;
		turns.length = 0;
		lastFrameB64 = null;
		currentTurnEl = null;
		lastResponseNum = null;
		if (transcriptBox.querySelector(".omni-turn")) transcriptBox.replaceChildren();
		updateHandoffBar();

		startBtn.textContent = "Stop";
		startBtn.className = "omni-btn omni-btn-stop";
		setStatus("Starting camera & audio…", "busy");

		const AudioCtxCtor =
			window.AudioContext ||
			(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (AudioCtxCtor) {
			audioCtx = new AudioCtxCtor();
			audioCtx.resume().catch(() => {});
			try {
				const b = audioCtx.createBuffer(1, 1, 24000);
				const s = audioCtx.createBufferSource();
				s.buffer = b;
				s.connect(audioCtx.destination);
				s.start(0);
			} catch {
				// ignore unlock failure
			}
		}

		const navWithWake = navigator as Navigator & {
			wakeLock?: { request(kind: "screen"): Promise<WakeLockSentinelLike> };
		};
		if (navWithWake.wakeLock) {
			navWithWake.wakeLock
				.request("screen")
				.then((wl) => {
					wakeLock = wl;
				})
				.catch(() => {});
		}

		try {
			await startCameraAndMic();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			appendLog(`Camera permission failed: ${msg}`, "err");
			await stopSession(false);
			return;
		}

		const proto = location.protocol === "https:" ? "wss:" : "ws:";
		const wsUrl = `${proto}//${location.host}${OMNI_BASE}/ws`;
		ws = new WebSocket(wsUrl);

		ws.onopen = () => {
			setStatus("Connecting to Server4…", "busy");
			ws?.send(
				JSON.stringify({
					type: "start",
					use_tts: replyMode.value === "voice",
					ncmoe: Number.parseInt(ncmoeSelect.value, 10),
					listen_prob_scale: Number.parseFloat(patienceSelect.value),
					system_prompt: promptInput.value.trim(),
				}),
			);
		};

		ws.onmessage = (e: MessageEvent<string>) => {
			const ev = JSON.parse(e.data) as Record<string, unknown>;
			const type = ev.type;
			if (type === "status" && typeof ev.message === "string") {
				setStatus(ev.message, "busy");
			} else if (type === "ready") {
				sessionReady = true;
				commentBtn.disabled = false;
				snapBtn.disabled = false;
				const vram = typeof ev.vram_gb === "number" ? `${ev.vram_gb} GB VRAM` : "";
				setStatus(vram ? `Live · ${vram}` : "Live", "live");
				metricsText.textContent = ev.use_tts ? "Voice+Text live" : "Text-only live";
				appendLog(
					`Connected (${ev.use_tts ? "Voice + Text" : "Text only"}, ${ev.ncmoe} RAM layers${vram ? `, ${vram}` : ""}).${
						waitForSpeech.checked ? " Speak to start, or tap Comment now." : ""
					}`,
					"sys",
				);
			} else if (type === "text" && typeof ev.text === "string") {
				appendModelText(ev.text, String(ev.response_id ?? ""));
			} else if (type === "audio" && typeof ev.audio === "string") {
				playPcm24k(ev.audio);
			} else if (type === "unit_done") {
				const lagMs = typeof ev.lag_ms === "number" ? ev.lag_ms : null;
				const lag = lagMs !== null ? `${(lagMs / 1000).toFixed(2)}s lag` : "ok";
				metricsText.textContent = `${lag} · ${typeof ev.state === "string" ? ev.state : "ok"}`;
			} else if (type === "backpressure") {
				metricsText.textContent = `Catching up (skipped ${String(ev.dropped ?? "unit")})`;
			} else if (type === "upstream_closed") {
				appendLog(`Session ended: ${String(ev.reason ?? "closed")}`, "err");
				void stopSession(true);
			} else if (type === "error") {
				appendLog(`Error: ${String(ev.message ?? "unknown")}`, "err");
				setStatus("Error", "err");
				if (!sessionReady) void stopSession(false);
			}
		};

		ws.onerror = () => {
			appendLog("WebSocket connection error.", "err");
		};

		ws.onclose = () => {
			if (running) void stopSession(true);
		};
	}

	// ── Wire controls ───────────────────────────────────────────────
	startBtn.onclick = () => {
		if (running) void stopSession(true);
		else void startSession();
	};
	flipBtn.onclick = () => {
		void flipCamera();
	};
	micBtn.onclick = () => {
		micEnabled = !micEnabled;
		updateMicBtn();
	};
	spkBtn.onclick = () => {
		speakerEnabled = !speakerEnabled;
		updateSpkBtn();
	};
	commentBtn.onclick = () => {
		userSpokeOrUnlocked = true;
		pendingSnap = true;
		appendLog("Asked model to comment on current view…", "sys");
	};
	snapBtn.onclick = () => {
		pendingSnap = true;
	};
	unloadBtn.onclick = async () => {
		if (running) await stopSession(true);
		setStatus("Unloading Server4 GPU…", "busy");
		try {
			await fetch(`${OMNI_BASE}/api/unload`, { method: "POST" });
			appendLog("Unloaded MiniCPM-o from Server4 GPU.", "sys");
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			appendLog(`Unload failed: ${msg}`, "err");
		}
		void refreshStatus();
	};

	const modal = mountModal(overlay, box, {
		label: "Live camera",
		initialFocus: startBtn,
		onDismiss: () => {
			if (activeModal === modal) activeModal = null;
			void stopSession(false);
		},
	});
	activeModal = modal;

	sendToChatBtn.onclick = async () => {
		if (sendingToChat) return;
		sendingToChat = true;
		updateHandoffBar();
		try {
			if (running) await stopSession(true);
			const transcript = formatOmniLiveTranscript(turns);
			const frameBlob = lastFrameB64 ? b64ToJpegBlob(lastFrameB64) : null;
			if (activeModal === modal) activeModal = null;
			modal.close();
			await onSendToChat({ transcript, frameBlob });
		} finally {
			sendingToChat = false;
		}
	};

	updateHandoffBar();
	void refreshStatus();
}
