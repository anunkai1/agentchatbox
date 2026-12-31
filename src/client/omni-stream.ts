/** One disposable MiniCPM connection. No job ownership, retries or chat history. */
import type { OmniConfig } from "../shared/relay.js";
import { transcribeAudio } from "./api.js";
import {
	type ConversationCapture,
	captureConversation,
	settleAudioTransition,
} from "./conversation-capture.js";
import { uuid } from "./dom.js";
import { cameraJpeg, OmniSpeaker, u8ToB64 } from "./omni-media.js";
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

interface ToolCall {
	tool_call_id: string;
	name: string;
	arguments: unknown;
}
interface View {
	status(text: string, live: boolean): void;
	lag(text: string): void;
	line(label: string, text: string): HTMLElement;
	delta(text: string): void;
	request(id: string, payload: object, reply: (text: string) => void): void;
	ready?(): void;
	paused?(paused: boolean): void;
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
		return `${call.name}: ${msg.length > 160 ? `${msg.slice(0, 157)}…` : msg}`;
	}
	return call.name;
}

export function startOmniStream(config: OmniConfig, video: HTMLVideoElement | null, view: View) {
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

	function send(message: object) {
		if (!signal.aborted && socket?.readyState === WebSocket.OPEN)
			socket.send(JSON.stringify(message));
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
		queuedReports.length = 0;
		omittedReports = 0;
		unackedUnits.clear();
		speaker.stop();
		if (socket) {
			socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
			socket.close();
		}
		camera?.getTracks().forEach((track) => {
			track.stop();
		});
		if (video) video.srcObject = null;
		if (context.state !== "closed") void context.close().catch(() => {});
		wake(false);
		if (events.size) view.line("Pi", "Spoken update not acknowledged. Check the work chat.");
		view.ended(reason);
	}
	const fail = (error: unknown) => {
		if (error instanceof Error && error.name === "NotAllowedError") {
			const devices = video ? "mic and camera" : "mic";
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
		speaker.stop();
		audibleFrom = Infinity;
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
	async function setPaused(next: boolean) {
		if (signal.aborted || !ready || !capture) return;
		if (next ? pauseState !== "active" : pauseState !== "paused") return;
		try {
			if (next) {
				pauseState = "pausing";
				offset = 0;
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
				if (camera?.getVideoTracks().some((track) => track.readyState === "ended")) {
					stop("Camera disconnected.");
					return;
				}
				camera?.getVideoTracks().forEach((track) => {
					track.enabled = true;
				});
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
	function frame(samples: Float32Array, speech: boolean) {
		if (!ready || pauseState !== "active") return;
		try {
			for (let i = 0; i < samples.length; ) {
				if (speech) lastSpeech = sent + 1;
				const count = Math.min(pcm.length - offset, samples.length - i);
				pcm.set(samples.subarray(i, i + count), offset);
				offset += count;
				i += count;
				if (offset !== pcm.length) continue;
				offset = 0;
				const jpeg = video && cameraJpeg(video, canvas);
				if (video && !jpeg) throw new Error("Camera lost. Restart voice to retry.");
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
		if (video) {
			camera = await navigator.mediaDevices.getUserMedia({
				video: {
					facingMode: { ideal: "environment" },
					width: { ideal: 640 },
					height: { ideal: 480 },
				},
			});
			if (signal.aborted) {
				camera.getTracks().forEach((track) => {
					track.stop();
				});
				return;
			}
			for (const track of camera.getVideoTracks())
				track.addEventListener("ended", () => stop("Camera disconnected"));
			video.srcObject = camera;
			await video.play();
		}
		capture = await captureConversation(
			() => {
				if (!ready || pauseState !== "active") return;
				interrupt();
				lastSpeech = Math.max(1, sent + (offset ? 1 : 0));
				view.status("Hearing you…", true);
			},
			(segment) => {
				// Local STT is display-only; MiniCPM executes tool calls directly.
				if (!segment.accept() || !ready || pauseState !== "active") return;
				audibleFrom = lastSpeech;
				view.status("Listening", true);
				const row = view.line("You", "Transcribing…");
				void transcribeAudio(segment.audio, "speech.wav", signal)
					.then((text) => text.trim())
					.catch(() => "")
					.then((text) => {
						if (text) row.textContent = text;
						else row.parentElement?.remove();
					});
			},
			fail,
			120,
			{
				signal,
				context,
				onFrame: frame,
				onInterrupted: () => stop("Microphone interrupted"),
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
				input_mode: video ? "omni" : "audio",
				system_prompt: `${config.system_prompt} ${video ? "The camera is on: answer visual questions from the latest image you saw." : "The camera is off, so you cannot see. Just say so if asked."}`,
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
					wake(true);
					view.status("Listening", true);
					view.ready?.();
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
	void start().catch(fail);
	return {
		stop,
		interrupt,
		pause: () => setPaused(true),
		resume: () => setPaused(false),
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
