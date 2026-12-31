/** One disposable MiniCPM connection. No job ownership, retries or chat history. */
import type { OmniConfig } from "../shared/relay.js";
import { transcribeAudio } from "./api.js";
import { captureConversation } from "./conversation-capture.js";
import { uuid } from "./dom.js";
import { cameraJpeg, OmniSpeaker, u8ToB64 } from "./omni-media.js";
import { createRelayWakeLock } from "./relay-wake-lock.js";

interface ToolCall {
	tool_call_id: string;
	name: string;
	arguments: unknown;
}
interface Turn {
	id: string;
	lastSpeech: number;
	ended: boolean;
	text?: string;
	proposal?: { call: ToolCall; unit: number };
	used?: boolean;
}
interface View {
	status(text: string, live: boolean): void;
	lag(text: string): void;
	line(label: string, text: string): HTMLElement;
	delta(text: string): void;
	request(id: string, payload: object, reply: (text: string) => void): void;
	ended(reason: string): void;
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
	const pcm = new Float32Array(16000);
	let offset = 0;
	let sent = 0;
	let audibleFrom = 1;
	let ready = false;
	let turn: Turn | undefined;
	let socket: WebSocket | undefined;
	let camera: MediaStream | undefined;

	function send(message: object) {
		if (!signal.aborted && socket?.readyState === WebSocket.OPEN)
			socket.send(JSON.stringify(message));
	}
	function stop(reason = "Voice off · work continues") {
		if (signal.aborted) return;
		send({ type: "stop" });
		controller.abort();
		ready = false;
		turn = undefined;
		speaker.stop();
		socket?.close();
		camera?.getTracks().forEach((track) => {
			track.stop();
		});
		if (video) video.srcObject = null;
		if (context.state !== "closed") void context.close().catch(() => {});
		wake(false);
		if (events.size) view.line("Pi", "Spoken update not acknowledged. Check the work chat.");
		view.ended(reason);
	}
	const fail = (error: unknown) => stop(error instanceof Error ? error.message : String(error));
	function result(call: ToolCall, content: string) {
		send({ type: "tool_result", tool_call_id: call.tool_call_id, content });
	}
	function retire() {
		if (turn?.proposal) result(turn.proposal.call, "Speech changed. No action taken.");
		turn = undefined;
	}
	function interrupt() {
		speaker.stop();
		audibleFrom = Infinity;
		retire();
	}
	function dispatch(owner: Turn) {
		if (owner !== turn || !owner.proposal || owner.text === undefined) return;
		const { call, unit } = owner.proposal;
		owner.proposal = undefined;
		if (!owner.text || unit < owner.lastSpeech) {
			result(call, "No matching completed speech. Nothing submitted.");
			return;
		}
		owner.used = true;
		view.request(
			owner.id,
			{ text: owner.text, name: call.name, arguments: call.arguments },
			(text) => result(call, text),
		);
	}
	function propose(unit: number, call: ToolCall) {
		if (!call.tool_call_id || calls.has(call.tool_call_id)) return;
		calls.add(call.tool_call_id);
		// The bridge labels *generation units*, including trailing silence. Only
		// associate a proposal with the final speech unit or its immediate tail.
		// Never use wall time (vision can be many seconds behind), a previous
		// transcript, a generated reply, or a report as an owner request.
		if (
			!turn ||
			unit < turn.lastSpeech ||
			unit > turn.lastSpeech + 5 ||
			turn.proposal ||
			turn.used
		) {
			result(call, "No matching current speech or already handled. Do not repeat.");
			view.line("Ignored", `${call.name} · no matching unused speech`);
			return;
		}
		turn.proposal = { call, unit };
		view.line("Tool", call.name);
		dispatch(turn);
	}
	function frame(samples: Float32Array, speech: boolean) {
		if (!ready) return;
		try {
			for (let i = 0; i < samples.length; ) {
				if (speech && turn && !turn.ended) turn.lastSpeech = sent + 1;
				const count = Math.min(pcm.length - offset, samples.length - i);
				pcm.set(samples.subarray(i, i + count), offset);
				offset += count;
				i += count;
				if (offset !== pcm.length) continue;
				offset = 0;
				const jpeg = video && cameraJpeg(video, canvas);
				if (video && !jpeg) throw new Error("Camera lost. Restart voice to retry.");
				send({
					type: "unit",
					input_id: `u${++sent}`,
					audio: u8ToB64(new Uint8Array(pcm.buffer)),
					...(jpeg ? { frame: jpeg } : {}),
				});
			}
		} catch (error) {
			fail(error);
		}
	}

	async function start() {
		await context.resume();
		signal.throwIfAborted();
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
		await captureConversation(
			() => {
				if (!ready) return;
				interrupt();
				turn = { id: uuid(), lastSpeech: Math.max(1, sent + (offset ? 1 : 0)), ended: false };
				view.status("Hearing you…", true);
			},
			(segment) => {
				// Freeze this segment before starting recognition. A new onset revokes
				// proposals but must never concatenate two distinct owner requests.
				if (!segment.accept() || !ready || !turn) return;
				const owner = turn;
				owner.ended = true;
				audibleFrom = owner.lastSpeech;
				view.status("Listening", true);
				const row = view.line("You", "Transcribing locally…");
				void transcribeAudio(segment.audio, "speech.wav", signal)
					.then((text) => text.trim())
					.catch(() => "")
					.then((text) => {
						row.textContent =
							text || (signal.aborted ? "Stopped" : "No transcript · no tools submitted");
						owner.text = text;
						dispatch(owner);
					});
			},
			fail,
			120,
			{
				signal,
				context,
				onFrame: frame,
				onOnset: retire,
				onInterrupted: () => stop("Microphone interrupted"),
			},
		);
		signal.throwIfAborted();
		view.status("Connecting to Server4…", false);
		socket = new WebSocket(
			`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/omni-live/ws`,
		);
		socket.onopen = () =>
			send({
				type: "start",
				assistant: true,
				input_mode: video ? "omni" : "audio",
				system_prompt: config.system_prompt,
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
				if (ev.type === "status" && typeof ev.message === "string")
					return view.status(ev.message, ready);
				if (ev.type === "ready") {
					if (ev.assistant !== true)
						return stop("Bridge lacks Omni Assistant support. No audio sent.");
					ready = true;
					wake(true);
					view.status("Listening", true);
					return;
				}
				if (!ready) return;
				if (ev.type === "event_ack") {
					if (events.delete(ev.event_id)) view.line("Pi", "Update received by Omni");
					return;
				}
				const unit = /^u[1-9]\d*$/.test(ev.input_id) ? Number(ev.input_id.slice(1)) : 0;
				if (!unit || unit > sent) {
					if (ev.type === "tool_call") propose(0, ev);
					return;
				}
				if (ev.type === "unit_done" && typeof ev.lag_ms === "number")
					view.lag(`${(ev.lag_ms / 1000).toFixed(1)} s lag · ${ev.in_flight ?? 0} in flight`);
				if (ev.type === "tool_call") propose(unit, ev);
				if (unit < audibleFrom) return;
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
		report(content: string) {
			if (!ready) return;
			if (!turn || turn.ended) {
				retire();
				if (audibleFrom === Infinity) audibleFrom = sent + 1;
			}
			const event_id = uuid();
			events.add(event_id);
			send({
				type: "standalone_event",
				event_id,
				content:
					content.length > 600 ? `${content.slice(0, 560)}… See work chat for details.` : content,
			});
		},
	};
}
