/** An isolated Pi work chat and a replaceable local speech connection. */
import type { ClientMessage, ServerMessage } from "../shared/protocol.js";
import {
	OMNI_STATUS,
	type OmniAttachment,
	type OmniConfig,
	RELAY_MESSAGE,
	type RelayEvent,
} from "../shared/relay.js";
import { uploadFile } from "./api.js";
import { el, mountModal, uuid } from "./dom.js";
import { handleExtensionUiRequest } from "./extension-ui.js";
import { type OmniToolRequest, startOmniStream } from "./omni-stream.js";
import { encodeRelayVoice } from "./relay-voice.js";
import { state } from "./state.js";

const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 10_000];
const PI_CONNECT_TIMEOUT_MS = 6_000;
const PI_HANDSHAKE_TIMEOUT_MS = 10_000;
const PI_BOOT_TIMEOUT_MS = 20_000;
const PI_STALE_AFTER_MS = 40_000;
const PI_WATCHDOG_TICK_MS = 5_000;
const PI_RESUME_STALE_MS = 25_000;
const PI_RESUME_GRACE_MS = 1_000;
const PI_RESUME_TAKEOVER_WINDOW_MS = 2_000;
const MAX_STAGED_ATTACHMENTS = 4;

export function isOmniOpen(): boolean {
	return Boolean(document.getElementById("omni-assistant"));
}

