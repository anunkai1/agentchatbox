/** An isolated Pi work chat and a replaceable local speech connection. */
import type { ClientMessage, ServerMessage } from "../shared/protocol.js";
import { OMNI_STATUS, type OmniConfig, RELAY_MESSAGE, type RelayEvent } from "../shared/relay.js";
import { el, mountModal, uuid } from "./dom.js";
import { handleExtensionUiRequest } from "./extension-ui.js";
import { startOmniStream } from "./omni-stream.js";
import { encodeRelayVoice } from "./relay-voice.js";
import { state } from "./state.js";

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
	const target = `${provider}/${modelId}`;
	const button = (label: string) => el("button", { type: "button", class: "omni-btn" }, label);
	const link = (label: string) => el("a", { target: "_blank", rel: "noopener" }, label);
	const dot = el("span", { class: "omni-dot busy" });
	const message = el("span", { role: "status" }, "Preparing work chat…");
	const lag = el("span", { class: "omni-handoff-meta" });
	const camera = el("input", { type: "checkbox" });
	const video = el("video", {
		class: "omni-preview",
		muted: true,
		playsInline: true,
		hidden: true,
	});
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
		`Voice and camera stay local. No recording. Work requests, context and reports are saved in Pi and may go to ${target} and worker providers. Closing voice leaves jobs running.`,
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
		el("label", { class: "omni-check-row" }, camera, "Live vision · experimental, may fall behind"),
		video,
		el("div", { class: "omni-action-row" }, start, pause, quiet),
		transcript,
		job,
		el("div", { class: "omni-handoff" }, work, abort),
		form,
		privacy,
	);
	const socket = new WebSocket(
		`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/chat`,
	);
	let config: OmniConfig | undefined;
	let session: string | undefined;
	let started = false;
	let closed = false;
	let stream: ReturnType<typeof startOmniStream> | undefined;
	let reply: HTMLElement | undefined;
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
	function send(msg: ClientMessage) {
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
	}
	const command = (text: string) => send({ type: "prompt", text: `/relay ${text}` });
	function ended(text: string) {
		stream = undefined;
		pending.clear();
		status(text);
		lag.textContent = "";
		camera.disabled = false;
		video.hidden = quiet.disabled = pause.disabled = true;
		pause.textContent = "Pause mic";
		pause.setAttribute("aria-pressed", "false");
		pause.className = "omni-btn";
		start.className = "omni-btn omni-btn-start";
		start.textContent = "Start voice";
	}
	start.onclick = () => {
		if (stream) return stream.stop();
		if (!config || closed) return;
		start.textContent = "Stop voice";
		start.className = "omni-btn omni-btn-stop";
		camera.disabled = true;
		video.hidden = !camera.checked;
		pause.disabled = true;
		pause.textContent = "Pause mic";
		pause.setAttribute("aria-pressed", "false");
		pause.className = "omni-btn";
		quiet.disabled = false;
		status("Starting microphone…");
		try {
			stream = startOmniStream(config, camera.checked ? video : null, {
				line,
				status,
				ready: () => {
					pause.disabled = false;
				},
				paused: (isPaused) => {
					pause.disabled = false;
					pause.textContent = isPaused ? "Resume mic" : "Pause mic";
					pause.setAttribute("aria-pressed", String(isPaused));
					pause.classList.toggle("omni-btn-on", isPaused);
					quiet.disabled = isPaused;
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
				request(id, payload, result) {
					pending.set(id, result);
					command(`omni-call ${id} ${encodeRelayVoice(payload)}`);
				},
			});
		} catch (error) {
			ended(String(error));
		}
	};
	pause.onclick = () => {
		if (!stream || pause.disabled) return;
		pause.disabled = true;
		void (stream.isPaused() ? stream.resume() : stream.pause());
	};
	quiet.onclick = () => {
		if (!stream || stream.isPaused()) return;
		stream.interrupt();
		status("Listening · speech interrupted", true);
	};
	cancel.onclick = () => {
		cancel.disabled = true;
		line("Pi", "Cancellation requested. Completed effects cannot be undone.");
		command("cancel");
	};
	abort.onclick = () => {
		send({ type: "abort" });
		line("Pi", "Stopping the current Pi turn only. Workers may continue.");
	};
	form.onsubmit = (event) => {
		event.preventDefault();
		const text = input.value.trim();
		if (!text || !config || closed) return;
		stream?.interrupt();
		line("You → Pi", text);
		command(`omni-text ${uuid()} ${encodeRelayVoice({ text })}`);
		input.value = "";
	};
	function finish(id: string, text: string) {
		pending.get(id)?.(text);
		pending.delete(id);
	}
	function shutdown() {
		closed = true;
		stream?.stop();
		socket.close();
		start.disabled = pause.disabled = submit.disabled = abort.disabled = cancel.disabled = true;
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
				if (!started || config) return;
				if (!event.omni?.system_prompt || !event.omni.tools?.length || event.model !== target)
					return disconnect("Omni Assistant is not available with the selected Pi model.");
				config = event.omni;
				start.disabled = submit.disabled = false;
				status("Ready · microphone off");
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
				if (!event.job) return;
				const { id, title, status, summary } = event.job;
				const worker = link(`${title} ↗`);
				worker.href = `/s/${encodeURIComponent(id)}`;
				cancel.disabled = status === "stopped";
				job.append(
					el(
						"div",
						{ class: "omni-handoff" },
						el(
							"div",
							{},
							worker,
							el("div", { class: "omni-handoff-meta" }, `Recorded: ${status} · not live progress`),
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
	function receive(wire: ServerMessage) {
		if (wire.type === "ready") {
			if (session || !wire.sessionId || wire.sessionId === state.sessionId)
				return disconnect("Expected an isolated Pi chat");
			session = wire.sessionId;
			work.href = `/s/${encodeURIComponent(session)}`;
			send({ type: "getCapabilities" });
		} else if (wire.type === "capabilities" && session && !started) {
			if (!wire.commands.some((c) => c.name === "relay"))
				return disconnect("Pi voice extension unavailable");
			started = true;
			command(`omni-start ${target} ${thinkingLevel}`);
		} else if (wire.type === "error") disconnect(wire.message);
		else if (wire.type === "event") {
			const e = wire.event;
			const message = e.message as { customType?: string; details?: RelayEvent } | undefined;
			if (e.type === "message_end" && message?.customType === RELAY_MESSAGE && message.details)
				relay(message.details);
			if (e.type === "agent_start") abort.hidden = false;
			if (e.type === "agent_end") abort.hidden = true;
			if (e.type === "tool_execution_start") line("Pi tool", String(e.toolName));
			if (e.type === "response" && e.success === false) disconnect(String(e.error));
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
	socket.onopen = () => send({ type: "init", provider, modelId, thinkingLevel });
	socket.onclose = () => disconnect("Pi disconnected · reopen Omni Assistant");
	socket.onmessage = ({ data }) => {
		if (closed) return;
		try {
			receive(JSON.parse(data));
		} catch (error) {
			disconnect(String(error));
		}
	};
	const hide = () => {
		if (document.hidden && !stream?.isPaused()) stream?.stop();
	};
	document.addEventListener("visibilitychange", hide);
	window.addEventListener("pagehide", shutdown);
	mountModal(el("div", { id: "omni-assistant" }, box), box, {
		onDismiss() {
			shutdown();
			document.removeEventListener("visibilitychange", hide);
			window.removeEventListener("pagehide", shutdown);
		},
	});
	line(
		"MiniCPM-o 5.5",
		"Start voice, then speak naturally. Try “What time is it in London?” or “Ask a worker to compare…” Use Ask Pi for exact instructions or corrections.",
	);
}
