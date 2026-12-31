/** One disposable MiniCPM connection. No job ownership, retries or chat history. */
import type { OmniConfig } from "../shared/relay.js";
import {
	type ConversationCapture,
	captureConversation,
	settleAudioTransition,
} from "./conversation-capture.js";
import { uuid } from "./dom.js";
import {
	type CameraClipRecorder,
	cameraJpeg,
	captureCameraPhoto,
	OmniSpeaker,
	startCameraClip,
	u8ToB64,
} from "./omni-media.js";
import { createRelayWakeLock } from "./relay-wake-lock.js";

/** Max silence after opening WS / sending start before any bridge status or ready frame. */
const VOICE_OPEN_SILENT_MS = 20_000;
/** Allow a 30s profile release, 120s GPU start and 90s init, with progress between stages. */
const VOICE_BOOT_PROGRESS_MS = 135_000;
const VOICE_BOOT_MAX_MS = 270_000;
/** Active unpaused units normally commit within bridge MAX_LAG (8 s). */
const VOICE_STALL_MS = 25_000;
const VOICE_WATCHDOG_TICK_MS = 5_000;
const MAX_QUEUED_REPORTS = 64;
/** While Omni is speaking, require stronger sustained speech before cutting playback. */
const BARGE_IN_PROB = 0.8;
const BARGE_IN_MIN_RMS = 0.01;
const BARGE_IN_DUCK_MS = 160;
const BARGE_IN_CONFIRM_MS = 380;
/** Only advance lastSpeech on solid speech frames so trailing breaths do not clip reply starts. */
const SPEECH_TRACK_PROB = 0.65;
/** Failsafe: close an active user turn if VAD misses onSpeechEnd after sustained silence. */
const USER_TURN_SILENCE_FALLBACK_MS = 900;

function frameRms(samples: Float32Array): number {
	if (!samples.length) return 0;
	let sum = 0;
	for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
	return Math.sqrt(sum / samples.length);
}

interface ToolCall {
	tool_call_id: string;
	name: string;
	arguments: unknown;
}
export interface OmniToolRequest {
	name: string;
	arguments: unknown;
}
interface View {
	status(text: string, live: boolean): void;
	lag(text: string): void;
	line(label: string, text: string): HTMLElement;
	delta(text: string): void;
	turn?(): void;
	request(id: string, payload: OmniToolRequest, reply: (text: string) => void): void;
	ready?(capabilities?: { optionalVideoFrames: boolean }): void;
	paused?(paused: boolean): void;
	camera?(on: boolean): void;
	ended(error?: string): void;
}

function describeTool(call: ToolCall): string {
	const args =
		call.arguments && typeof call.arguments === "object"
			? (call.arguments as Record<string, unknown>)
			: undefined;
	if (call.name === "get_time")
		return `get_time(${typeof args?.city === "string" && args.city.trim() ? args.city.trim() : "Brisbane"})`;
	if (call.name === "multiply" && typeof args?.a === "number" && typeof args?.b === "number")
		return `multiply(${args.a}, ${args.b})`;
	if (typeof args?.message === "string" && args.message.trim()) {
		const msg = args.message.trim();
		const captureTag =
			args.capture === "photo"
				? " (photo)"
				: args.capture === "video"
					? ` (${Math.min(15, Math.max(2, Math.round(typeof args.duration_seconds === "number" ? args.duration_seconds : 5)))}s video)`
					: "";
		return `${call.name}${captureTag}: ${msg.length > 160 ? `${msg.slice(0, 157)}…` : msg}`;
	}
	return call.name;
}