export function openOmniAssistant(): void {
	if (isOmniOpen()) return;
	const {
		currentProvider: provider,
		currentModelId: modelId,
		currentThinking: thinkingLevel,
	} = state;
	if (!provider || !modelId) return;
	const initBase = { provider, modelId, thinkingLevel };
	const target = `${provider}/${modelId}`;
	const button = (label: string) => el("button", { type: "button", class: "omni-btn" }, label);
	const link = (label: string) => el("a", { target: "_blank", rel: "noopener" }, label);
	const dot = el("span", { class: "omni-dot busy" });
	const message = el("span", { role: "status" }, "Preparing work chat…");
	const lag = el("span", { class: "omni-handoff-meta" });
	const cameraBtn = button("Camera off");
	cameraBtn.setAttribute("aria-pressed", "false");
	const photoBtn = button("Photo");
	photoBtn.hidden = true;
	const clipBtn = button("Clip");
	clipBtn.hidden = true;
	clipBtn.setAttribute("aria-pressed", "false");
	const video = el("video", {
		class: "omni-preview",
		muted: true,
		playsInline: true,
		hidden: true,
		title: "Tap to resize camera preview",
	});
	video.onclick = () => {
		video.classList.toggle("is-expanded");
	};
	const transcript = el("div", {
		class: "omni-transcript",
		role: "log",
		"aria-label": "Live transcript",
	});
	const start = button("Start voice");
	start.disabled = true;
	start.classList.add("omni-btn-start");
	const pause = button("Pause mic");
	pause.disabled = true;
	pause.setAttribute("aria-pressed", "false");
	const quiet = button("Stop speaking");
	quiet.disabled = true;
	const work = link("Work chat ↗");
	work.hidden = true;
	const job = el("div", { class: "relay-job", "aria-live": "polite" });
	const cancel = button("Cancel job");
	const abort = button("Stop Pi turn");
	abort.hidden = true;
	const reconnect = button("Reconnect Pi");
	reconnect.hidden = true;
	const attachmentsBar = el("div", { class: "omni-attachments", hidden: true });
	const input = el("input", {
		type: "text",
		placeholder: "Request or correction for Pi",
		"aria-label": "Message to Pi",
		maxLength: 4000,
	});
	const submit = button("Ask Pi");
	submit.type = "submit";
	submit.disabled = true;
	const form = el("form", { class: "omni-action-row" }, input, submit);
	const privacy = el(
		"div",
		{ class: "omni-handoff-meta" },
		`Live voice and camera stay local. Only photos/clips you capture for Pi, work requests, context and reports are saved in Pi and may go to ${target} and worker providers. Closing voice leaves jobs running.`,
	);
	const box = el(
		"div",
		{ class: "omni-live-dialog omni-assistant" },
		el(
			"div",
			{ class: "omni-topbar" },
			el("h3", { class: "omni-title" }, "Omni Assistant"),
			el("span", { class: "omni-pill" }, "Experimental"),
		),
		el(
			"div",
			{ class: "omni-handoff" },
			el("div", { class: "omni-action-row" }, dot, message),
			lag,
		),
		video,
		el("div", { class: "omni-history" }, transcript, job),
		el(
			"div",
			{ class: "omni-dock" },
			el(
				"div",
				{ class: "omni-options" },
				el("div", { class: "omni-camera-controls" }, cameraBtn, photoBtn, clipBtn),
				el("div", { class: "omni-handoff" }, work, abort, reconnect),
			),
			el("div", { class: "omni-action-row" }, start, pause, quiet),
			attachmentsBar,
			form,
		),
	);
	let socket: WebSocket | undefined;
	let config: OmniConfig | undefined;
	let session: string | undefined;
	let started = false;
	let closed = false;
	let bfcacheSuspended = false;
	let piConnected = false;
	let piConnecting = false;
	let piTakenOver = false;
	let hadDetach = false;
	let retryFreshSession = false;
	let jobStopped = true;
	let cameraWanted = false;
	let cameraActive = false;
	let cameraSwitching = false;
	let photoBusy = false;
	let clipRecording = false;
	let clipUploading = false;
	let clipLabel = "Clip";
	let streamReady = false;
	let cameraToggleSupported = true;
	let lastPiMessageAt = 0;
	let hiddenSince = 0;
	let foregroundCatchUpUntil = 0;
	let reconnectAttempt = 0;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let connectTimer: ReturnType<typeof setTimeout> | undefined;
	let resumeTimer: ReturnType<typeof setTimeout> | undefined;
	let piWatchdog: ReturnType<typeof setInterval> | undefined;
	let stream: ReturnType<typeof startOmniStream> | undefined;
	let reply: HTMLElement | undefined;
	const uploadAbort = new AbortController();
	const stagedAttachments: OmniAttachment[] = [];
	const pending = new Map<string, (text: string) => void>();
	const delivered = new Set<string>();
	const status = (text: string, live = false) => {
		message.textContent = text;
		dot.className = `omni-dot ${live ? "live" : stream ? "busy" : ""}`;
	};
	function line(label: string, text: string) {
		reply = undefined;
		const body = el("span", {}, text);
		const follow = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 64;
		transcript.append(el("div", { class: "omni-turn" }, el("strong", {}, `${label}  `), body));
		if (follow) transcript.scrollTop = transcript.scrollHeight;
		return body;
	}
	function clearTimers() {
		if (reconnectTimer) clearTimeout(reconnectTimer);
		if (connectTimer) clearTimeout(connectTimer);
		if (resumeTimer) clearTimeout(resumeTimer);
		reconnectTimer = connectTimer = resumeTimer = undefined;
	}
	function stopWatchdog() {
		if (piWatchdog) {
			clearInterval(piWatchdog);
			piWatchdog = undefined;
		}
	}
	function startWatchdog() {
		if (piWatchdog || closed) return;
		piWatchdog = setInterval(() => {
			if (closed || bfcacheSuspended || !piConnected || document.hidden) return;
			if (Date.now() - lastPiMessageAt < PI_STALE_AFTER_MS) return;
			clearTimers();
			closeSocket();
			piConnected = false;
			piConnecting = false;
			abort.hidden = true;
			hadDetach = true;
			syncPiControls();
			if (!stream) status("Pi connection stalled · reconnecting…");
			scheduleReconnect();
		}, PI_WATCHDOG_TICK_MS);
	}
	function closeSocket() {
		const old = socket;
		socket = undefined;
		if (old) {
			old.onopen = old.onclose = old.onmessage = null;
			old.close();
		}
	}
	function renderAttachments() {
		attachmentsBar.replaceChildren();
		attachmentsBar.hidden = stagedAttachments.length === 0;
		for (const att of stagedAttachments) {
			const removeBtn = el(
				"button",
				{
					type: "button",
					class: "omni-btn omni-att-remove",
					"aria-label": `Remove ${att.kind}`,
				},
				"×",
			);
			removeBtn.onclick = () => {
				const idx = stagedAttachments.indexOf(att);
				if (idx >= 0) stagedAttachments.splice(idx, 1);
				renderAttachments();
			};
			const parts: (HTMLElement | string)[] = [];
			if (att.kind === "photo") {
				parts.push(el("img", { class: "omni-att-thumb", src: att.url, alt: "" }));
			}
			parts.push(el("span", {}, att.kind === "photo" ? "Photo" : "Video clip"));
			parts.push(removeBtn);
			attachmentsBar.append(el("span", { class: "omni-att-chip" }, ...parts));
		}
	}
	function addStagedAttachment(att: OmniAttachment) {
		stagedAttachments.push(att);
		while (stagedAttachments.length > MAX_STAGED_ATTACHMENTS) stagedAttachments.shift();
		renderAttachments();
	}
	function takeStagedAttachments(): OmniAttachment[] {
		if (!stagedAttachments.length) return [];
		const taken = stagedAttachments.splice(0);
		renderAttachments();
		return taken;
	}
	async function uploadCapturedFile(file: File, kind: "photo" | "video"): Promise<OmniAttachment> {
		const res = await uploadFile(file, undefined, uploadAbort.signal);
		return {
			url: res.url,
			kind,
			filename: res.filename || file.name,
			mimeType: res.mimeType || file.type || (kind === "photo" ? "image/jpeg" : "video/webm"),
		};
	}
	function syncCameraControl() {
		const on = stream ? cameraActive : cameraWanted;
		const liveCamera = Boolean(stream && streamReady && !stream.isPaused() && cameraActive);
		cameraBtn.textContent = on ? "Camera on" : "Camera off";
		cameraBtn.setAttribute("aria-pressed", String(on));
		cameraBtn.classList.toggle("omni-btn-on", on);
		cameraBtn.disabled =
			closed ||
			cameraSwitching ||
			photoBusy ||
			clipUploading ||
			(stream ? !streamReady || stream.isPaused() || !cameraToggleSupported : false);
		photoBtn.hidden = !liveCamera;
		photoBtn.textContent = photoBusy ? "Saving…" : "Photo";
		photoBtn.disabled = closed || !liveCamera || photoBusy || clipRecording || clipUploading;
		clipBtn.hidden = !liveCamera && !clipRecording && !clipUploading;
		clipBtn.textContent = clipRecording ? clipLabel : clipUploading ? "Uploading…" : "Clip";
		clipBtn.classList.toggle("omni-btn-stop", clipRecording);
		clipBtn.setAttribute("aria-pressed", String(clipRecording));
		clipBtn.disabled = closed || photoBusy || clipUploading || (!clipRecording && !liveCamera);
		const showVideo = Boolean(stream && !stream.isPaused() && on);
		video.hidden = !showVideo;
		if (!showVideo) video.classList.remove("is-expanded");
	}
	function syncPiControls() {
		start.disabled = closed || !config;
		submit.disabled = closed || !config || !piConnected;
		cancel.disabled = closed || !piConnected || jobStopped;
		reconnect.hidden = closed || !config || piConnected;
		reconnect.disabled = piConnecting;
		reconnect.textContent = piConnecting ? "Reconnecting Pi…" : "Reconnect Pi";
		syncCameraControl();
	}
	function send(msg: ClientMessage): boolean {
		if (socket?.readyState !== WebSocket.OPEN) return false;
		socket.send(JSON.stringify(msg));
		return true;
	}
	const command = (text: string) => send({ type: "prompt", text: `/relay ${text}` });
	function ended(error?: string) {
		stream = undefined;
		streamReady = false;
		cameraActive = false;
		cameraSwitching = false;
		photoBusy = false;
		clipRecording = false;
		clipUploading = false;
		clipLabel = "Clip";
		cameraToggleSupported = true;
		reply = undefined;
		pending.clear();
		status(
			error === undefined
				? "Voice off · work continues"
				: `${error.trim().replace(/([^.!?])$/, "$1.")} Tap Start voice to retry.`,
		);
		if (error !== undefined) dot.className = "omni-dot err";
		lag.textContent = "";
		quiet.disabled = pause.disabled = true;
		pause.textContent = "Pause mic";
		pause.setAttribute("aria-pressed", "false");
		pause.className = "omni-btn";
		start.className = "omni-btn omni-btn-start";
		start.textContent = "Start voice";
		syncCameraControl();
	}
	function scheduleReconnect() {
		if (
			closed ||
			bfcacheSuspended ||
			!config ||
			piConnected ||
			piConnecting ||
			piTakenOver ||
			document.hidden
		)
			return;
		if (reconnectTimer) return;
		const delay = RECONNECT_BACKOFF_MS[Math.min(reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)];
		reconnectAttempt++;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = undefined;
			connectPi();
		}, delay);
	}
	function connectPi(options?: { fresh?: boolean; force?: boolean }) {
		if (closed || bfcacheSuspended) return;
		if (!options?.force && (piConnected || piConnecting)) return;
		clearTimers();
		closeSocket();
		if (options?.fresh) {
			session = undefined;
			started = false;
		}
		piConnected = false;
		piConnecting = true;
		piTakenOver = false;
		retryFreshSession = false;
		syncPiControls();
		if (config && !stream) status("Reconnecting to Pi…");
		const ws = new WebSocket(
			`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat`,
		);
		socket = ws;
		const armConnectTimeout = (timeoutMs: number) => {
			if (connectTimer) clearTimeout(connectTimer);
			connectTimer = setTimeout(() => {
				connectTimer = undefined;
				if (closed || socket !== ws || piConnected) return;
				closeSocket();
				piConnecting = false;
				syncPiControls();
				if (!config) disconnect("Pi connection timed out · reopen Omni Assistant");
				else {
					if (!stream) status("Pi connection timed out · reconnecting…");
					scheduleReconnect();
				}
			}, timeoutMs);
		};
		armConnectTimeout(PI_CONNECT_TIMEOUT_MS);
		ws.onopen = () => {
			if (closed || socket !== ws) return;
			// Keep connectTimer armed until application-level ready completes.
			armConnectTimeout(config ? PI_HANDSHAKE_TIMEOUT_MS : PI_BOOT_TIMEOUT_MS);
			lastPiMessageAt = Date.now();
			send({
				type: "init",
				...(session ? { sessionId: session } : {}),
				...initBase,
			});
		};
		ws.onclose = (event) => {
			if (closed || socket !== ws) return;
			clearTimers();
			socket = undefined;
			piConnecting = false;
			piConnected = false;
			abort.hidden = true;
			if (!config) return disconnect("Pi disconnected · reopen Omni Assistant");
			const takenOver = piTakenOver || event.code === 4001;
			if (takenOver && !document.hidden && Date.now() <= foregroundCatchUpUntil) {
				foregroundCatchUpUntil = 0;
				piTakenOver = false;
				hadDetach = true;
				connectPi({ force: true });
				return;
			}
			piTakenOver = takenOver;
			hadDetach = true;
			syncPiControls();
			if (retryFreshSession) {
				retryFreshSession = false;
				connectPi({ fresh: true });
				return;
			}
			if (takenOver) {
				if (!stream) status("Pi opened in another tab · tap Reconnect Pi");
				line(
					"Pi detached",
					"Work chat was opened in another tab. Return here or tap Reconnect Pi to reattach.",
				);
				return;
			}
			if (!stream) status("Pi disconnected · reconnecting…");
			scheduleReconnect();
		};
		ws.onmessage = ({ data }) => {
			if (closed || socket !== ws) return;
			lastPiMessageAt = Date.now();
			try {
				receive(JSON.parse(data));
			} catch (error) {
				if (!config) disconnect(String(error));
				else line("Pi error", String(error));
			}
		};
	}
	start.onclick = () => {
		if (stream) return stream.stop();
		if (!config || closed) return;
		if (!piConnected && !piConnecting) connectPi();
		start.textContent = "Stop voice";
		start.className = "omni-btn omni-btn-stop";
		streamReady = false;
		cameraToggleSupported = true;
		cameraSwitching = false;
		cameraActive = cameraWanted;
		pause.disabled = true;
		pause.textContent = "Pause mic";
		pause.setAttribute("aria-pressed", "false");
		pause.className = "omni-btn";
		quiet.disabled = false;
		status("Starting microphone…");
		try {
			stream = startOmniStream(config, video, cameraWanted, {
				line,
				status,
				ready: (caps) => {
					streamReady = true;
					cameraToggleSupported = caps?.optionalVideoFrames !== false;
					pause.disabled = false;
					syncCameraControl();
				},
				camera: (on) => {
					cameraActive = on;
					cameraWanted = on;
					syncCameraControl();
				},
				paused: (isPaused) => {
					pause.disabled = false;
					pause.textContent = isPaused ? "Resume mic" : "Pause mic";
					pause.setAttribute("aria-pressed", String(isPaused));
					pause.classList.toggle("omni-btn-on", isPaused);
					quiet.disabled = isPaused;
					syncCameraControl();
				},
				ended,
				lag: (text) => {
					lag.textContent = text;
				},
				delta: (text) => {
					reply ??= line("Omni", "");
					const follow =
						transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 64;
					reply.textContent += text;
					if (follow) transcript.scrollTop = transcript.scrollHeight;
				},
				turn: () => {
					reply = undefined;
				},
				request(id, payload, result) {
					if (!piConnected) {
						if (document.hidden || piTakenOver) {
							result(
								piTakenOver
									? "Pi is currently open in another tab. Ask the user to return to Omni Assistant or tap Reconnect Pi, then try again."
									: "Omni Assistant is in the background and Pi is disconnected. Wait until the user returns and try again.",
							);
							return;
						}
						if (!piConnecting) connectPi();
						line("Pi", "Reconnecting to Pi…");
						result("Pi is reconnecting right now. Wait a moment and try again.");
						return;
					}
					const dispatch = (
						callId: string,
						callPayload: OmniToolRequest,
						attachments: OmniAttachment[],
						replyFn?: (text: string) => void,
					) => {
						const wirePayload = attachments.length ? { ...callPayload, attachments } : callPayload;
						if (replyFn) pending.set(callId, replyFn);
						if (!command(`omni-call ${callId} ${encodeRelayVoice(wirePayload)}`)) {
							if (replyFn) pending.delete(callId);
							if (!document.hidden && !piTakenOver && !piConnecting) connectPi();
							replyFn?.("Pi is reconnecting right now. Wait a moment and try again.");
							return false;
						}
						return true;
					};
					const args =
						payload.arguments && typeof payload.arguments === "object"
							? (payload.arguments as Record<string, unknown>)
							: undefined;
					const isPiTool = payload.name === "ask_pi" || payload.name === "delegate_task";
					const capture =
						isPiTool && (args?.capture === "photo" || args?.capture === "video")
							? args.capture
							: undefined;
					if (capture === "photo") {
						if (!stream?.isCameraOn()) {
							if (stagedAttachments.some((a) => a.kind === "photo")) {
								dispatch(id, payload, takeStagedAttachments(), result);
								return;
							}
							result(
								"The camera is off. Ask the user to tap Camera off to turn the camera on first, then try again.",
							);
							return;
						}
						photoBusy = true;
						syncCameraControl();
						void stream
							.capturePhoto()
							.then((file) => uploadCapturedFile(file, "photo"))
							.then((att) => {
								if (closed) return;
								if (!piConnected) {
									if (!document.hidden && !piTakenOver && !piConnecting) connectPi();
									result("Pi is reconnecting right now. Wait a moment and try again.");
									return;
								}
								line("Camera", "Photo captured · sent to Pi");
								const attachments = [...takeStagedAttachments(), att].slice(
									-MAX_STAGED_ATTACHMENTS,
								);
								dispatch(id, payload, attachments, result);
							})
							.catch((error) => {
								if (closed) return;
								const detail = error instanceof Error ? error.message : String(error);
								line("Camera", `Photo capture failed: ${detail}`);
								result(`Could not capture photo: ${detail}`);
							})
							.finally(() => {
								photoBusy = false;
								syncCameraControl();
							});
						return;
					}
					if (capture === "video") {
						if (!stream?.isCameraOn()) {
							if (stagedAttachments.some((a) => a.kind === "video")) {
								dispatch(id, payload, takeStagedAttachments(), result);
								return;
							}
							result(
								"The camera is off. Ask the user to tap Camera off to turn the camera on first to record a video clip.",
							);
							return;
						}
						if (stream.isRecordingClip()) {
							result("A video clip is already recording. Wait for it to finish or tap Stop clip.");
							return;
						}
						const seconds = Math.min(
							15,
							Math.max(
								2,
								Math.round(typeof args?.duration_seconds === "number" ? args.duration_seconds : 5),
							),
						);
						const activeStream = stream;
						let clip: ReturnType<typeof activeStream.recordClip>;
						try {
							clipRecording = true;
							clipLabel = `Stop clip (0/${seconds}s)`;
							syncCameraControl();
							clip = activeStream.recordClip(seconds, (elapsed, max) => {
								clipLabel = `Stop clip (${elapsed}/${max}s)`;
								syncCameraControl();
							});
						} catch (error) {
							clipRecording = false;
							clipLabel = "Clip";
							syncCameraControl();
							const detail = error instanceof Error ? error.message : String(error);
							line("Camera", `Video capture failed: ${detail}`);
							result(`Could not record video clip: ${detail}`);
							return;
						}
						line("Camera", `Recording ${seconds}s video clip for Pi…`);
						result(
							`Recording a ${seconds}-second video clip now. Tell the user to hold steady; it will be sent to Pi automatically when finished.`,
						);
						void clip.promise
							.then(async (file) => {
								clipRecording = false;
								clipUploading = true;
								syncCameraControl();
								const att = await uploadCapturedFile(file, "video");
								if (closed) return;
								if (!piConnected) {
									addStagedAttachment(att);
									line("Camera", "Video clip saved · reconnect Pi to send it");
									stream?.report("Video clip was saved, but Pi is disconnected right now.");
									return;
								}
								const attachments = [...takeStagedAttachments(), att].slice(
									-MAX_STAGED_ATTACHMENTS,
								);
								const sentOk = dispatch(uuid(), payload, attachments);
								if (sentOk) {
									line("Camera", "Video clip uploaded · sent to Pi");
								} else {
									addStagedAttachment(att);
									line("Camera", "Video clip saved · Pi reconnecting");
								}
							})
							.catch((error) => {
								if (closed) return;
								const detail = error instanceof Error ? error.message : String(error);
								line("Camera", `Video capture failed: ${detail}`);
								stream?.report(`Video clip could not be sent: ${detail}`);
							})
							.finally(() => {
								clipRecording = false;
								clipUploading = false;
								clipLabel = "Clip";
								syncCameraControl();
							});
						return;
					}
					const attachments = isPiTool ? takeStagedAttachments() : [];
					dispatch(id, payload, attachments, result);
				},
			});
			syncCameraControl();
		} catch (error) {
			ended(String(error));
		}
	};
	cameraBtn.onclick = () => {
		if (closed || cameraBtn.disabled) return;
		if (!stream) {
			cameraWanted = !cameraWanted;
			syncCameraControl();
			return;
		}
		const current = stream;
		cameraSwitching = true;
		syncCameraControl();
		void current.setCamera(!cameraActive).finally(() => {
			if (stream === current) {
				cameraSwitching = false;
				syncCameraControl();
			}
		});
	};
	photoBtn.onclick = () => {
		if (closed || !stream || photoBtn.disabled) return;
		const current = stream;
		photoBusy = true;
		syncCameraControl();
		void current
			.capturePhoto()
			.then((file) => uploadCapturedFile(file, "photo"))
			.then((att) => {
				if (closed) return;
				addStagedAttachment(att);
				line("Camera", "Photo ready · send with Ask Pi or a voice request");
			})
			.catch((error) => {
				if (closed) return;
				line("Camera", error instanceof Error ? error.message : String(error));
			})
			.finally(() => {
				photoBusy = false;
				syncCameraControl();
			});
	};
	clipBtn.onclick = () => {
		if (closed || !stream || clipBtn.disabled) return;
		if (clipRecording && stream.isRecordingClip()) {
			stream.stopClip();
			return;
		}
		const current = stream;
		clipRecording = true;
		clipLabel = "Stop clip (0/15s)";
		syncCameraControl();
		let clip: ReturnType<typeof current.recordClip>;
		try {
			clip = current.recordClip(15, (elapsed, max) => {
				clipLabel = `Stop clip (${elapsed}/${max}s)`;
				syncCameraControl();
			});
		} catch (error) {
			clipRecording = false;
			clipLabel = "Clip";
			syncCameraControl();
			line("Camera", error instanceof Error ? error.message : String(error));
			return;
		}
		line("Camera", "Recording video clip (up to 15s) · tap Stop clip to finish");
		void clip.promise
			.then(async (file) => {
				clipRecording = false;
				clipUploading = true;
				syncCameraControl();
				const att = await uploadCapturedFile(file, "video");
				if (closed) return;
				addStagedAttachment(att);
				line("Camera", "Video clip ready · send with Ask Pi or a voice request");
			})
			.catch((error) => {
				if (closed) return;
				line("Camera", error instanceof Error ? error.message : String(error));
			})
			.finally(() => {
				clipRecording = false;
				clipUploading = false;
				clipLabel = "Clip";
				syncCameraControl();
			});
	};
	pause.onclick = () => {
		if (!stream || pause.disabled) return;
		pause.disabled = true;
		cameraBtn.disabled = true;
		photoBtn.disabled = true;
		clipBtn.disabled = true;
		void (stream.isPaused() ? stream.resume() : stream.pause());
	};
	quiet.onclick = () => {
		if (!stream || stream.isPaused()) return;
		stream.interrupt();
		status("Listening · speech interrupted", true);
	};
	cancel.onclick = () => {
		if (!piConnected) return;
		cancel.disabled = true;
		line("Pi", "Cancellation requested. Completed effects cannot be undone.");
		command("cancel");
	};
	abort.onclick = () => {
		if (!piConnected) return;
		send({ type: "abort" });
		line("Pi", "Stopping the current Pi turn only. Workers may continue.");
	};
	reconnect.onclick = () => {
		if (closed || !config) return;
		connectPi({ force: true });
	};
	form.onsubmit = (event) => {
		event.preventDefault();
		const text = input.value.trim();
		if ((!text && !stagedAttachments.length) || !config || !piConnected || closed) return;
		const attachments = stagedAttachments.slice();
		const wire = attachments.length ? { text, attachments } : { text };
		stream?.interrupt();
		const attNote = attachments.length
			? ` [${attachments.map((a) => (a.kind === "photo" ? "photo" : "video clip")).join(", ")}]`
			: "";
		line("You → Pi", `${text || "Inspect attached media"}${attNote}`);
		if (!command(`omni-text ${uuid()} ${encodeRelayVoice(wire)}`)) {
			line("Pi", "Not connected to Pi. Reconnecting…");
			connectPi({ force: true });
			return;
		}
		if (attachments.length) takeStagedAttachments();
		input.value = "";
	};
	function finish(id: string, text: string) {
		pending.get(id)?.(text);
		pending.delete(id);
	}
	function shutdown() {
		closed = true;
		bfcacheSuspended = false;
		hiddenSince = 0;
		foregroundCatchUpUntil = 0;
		uploadAbort.abort();
		stagedAttachments.length = 0;
		renderAttachments();
		stopWatchdog();
		clearTimers();
		stream?.stop();
		closeSocket();
		piConnected = piConnecting = false;
		syncPiControls();
		pause.disabled = abort.disabled = true;
	}
	function disconnect(reason: string) {
		if (closed) return;
		shutdown();
		status(reason);
		dot.className = "omni-dot err";
		line(
			"Disconnected",
			"Work may still be running. Check the work chat before repeating a request.",
		);
	}
	function relay(event: RelayEvent) {
		switch (event.kind) {
			case "ready":
				if (!started) return;
				if (!config) {
					if (!event.omni?.system_prompt || !event.omni.tools?.length || event.model !== target)
						return disconnect("Omni Assistant is not available with the selected Pi model.");
					config = event.omni;
				}
				if (connectTimer) {
					clearTimeout(connectTimer);
					connectTimer = undefined;
				}
				piConnecting = false;
				piConnected = true;
				piTakenOver = false;
				reconnectAttempt = 0;
				syncPiControls();
				if (hadDetach) {
					hadDetach = false;
					line("Pi", "Reconnected to work chat.");
				}
				if (!stream) status("Ready · microphone off");
				break;
			case "error":
				if (!config) return disconnect(event.text);
				line("Pi error", event.text);
				break;
			case "voice_pending":
				work.hidden = false;
				line("Pi", "Request queued · you can keep talking");
				finish(event.id, "Queued for Pi. No outcome yet. Keep talking until an update arrives.");
				break;
			case "voice_result":
				if (delivered.has(event.id)) return;
				delivered.add(event.id);
				work.hidden = false;
				line(event.error ? "Pi error" : event.report ? "Worker update" : "Pi", event.text);
				if (pending.has(event.id)) finish(event.id, event.text);
				else stream?.report(event.text);
				break;
			case "job": {
				job.replaceChildren();
				if (event.uncertain) job.append("Submission uncertain · inspect work before retrying.");
				jobStopped = !event.job || event.job.status === "stopped";
				if (!event.job) return;
				const { id, title, status, summary } = event.job;
				const worker = link(`${title}\u00a0↗`);
				worker.href = `/s/${encodeURIComponent(id)}`;
				cancel.disabled = !piConnected || jobStopped;
				job.append(
					el(
						"div",
						{ class: "omni-handoff" },
						el(
							"div",
							{},
							worker,
							el(
								"div",
								{ class: "omni-handoff-meta" },
								`Last recorded: ${status.replaceAll("_", " ")} · not live`,
							),
						),
						cancel,
					),
				);
				if (summary)
					job.append(el("details", {}, el("summary", {}, "Worker report"), el("p", {}, summary)));
				break;
			}
		}
	}
	function replayTranscript(messages: unknown[]) {
		const relayEvents: RelayEvent[] = [];
		for (const msg of messages) {
			const m = msg as {
				customType?: string;
				details?: RelayEvent;
				_acbInactiveBranch?: boolean;
			};
			if (m._acbInactiveBranch || m.customType !== RELAY_MESSAGE || !m.details) continue;
			relayEvents.push(m.details);
		}
		const resultIds = new Set(
			relayEvents.filter((ev) => ev.kind === "voice_result").map((ev) => ev.id),
		);
		let latestJob: Extract<RelayEvent, { kind: "job" }> | undefined;
		for (const ev of relayEvents) {
			if (ev.kind === "voice_pending" && pending.has(ev.id) && !resultIds.has(ev.id)) relay(ev);
			else if (ev.kind === "voice_result") relay(ev);
			else if (ev.kind === "job") latestJob = ev;
		}
		if (latestJob) relay(latestJob);
	}
	function receive(wire: ServerMessage) {
		if (wire.type === "ping") return;
		if (wire.type === "ready") {
			if (!session) {
				if (!wire.sessionId || wire.sessionId === state.sessionId) {
					if (!config) return disconnect("Expected an isolated Pi chat");
					closeSocket();
					piConnecting = false;
					syncPiControls();
					line("Pi error", "Expected an isolated Pi chat");
					return;
				}
				session = wire.sessionId;
				work.href = `/s/${encodeURIComponent(session)}`;
				send({ type: "getCapabilities" });
				return;
			}
			if (wire.sessionId !== session) {
				closeSocket();
				piConnecting = false;
				syncPiControls();
				line("Pi error", "Reattached to an unexpected Pi chat");
				return;
			}
			if (connectTimer) {
				clearTimeout(connectTimer);
				connectTimer = undefined;
			}
			piConnecting = false;
			piConnected = true;
			piTakenOver = false;
			reconnectAttempt = 0;
			abort.hidden = !wire.isStreaming;
			syncPiControls();
			if (hadDetach) {
				hadDetach = false;
				line("Pi", "Reconnected to work chat.");
			}
			if (!stream) status("Ready · microphone off");
			if (!work.hidden) command("status");
		} else if (wire.type === "capabilities" && session && !started) {
			if (!wire.commands.some((c) => c.name === "relay")) {
				if (!config) return disconnect("Pi voice extension unavailable");
				closeSocket();
				piConnecting = false;
				syncPiControls();
				line("Pi error", "Pi voice extension unavailable");
				return;
			}
			started = true;
			command(`omni-start ${target} ${thinkingLevel}`);
		} else if (wire.type === "transcript") {
			if (wire.sessionId === session && Array.isArray(wire.messages))
				replayTranscript(wire.messages);
		} else if (wire.type === "error") {
			if (!config) return disconnect(wire.message);
			if (/opened in another tab/i.test(wire.message)) {
				piTakenOver = true;
				return;
			}
			if (!piConnected && session && work.hidden && /no longer exists/i.test(wire.message)) {
				retryFreshSession = true;
				return;
			}
			line("Pi error", wire.message);
		} else if (wire.type === "event") {
			const e = wire.event;
			const message = e.message as { customType?: string; details?: RelayEvent } | undefined;
			if (e.type === "message_end" && message?.customType === RELAY_MESSAGE && message.details)
				relay(message.details);
			if (e.type === "agent_start") abort.hidden = false;
			if (e.type === "agent_end") abort.hidden = true;
			if (e.type === "tool_execution_start") line("Pi tool", String(e.toolName));
			if (e.type === "response" && e.success === false) {
				if (!config) return disconnect(String(e.error));
				line("Pi error", String(e.error || "Pi command failed"));
			}
			if (e.type !== "extension_ui_request") return;
			if (
				e.method === "setStatus" &&
				e.statusKey === OMNI_STATUS &&
				typeof e.statusText === "string"
			) {
				const { id, text } = JSON.parse(e.statusText);
				line("Tool result", text);
				finish(id, text);
			} else if (e.method === "editor") {
				send({ type: "extensionUiResponse", id: String(e.id), cancelled: true });
				line("Pi", "Editor unsupported here. Use the work chat.");
			} else if (e.method === "notify") line("Pi", String(e.message));
			else
				handleExtensionUiRequest(
					{ ...e, id: String(e.id), method: String(e.method) },
					(id, response) => send({ type: "extensionUiResponse", id, ...response }),
				);
		}
	}
	connectPi();
	startWatchdog();
	const visibility = () => {
		if (document.hidden) {
			if (!hiddenSince) hiddenSince = Date.now();
			foregroundCatchUpUntil = 0;
			// Before the first ready, no reconnect path exists to replace the handshake timer.
			if (config) clearTimers();
			if (!stream?.isPaused()) stream?.stop();
			return;
		}
		if (closed || bfcacheSuspended || !config) return;
		if (hiddenSince) {
			hiddenSince = 0;
			foregroundCatchUpUntil = Date.now() + PI_RESUME_TAKEOVER_WINDOW_MS;
		}
		if (!piConnected) {
			foregroundCatchUpUntil = 0;
			connectPi({ force: piConnecting });
			return;
		}
		if (resumeTimer) clearTimeout(resumeTimer);
		resumeTimer = setTimeout(() => {
			resumeTimer = undefined;
			if (
				!closed &&
				!bfcacheSuspended &&
				piConnected &&
				Date.now() - lastPiMessageAt >= PI_RESUME_STALE_MS
			) {
				connectPi({ force: true });
			}
		}, PI_RESUME_GRACE_MS);
	};
	const online = () => {
		if (
			!closed &&
			!bfcacheSuspended &&
			config &&
			!piConnected &&
			!piConnecting &&
			!piTakenOver &&
			!document.hidden
		) {
			connectPi();
		}
	};
	const onPageHide = (event: PageTransitionEvent) => {
		if (closed) return;
		if (event?.persisted) {
			bfcacheSuspended = true;
			hiddenSince = 0;
			foregroundCatchUpUntil = 0;
			stopWatchdog();
			clearTimers();
			stream?.stop();
			closeSocket();
			piConnected = piConnecting = false;
			abort.hidden = true;
			syncPiControls();
			return;
		}
		shutdown();
	};
	const onPageShow = (event: PageTransitionEvent) => {
		if (closed || !bfcacheSuspended || !event?.persisted) return;
		bfcacheSuspended = false;
		startWatchdog();
		connectPi({ fresh: !config, force: true });
	};
	document.addEventListener("visibilitychange", visibility);
	window.addEventListener("online", online);
	window.addEventListener("pagehide", onPageHide);
	window.addEventListener("pageshow", onPageShow);
	// Android keyboards can shrink only the visual viewport, leaving 100dvh unchanged.
	const overlay = el("div", { id: "omni-assistant" }, box);
	const viewport = window.visualViewport;
	const fitViewport = () => {
		if (viewport?.scale !== 1) return;
		overlay.style.top = `${viewport.offsetTop}px`;
		overlay.style.height = `${viewport.height}px`;
	};
	fitViewport();
	viewport?.addEventListener("resize", fitViewport);
	viewport?.addEventListener("scroll", fitViewport);
	mountModal(overlay, box, {
		onDismiss() {
			shutdown();
			viewport?.removeEventListener("resize", fitViewport);
			viewport?.removeEventListener("scroll", fitViewport);
			document.removeEventListener("visibilitychange", visibility);
			window.removeEventListener("online", online);
			window.removeEventListener("pagehide", onPageHide);
			window.removeEventListener("pageshow", onPageShow);
		},
	});
	line(
		"MiniCPM-o 5.5",
		"Start voice, then speak naturally. Try “What time is it in London?” or “Ask a worker to compare…” Use Ask Pi for exact instructions or corrections.",
	);
	transcript.append(privacy);
}