export function startOmniStream(
	config: OmniConfig,
	video: HTMLVideoElement,
	initialCamera: boolean,
	view: View,
) {
	const controller = new AbortController();
	const { signal } = controller;
	const context = new AudioContext();
	const speaker = new OmniSpeaker();
	const wake = createRelayWakeLock();
	const canvas = document.createElement("canvas");
	const calls = new Set<string>();
	const events = new Set<string>();
	const queuedReports: string[] = [];
	const unackedUnits = new Map<number, number>();
	const pcm = new Float32Array(16000);
	let offset = 0;
	let sent = 0;
	let lastSpeech = 1;
	let audibleFrom = 1;
	let userTurnActive = false;
	let bargeInMs = 0;
	let userSilenceMs = 0;
	let ready = false;
	let pauseState: "active" | "pausing" | "paused" | "resuming" = "active";
	let omittedReports = 0;
	let socketStartedAt = 0;
	let lastBootProgressAt = 0;
	let sawBootProgress = false;
	let watchdog: ReturnType<typeof setInterval> | undefined;
	let capture: ConversationCapture | undefined;
	let socket: WebSocket | undefined;
	let camera: MediaStream | undefined;
	let activeClip: CameraClipRecorder | undefined;
	let cameraOn = false;
	let cameraBusy = false;
	let canToggleCamera = true;

	function send(message: object) {
		if (!signal.aborted && socket?.readyState === WebSocket.OPEN)
			socket.send(JSON.stringify(message));
	}
	function sendCameraNotice(content: string) {
		if (!ready || signal.aborted) return;
		send({ type: "standalone_event", event_id: uuid(), content });
	}
	function cancelActiveClip() {
		const clip = activeClip;
		activeClip = undefined;
		clip?.cancel();
	}
	function releaseCamera() {
		cancelActiveClip();
		const active = camera;
		camera = undefined;
		cameraOn = false;
		active?.getTracks().forEach((track) => {
			track.stop();
		});
		video.srcObject = null;
	}
	async function openCamera(): Promise<MediaStream> {
		const media = await navigator.mediaDevices.getUserMedia({
			video: {
				facingMode: { ideal: "environment" },
				width: { ideal: 1280 },
				height: { ideal: 720 },
			},
		});
		if (signal.aborted) {
			media.getTracks().forEach((track) => {
				track.stop();
			});
			throw new Error("Aborted");
		}
		return media;
	}
	async function attachCamera(media: MediaStream) {
		camera = media;
		cameraOn = true;
		for (const track of media.getVideoTracks()) {
			track.addEventListener("ended", () => {
				if (camera !== media || signal.aborted) return;
				releaseCamera();
				view.camera?.(false);
				if (ready) {
					sendCameraNotice(
						"Camera turned off. You can no longer see until the camera is turned back on.",
					);
					view.line("Camera", "Camera disconnected · continuing voice-only");
				}
			});
		}
		video.srcObject = media;
		await video.play();
		if (!video.videoWidth && typeof video.addEventListener === "function") {
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					video.removeEventListener("loadeddata", done);
					video.removeEventListener("error", done);
					signal.removeEventListener("abort", done);
					resolve();
				};
				const timer = setTimeout(done, 1_000);
				video.addEventListener("loadeddata", done, { once: true });
				video.addEventListener("error", done, { once: true });
				signal.addEventListener("abort", done, { once: true });
			});
		}
	}
	function stop(reason?: string) {
		if (signal.aborted) return;
		send({ type: "stop" });
		controller.abort();
		if (watchdog) {
			clearInterval(watchdog);
			watchdog = undefined;
		}
		ready = false;
		pauseState = "active";
		userTurnActive = false;
		bargeInMs = 0;
		userSilenceMs = 0;
		queuedReports.length = 0;
		omittedReports = 0;
		unackedUnits.clear();
		speaker.stop();
		if (socket) {
			socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
			socket.close();
		}
		releaseCamera();
		if (context.state !== "closed") void context.close().catch(() => {});
		wake(false);
		if (events.size) view.line("Pi", "Spoken update not acknowledged. Check the work chat.");
		view.ended(reason);
	}
	const fail = (error: unknown) => {
		if (error instanceof Error && error.name === "NotAllowedError") {
			const devices = initialCamera ? "mic and camera" : "mic";
			return stop(
				`Access blocked. Allow ${devices} in Brave site settings and Android app permissions.`,
			);
		}
		stop(error instanceof Error ? error.message : String(error));
	};
	function result(call: ToolCall, content: string) {
		if (pauseState === "active" && audibleFrom === Infinity) audibleFrom = sent + 1;
		send({ type: "tool_result", tool_call_id: call.tool_call_id, content });
	}
	function interrupt() {
		bargeInMs = 0;
		userSilenceMs = 0;
		speaker.stop();
		audibleFrom = Infinity;
		view.turn?.();
	}
	function beginUserTurn() {
		userTurnActive = true;
		interrupt();
		lastSpeech = Math.max(1, sent + (offset ? 1 : 0));
		view.status("Hearing you…", true);
	}
	function endUserTurn() {
		if (!userTurnActive) return;
		userTurnActive = false;
		bargeInMs = 0;
		userSilenceMs = 0;
		audibleFrom = lastSpeech;
		view.turn?.();
		view.status("Listening", true);
	}
	function handleToolCall(call: ToolCall) {
		if (!call.tool_call_id || calls.has(call.tool_call_id)) return;
		calls.add(call.tool_call_id);
		view.line("Tool", describeTool(call));
		view.request(uuid(), { name: call.name, arguments: call.arguments }, (text) =>
			result(call, text),
		);
	}
	function sendReport(content: string) {
		if (!ready || signal.aborted) return;
		if (audibleFrom === Infinity) audibleFrom = sent + 1;
		const event_id = uuid();
		events.add(event_id);
		send({
			type: "standalone_event",
			event_id,
			content:
				content.length > 600 ? `${content.slice(0, 560)}… See work chat for details.` : content,
		});
	}
	async function setCamera(next: boolean): Promise<boolean> {
		if (signal.aborted || !ready || pauseState !== "active" || cameraBusy) return cameraOn;
		if (next === cameraOn) return cameraOn;
		if (!canToggleCamera) {
			view.line(
				"Camera",
				"Server bridge does not support switching camera mid-call. Stop and restart voice to change camera.",
			);
			view.camera?.(cameraOn);
			return cameraOn;
		}
		cameraBusy = true;
		try {
			if (!next) {
				releaseCamera();
				view.camera?.(false);
				sendCameraNotice(
					"Camera turned off. You can no longer see until the camera is turned back on.",
				);
				return false;
			}
			const media = await openCamera();
			if (signal.aborted || pauseState !== "active") {
				media.getTracks().forEach((track) => {
					track.stop();
				});
				view.camera?.(false);
				return false;
			}
			view.camera?.(true);
			await attachCamera(media);
			if (signal.aborted || pauseState !== "active") {
				releaseCamera();
				view.camera?.(false);
				return false;
			}
			sendCameraNotice("Camera turned on. You can now see live camera frames from the user.");
			return true;
		} catch (error) {
			releaseCamera();
			view.camera?.(false);
			if (!signal.aborted) {
				if (error instanceof Error && error.name === "NotAllowedError") {
					view.line(
						"Camera",
						"Camera access blocked. Allow camera in Brave site settings and Android app permissions.",
					);
				} else {
					view.line("Camera", error instanceof Error ? error.message : String(error));
				}
			}
			return false;
		} finally {
			cameraBusy = false;
		}
	}
	async function setPaused(next: boolean) {
		if (signal.aborted || !ready || !capture) return;
		if (next ? pauseState !== "active" : pauseState !== "paused") return;
		try {
			if (next) {
				pauseState = "pausing";
				cancelActiveClip();
				offset = 0;
				userTurnActive = false;
				bargeInMs = 0;
				userSilenceMs = 0;
				unackedUnits.clear();
				speaker.stop();
				audibleFrom = sent + 1;
				capture.discard();
				camera?.getVideoTracks().forEach((track) => {
					track.enabled = false;
				});
				await capture.pause();
				if (signal.aborted) return;
				pauseState = "paused";
				wake(false);
				view.status("Paused · session kept alive", false);
				view.paused?.(true);
			} else {
				pauseState = "resuming";
				if (document.hidden) {
					stop();
					return;
				}
				if (!socket || socket.readyState !== WebSocket.OPEN) {
					stop("Voice disconnected.");
					return;
				}
				await capture.resume();
				if (signal.aborted) return;
				if (document.hidden) {
					stop();
					return;
				}
				if (!socket || socket.readyState !== WebSocket.OPEN) {
					stop("Voice disconnected.");
					return;
				}
				if (cameraOn) {
					if (camera?.getVideoTracks().some((track) => track.readyState === "ended")) {
						releaseCamera();
						view.camera?.(false);
						sendCameraNotice(
							"Camera turned off. You can no longer see until the camera is turned back on.",
						);
						view.line("Camera", "Camera disconnected · continuing voice-only");
					} else {
						camera?.getVideoTracks().forEach((track) => {
							track.enabled = true;
						});
					}
				}
				pauseState = "active";
				unackedUnits.clear();
				audibleFrom = sent + 1;
				wake(true);
				view.status("Listening", true);
				view.paused?.(false);
				if (omittedReports > 0) {
					const count = omittedReports;
					omittedReports = 0;
					sendReport(
						`${count} earlier update${count === 1 ? "" : "s"} omitted while paused. Check the work chat for details.`,
					);
				}
				const pending = queuedReports.splice(0);
				for (const content of pending) sendReport(content);
			}
		} catch (error) {
			fail(error);
		}
	}
	function frame(samples: Float32Array, speech: boolean, probability?: number) {
		if (!ready || pauseState !== "active") return;
		try {
			const prob = probability ?? (speech ? 1 : 0);
			const dtMs = (samples.length / 16000) * 1000;

			if (!userTurnActive && speaker.isSpeaking(context)) {
				const strong = prob >= BARGE_IN_PROB && frameRms(samples) >= BARGE_IN_MIN_RMS;
				if (strong) {
					bargeInMs += dtMs;
					if (bargeInMs >= BARGE_IN_CONFIRM_MS) {
						beginUserTurn();
					} else if (bargeInMs >= BARGE_IN_DUCK_MS) {
						speaker.setDucked(context, true);
					}
				} else {
					bargeInMs = Math.max(0, bargeInMs - dtMs * 1.5);
					if (bargeInMs === 0) speaker.setDucked(context, false);
				}
			} else {
				if (bargeInMs > 0) {
					bargeInMs = 0;
					speaker.setDucked(context, false);
				}
				if (userTurnActive) {
					if (prob < 0.4) {
						userSilenceMs += dtMs;
						if (userSilenceMs >= USER_TURN_SILENCE_FALLBACK_MS) {
							endUserTurn();
						}
					} else {
						userSilenceMs = 0;
					}
				}
			}

			const trackSpeech = userTurnActive && prob >= SPEECH_TRACK_PROB;
			for (let i = 0; i < samples.length; ) {
				if (trackSpeech) lastSpeech = sent + 1;
				const count = Math.min(pcm.length - offset, samples.length - i);
				pcm.set(samples.subarray(i, i + count), offset);
				offset += count;
				i += count;
				if (offset !== pcm.length) continue;
				offset = 0;
				let jpeg: string | null = null;
				if (cameraOn) {
					if (camera?.getVideoTracks().every((track) => track.readyState === "ended")) {
						releaseCamera();
						view.camera?.(false);
						sendCameraNotice(
							"Camera turned off. You can no longer see until the camera is turned back on.",
						);
						view.line("Camera", "Camera disconnected · continuing voice-only");
					} else {
						jpeg = cameraJpeg(video, canvas);
					}
				}
				const id = ++sent;
				unackedUnits.set(id, Date.now());
				send({
					type: "unit",
					input_id: `u${id}`,
					audio: u8ToB64(new Uint8Array(pcm.buffer)),
					...(jpeg ? { frame: jpeg } : {}),
				});
			}
		} catch (error) {
			fail(error);
		}
	}

	async function start() {
		await settleAudioTransition(() => context.resume(), {
			signal,
			timeoutMessage: "Audio could not start.",
		});
		if (context.state && context.state !== "running") throw new Error("Audio could not start.");
		if (initialCamera) {
			const media = await openCamera();
			view.camera?.(true);
			await attachCamera(media);
		}
		capture = await captureConversation(
			() => {
				if (!ready || pauseState !== "active") return;
				// While Omni is speaking, defer interruption until sustained high-confidence speech
				// confirms a real barge-in instead of cutting mid-word on echo or brief noise.
				if (speaker.isSpeaking(context)) return;
				beginUserTurn();
			},
			(segment) => {
				// Always accept so unused echo/noise drafts do not accumulate toward the 120s cap.
				const accepted = segment.accept();
				if (!accepted || !ready || pauseState !== "active") return;
				endUserTurn();
			},
			fail,
			120,
			{
				signal,
				context,
				onFrame: frame,
				onInterrupted: () => stop("Microphone interrupted"),
				vad: {
					positiveSpeechThreshold: 0.6,
					negativeSpeechThreshold: 0.4,
					minSpeechMs: 192,
				},
			},
		);
		signal.throwIfAborted();
		view.status("Connecting to Server4…", false);
		socketStartedAt = Date.now();
		lastBootProgressAt = socketStartedAt;
		sawBootProgress = false;
		socket = new WebSocket(
			`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/omni-live/ws`,
		);
		watchdog = setInterval(() => {
			if (signal.aborted || !socket) return;
			const now = Date.now();
			if (!ready) {
				const elapsed = now - socketStartedAt;
				if (!sawBootProgress && elapsed >= VOICE_OPEN_SILENT_MS) {
					stop("Voice bridge did not respond.");
					return;
				}
				if (
					sawBootProgress &&
					(now - lastBootProgressAt >= VOICE_BOOT_PROGRESS_MS || elapsed >= VOICE_BOOT_MAX_MS)
				) {
					stop("Server4 did not finish starting.");
				}
				return;
			}
			if (pauseState !== "active") return;
			const oldest = unackedUnits.values().next().value;
			if (oldest !== undefined && now - oldest >= VOICE_STALL_MS) {
				stop("Voice connection stalled.");
			}
		}, VOICE_WATCHDOG_TICK_MS);
		socket.onopen = () =>
			send({
				type: "start",
				assistant: true,
				input_mode: "omni",
				system_prompt: `${config.system_prompt} ${
					cameraOn
						? "The camera starts on: answer visual questions from the latest image you receive; if told the camera was turned off, say you cannot see until it is turned back on."
						: "The camera starts off, so you cannot see yet. If the user turns the camera on later, answer visual questions from the latest image you receive; if turned off again, say the camera is off."
				}`,
				tools: config.tools,
			});
		socket.onclose = () => stop("Voice disconnected · check work before repeating");
		socket.onerror = () => stop("Cannot connect to the Omni bridge");
		socket.onmessage = ({ data }) => {
			if (signal.aborted) return;
			try {
				const ev = JSON.parse(data);
				if (ev.type === "error" || ev.type === "upstream_closed")
					return stop(ev.message || ev.reason || "Server4 disconnected");
				if (ev.type === "status" && typeof ev.message === "string") {
					if (!ready) {
						sawBootProgress = true;
						lastBootProgressAt = Date.now();
					}
					return view.status(ev.message, ready && pauseState === "active");
				}
				if (ev.type === "ready") {
					if (ev.assistant !== true)
						return stop("Bridge lacks Omni Assistant support. No audio sent.");
					ready = true;
					canToggleCamera = ev.optional_video_frames !== false;
					wake(true);
					view.status("Listening", true);
					view.ready?.({ optionalVideoFrames: canToggleCamera });
					return;
				}
				if (!ready) return;
				if (ev.type === "event_ack") {
					if (events.delete(ev.event_id)) view.line("Pi", "Update received by Omni");
					return;
				}
				const unit = /^u[1-9]\d*$/.test(ev.input_id) ? Number(ev.input_id.slice(1)) : 0;
				if (!unit || unit > sent) return;
				if (ev.type === "unit_done") {
					for (const id of unackedUnits.keys()) {
						if (id <= unit) unackedUnits.delete(id);
						else break;
					}
					if (typeof ev.lag_ms === "number")
						view.lag(`${(ev.lag_ms / 1000).toFixed(1)} s lag · ${ev.in_flight ?? 0} in flight`);
				}
				if (ev.type === "tool_call") handleToolCall(ev);
				if (pauseState !== "active" || unit < audibleFrom) return;
				if (ev.type === "audio" && typeof ev.audio === "string")
					speaker.play(context, ev.audio, ev.sample_rate ?? 24000);
				if (ev.type === "text" && typeof ev.text === "string") view.delta(ev.text);
			} catch (error) {
				fail(error);
			}
		};
	}
	async function capturePhoto(): Promise<File> {
		if (signal.aborted || !cameraOn || !camera || pauseState !== "active") {
			throw new Error("Turn the camera on first to capture a photo.");
		}
		return captureCameraPhoto(video);
	}
	function recordClip(
		durationSeconds = 5,
		onTick?: (elapsedSec: number, maxSec: number) => void,
	): CameraClipRecorder {
		if (signal.aborted || !cameraOn || !camera || pauseState !== "active") {
			throw new Error("Turn the camera on first to record a video clip.");
		}
		if (activeClip) throw new Error("A video clip is already recording.");
		const clip = startCameraClip(camera, { durationSeconds, onTick });
		activeClip = clip;
		void clip.promise
			.finally(() => {
				if (activeClip === clip) activeClip = undefined;
			})
			.catch(() => {});
		return clip;
	}
	void start().catch(fail);
	return {
		stop,
		interrupt,
		pause: () => setPaused(true),
		resume: () => setPaused(false),
		setCamera,
		isCameraOn: () => cameraOn,
		capturePhoto,
		recordClip,
		isRecordingClip: () => Boolean(activeClip),
		stopClip: () => activeClip?.stop(),
		// Pausing mutes mic/camera synchronously so hiding may keep the stream alive;
		// resuming must still stop on hide so late resume cannot capture in the background.
		isPaused: () => pauseState === "pausing" || pauseState === "paused",
		report(content: string) {
			if (!ready || signal.aborted) return;
			if (pauseState !== "active") {
				if (queuedReports.length >= MAX_QUEUED_REPORTS) {
					queuedReports.shift();
					omittedReports++;
				}
				queuedReports.push(content);
				return;
			}
			sendReport(content);
		},
	};
}
