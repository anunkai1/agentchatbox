/**
 * Pure rendering: turns `state.messages` into DOM nodes, manages the
 * status bar, and exposes helpers for the live-streaming case. Does
 * not handle any input — that's main.ts.
 *
 * `renderShell` is the one exception: it wires up event handlers for
 * the whole UI. Callers must register their handlers via
 * `registerShellHandlers()` BEFORE calling `renderShell()` (e.g. on
 * module load, or at boot before any UI is shown). The other rendering
 * helpers are pure / side-effect-free aside from the DOM they touch.
 *
 * Cross-module callbacks (speakText) are imported lazily to keep the
 * dep graph acyclic — voice.ts imports from render.ts for `appendError`,
 * not the other way around. main.ts wires the voice-variant buttons by
 * reaching into state.lastAssistant.
 */

import type { PiCommand, ProjectSummary, SessionSummary } from "../shared/protocol.js";
import { type SessionSearchHit, searchSessions } from "./api.js";
import { createChatFindBar, refreshChatFind } from "./chat-find.js";
import { createChoiceCard, refreshChoiceCard } from "./choice-card.js";
import { $, el, escapeHtml, type LiveAssistantDom, mountModal } from "./dom.js";
import {
	ARROW_DOWN_ICON,
	ARROW_UP_ICON,
	CAMERA_ICON,
	CANCEL_ICON,
	CLOCK_ICON,
	COLLAPSE_ICON,
	COMPOSER_STOP_ICON,
	EXPAND_ICON,
	FOLDER_ICON,
	GRIP_ICON,
	iconEl,
	LIVE_CAMERA_ICON,
	LONG_ICON,
	MEDIUM_ICON,
	MIC_ICON,
	PACKAGE_ICON,
	PAPERCLIP_ICON,
	PAUSE_ICON,
	PENCIL_ICON,
	PLAY_ICON,
	RELAY_ICON,
	REORDER_ICON,
	SEND_ICON,
	SHORT_ICON,
	SHRINK_ICON,
	SPEAK_ICON,
	STAR_FILLED_ICON,
	STAR_ICON,
	STEER_ICON,
	STOP_ICON,
	TRASH_ICON,
	VIDEO_RECORD_ICON,
	VOICE_MODE_OFF_ICON,
	VOICE_MODE_REPLY_ICON,
	VOICE_MODE_SEND_ICON,
} from "./icons.js";
import { attachLightboxGestures } from "./lightbox-gestures.js";
import { setRichText, setUserRichText } from "./linkify.js";
import { mountNotices, type NoticeOptions, refreshNotices, showNotice } from "./notices.js";
import { effectiveEnterToSend } from "./prefs.js";
import { installProjectDrag, moveProjectInOrder } from "./project-reorder.js";
import { openSelectTextModal } from "./select-text.js";
import { services } from "./services.js";
import {
	brisbaneDayKey,
	buildSidebarEntries,
	dateGroupCollapseId,
	msUntilNextBrisbaneMidnight,
	type SidebarListEntry,
	sessionDateGroup,
} from "./session-groups.js";
import {
	buildSessionTree,
	type SessionNode,
	type SessionTreeRow,
	visibleSessionRows,
} from "./session-tree.js";
import { installSidebarSwipe } from "./sidebar-swipe.js";
import {
	activeChatModelLabel,
	externalRunner,
	GLOBAL_PROJECT_ID,
	type PersistedMessage,
	state,
	voiceRewriteLabel,
} from "./state.js";
import { applyTheme } from "./theme.js";
import { formatAbsolute, formatRelative } from "./time.js";
import { forkPath, sessionPath } from "./url.js";
import { createVoiceBar, isVoiceBarVisible } from "./voice-bar.js";
import { VOICE_MODE_DESCRIPTIONS } from "./voice-mode.js";

function shouldOfferComposerExpand(value: string): boolean {
	if (value.length >= 120) return true;
	let newlines = 0;
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) === 10 && ++newlines >= 2) return true;
	}
	return false;
}

function setComposerExpanded(expanded: boolean): void {
	const composer = document.getElementById?.("composer");
	const btn = document.getElementById?.("composer-expand-btn") as HTMLButtonElement | null;
	if (!composer || !btn) return;
	composer.classList.toggle("is-expanded", expanded);
	btn.setAttribute("aria-expanded", String(expanded));
	const label = expanded ? "Collapse message box" : "Expand message box";
	btn.setAttribute("aria-label", label);
	btn.title = label;
	btn.innerHTML = expanded ? COLLAPSE_ICON : EXPAND_ICON;
}

function syncComposerExpandUi(value: string): void {
	const composer = document.getElementById?.("composer");
	const btn = document.getElementById?.("composer-expand-btn") as HTMLButtonElement | null;
	if (!composer || !btn) return;
	if (!value.trim() && composer.classList.contains("is-expanded")) {
		setComposerExpanded(false);
	}
	const expanded = composer.classList.contains("is-expanded");
	btn.hidden = !expanded && !shouldOfferComposerExpand(value);
}

export function autoSize(): void {
	const ta = $<HTMLTextAreaElement>("#input");
	syncComposerExpandUi(ta.value ?? "");
	// Native sizing follows typing, pasted/restored drafts and width changes
	// without collapsing the focused textarea and disturbing caret scrolling.
	if (CSS.supports("field-sizing", "content")) return;
	const expanded =
		document.getElementById?.("composer")?.classList.contains("is-expanded") ?? false;
	ta.style.height = "auto";
	ta.style.height = `${Math.min(ta.scrollHeight, expanded ? 540 : 200)}px`;
}

/** An external-runner task bypasses pi, so it has no streaming state; its heartbeat says it is going. */
export function claudeRunActive(): boolean {
	return Boolean(externalRunner()?.progress);
}

/** Show Stop for a running Claude Code task as well as for a pi run. */
export function syncStopButton(): void {
	const stopBtn = document.getElementById("stop-btn") as HTMLButtonElement | null;
	if (!stopBtn) return;
	stopBtn.hidden = !state.isStreaming && !claudeRunActive();
	if (!state.isStreaming && claudeRunActive()) stopBtn.title = "Stop the Claude Code task";
}

export function setStreaming(s: boolean): void {
	state.isStreaming = s;
	// Keep the input enabled while streaming so the user can queue
	// steering messages (mirrors the CLI, where you can type while the
	// agent works). The send button stays visible and switches to
	// "steer" mode; the stop button appears alongside it.
	const sendBtn = $<HTMLButtonElement>("#send-btn");
	sendBtn.hidden = false;
	sendBtn.classList.toggle("steer-mode", s);
	// SVG, not a text glyph: font baselines put glyph ink below a button's
	// optical centre (see SEND_ICON / STEER_ICON in icons.ts).
	sendBtn.innerHTML = s ? STEER_ICON : SEND_ICON;
	sendBtn.setAttribute("aria-label", s ? "Queue instruction" : "Send message");
	const sendShortcut = effectiveEnterToSend()
		? "Enter"
		: typeof navigator !== "undefined" && navigator.platform.includes("Mac")
			? "⌘+Enter"
			: "Ctrl+Enter";
	sendBtn.title = s
		? `Queue instruction — delivered after the current turn (${sendShortcut})`
		: `Send message (${sendShortcut})`;
	const stopBtn = $<HTMLButtonElement>("#stop-btn");
	stopBtn.hidden = !s && !claudeRunActive();
	// Context-aware label mirroring the CLI: while a retry backoff is
	// counting down, Stop cancels the retry ("interrupt to cancel"); a
	// compaction is likewise abortable through pi's normal abort path.
	stopBtn.title = state.retry
		? "Cancel retry backoff (Esc)"
		: state.compaction
			? "Stop context cleanup (Esc)"
			: !s && claudeRunActive()
				? "Stop the Claude Code task (Esc)"
				: "Stop the current run (Esc)";
	startOrStopWorkingTick(s);
	refreshStatus();
}

/**
 * 1s tick while streaming so the status bar's elapsed timer and retry
 * countdown stay live — the CLI updates these on every render frame;
 * the browser only re-renders on events, so without a tick the elapsed
 * counter would freeze between tokens and the retry countdown would
 * never decrement. One interval covers both; stopped when idle.
 */
let workingTick: ReturnType<typeof setInterval> | null = null;
function startOrStopWorkingTick(streaming: boolean): void {
	if (streaming) {
		if (workingTick) return;
		workingTick = setInterval(() => {
			// Decrement the retry countdown (pi sends delayMs once at
			// auto_retry_start; we tick it down locally so the banner
			// counts 8…7…6… like the CLI).
			if (state.retry && state.retry.remainingMs > 0) {
				state.retry = {
					...state.retry,
					remainingMs: Math.max(0, state.retry.remainingMs - 1000),
				};
			}
			// Only the dynamic slot changes per second (elapsed timer + retry
			// countdown); the core and voice slots are untouched, so this is a
			// tiny repaint of a few characters rather than a full bar rebuild.
			paintStatusDynamic();
		}, 1000);
	} else if (workingTick) {
		clearInterval(workingTick);
		workingTick = null;
	}
}

const HISTORY_RENDER_LIMIT = 200;
let renderedHistoryStart = 0;

function loadOlderHistory(): void {
	const list = $("#messages");
	const loadRow = list.querySelector<HTMLElement>(".history-load-older");
	if (!loadRow || renderedHistoryStart === 0) return;
	const previousHeight = getScrollContainer().scrollHeight;
	const previousTop = getScrollContainer().scrollTop;
	const nextStart = Math.max(0, renderedHistoryStart - HISTORY_RENDER_LIMIT);
	const fragment = document.createDocumentFragment();
	for (let i = nextStart; i < renderedHistoryStart; i++) {
		fragment.append(renderMessageNode(state.messages[i]));
	}
	list.insertBefore(fragment, loadRow.nextSibling);
	renderedHistoryStart = nextStart;
	if (nextStart === 0) loadRow.remove();
	else {
		const remaining = nextStart;
		loadRow.querySelector("button")!.textContent = `Load ${remaining} older messages`;
	}
	// Keep the same message anchored under the user's eyes after prepending.
	const scroller = getScrollContainer();
	scroller.scrollTop = previousTop + (scroller.scrollHeight - previousHeight);
}

export function renderHistory(): void {
	const list = $("#messages");
	list.innerHTML = "";
	renderedHistoryStart = Math.max(0, state.messages.length - HISTORY_RENDER_LIMIT);
	if (renderedHistoryStart > 0) {
		const loadRow = el("div", { class: "history-load-older" });
		const remaining = renderedHistoryStart;
		const button = el(
			"button",
			{ type: "button", title: "Load older messages" },
			`Load ${remaining} older messages`,
		) as HTMLButtonElement;
		button.addEventListener("click", loadOlderHistory);
		loadRow.append(button);
		list.append(loadRow);
	}
	for (let i = renderedHistoryStart; i < state.messages.length; i++) {
		list.append(renderMessageNode(state.messages[i]));
	}
	updateWelcomeVisibility();
	scrollToBottom();
	// Full re-render (new session / resume): the cached nav index no
	// longer maps to the right row, and the user-message count may have
	// changed — reset the walk and refresh the FAB state.
	currentUserMsgIndex = null;
	updateJumpFabState();
	refreshChatFind();
}

/**
 * Show the welcome / empty-state panel when there are no messages, hide it
 * as soon as the first row appears. Called from renderHistory, appendNode,
 * and the send path so the panel never lingers behind a real conversation.
 */
export function updateWelcomeVisibility(): void {
	const w = document.querySelector("#welcome");
	if (w) w.classList.toggle("hidden", state.messages.length > 0);
}

/**
 * Small muted timestamp chip showing BOTH the absolute Brisbane time
 * ("2 July 2026, 4:33pm") and the relative distance ("2m ago") inline,
 * always visible — no hover needed. Appended inside the user bubble
 * (bottom) or under the assistant reply.
 */
function makeTimestampEl(ts: number): HTMLElement {
	const rel = formatRelative(ts);
	const relLabel = rel === "just now" ? rel : `${rel} ago`;
	return el(
		"span",
		{ class: "msg-ts" },
		formatAbsolute(ts),
		el("span", { class: "msg-ts-rel" }, ` · ${relLabel}`),
	);
}

/**
 * Paint one message row.
 */
export function renderMessageNode(m: PersistedMessage): HTMLElement {
	if (m.kind === "user") {
		const row = el("div", { class: "row row-user" });
		const bubble = el("div", { class: "bubble markdown" });
		setUserRichText(bubble, m.text);
		if (m.via) bubble.append(el("span", { class: "via-badge" }, `→ ${m.via}`));
		if (m.ts !== undefined) bubble.append(makeTimestampEl(m.ts));
		row.append(bubble);
		const actions = el("div", { class: "message-actions user-message-actions" });
		actions.append(
			// .message-action lines it up with copy/fork; .speak-btn gets voice.ts's play states.
			makeSpeakButton(
				() => m.text,
				"Speak your message",
				"message-action speak-btn",
				"message-action-icon",
			),
			makeMessageActionButton("copy", "Copy your message", (button) => {
				if (!services.copyText) return;
				void services.copyText(m.text).then((ok) => {
					button.classList.toggle("is-success", ok);
					showToast(ok ? "Message copied." : "Clipboard access denied.", ok ? "info" : "error");
				});
			}),
			makeSelectTextButton(() => m.text),
		);
		if (m.seq !== undefined) {
			actions.append(makeForkLink(() => m.seq));
		}
		row.append(actions);
		return row;
	}
	if (m.kind === "steer") {
		// Steering message queued while the agent was running. Same
		// right-aligned bubble as a user message, but with a badge so
		// it's clear it's queued (not yet consumed by the agent) vs
		// delivered (folded into the next turn).
		const bubble = el("div", { class: "bubble markdown steer-bubble" });
		setUserRichText(bubble, m.text);
		const queuedPosition = m.delivered
			? 0
			: state.messages
					.filter((candidate) => candidate.kind === "steer" && !candidate.delivered)
					.indexOf(m) + 1;
		bubble.append(
			el(
				"span",
				{ class: `steer-badge${m.delivered ? " delivered" : ""}` },
				...steerBadgeContent(m.delivered, Math.max(queuedPosition, 1)),
			),
		);
		return el("div", { class: "row row-user row-steer" }, bubble);
	}
	if (m.kind === "assistant") {
		const hasText = Boolean(m.text.trim());
		const hasThinking = Boolean(state.showThinking && m.thinking.trim());
		const internalOnly = !hasText;
		const wrap = el("div", {
			class: `row row-assistant${!hasText && !hasThinking ? " display-hidden" : ""}`,
			"data-internal-only": internalOnly ? "1" : "0",
			"aria-hidden": String(!hasText && !hasThinking),
		});
		const avatar = el("div", { class: "avatar" });
		avatar.append(el("span", { class: "avatar-icon" }, "✦"));
		wrap.append(avatar);
		const body = el("div", { class: "body" });
		if (m.thinking) {
			const t = el("div", {
				class: `thinking${state.showThinking ? "" : " display-hidden"}`,
				"aria-hidden": String(!state.showThinking),
			});
			// Default: expanded (▾). Click to collapse.
			t.append(el("span", { class: "thinking-toggle" }, "▾ thinking"));
			const pre = el("pre", { class: "thinking-body" }, m.thinking);
			t.append(pre);
			t.addEventListener("click", () => {
				pre.classList.toggle("hidden");
				t.querySelector(".thinking-toggle")!.textContent = pre.classList.contains("hidden")
					? "▸ thinking"
					: "▾ thinking";
			});
			body.append(t);
		}
		const text = el("div", { class: "text markdown" }, " ");
		setRichText(text, m.text || " ");
		body.append(text);
		body.append(makeAssistantMetaRow(() => m, m.ts));
		body.append(
			makeAssistantControls(
				() => m,
				makeVoiceActions(
					() => m.voiceLong ?? "",
					() => m.voiceMedium ?? "",
					() => m.voiceShort ?? "",
					() => m.entryId,
				),
			),
		);
		// Read-along box for the medium/short spoken variants (long is
		// TTS-only). Populated from state at render time; stays hidden
		// until a variant exists.
		const voiceBox = makeVoiceTextBox();
		updateVoiceTextBox(voiceBox, m);
		voiceBoxByMessage.set(m, voiceBox);
		body.append(voiceBox);
		wrap.append(body);
		return wrap;
	}
	if (m.kind === "tool") {
		const wrap = el("div", {
			class: `row row-tool${state.showToolCalls ? "" : " display-hidden"}`,
			"aria-hidden": String(!state.showToolCalls),
		});
		const card = el("div", { class: "tool-card" });
		const toolPath = toolPathFromArgs(m.args);
		mountToolHead(card, m.name, m.args, toolPath);
		if (m.result !== undefined) {
			appendToolResult(card, m.result, m.isError ?? false);
		} else if (m.interrupted) {
			// A replayed tool call whose session died before a result was
			// written. Nothing is executing it, so don't show the indefinite
			// "running…" spinner — surface it as interrupted instead.
			card.append(el("div", { class: "tool-interrupted" }, "⚠ interrupted (session ended)"));
		} else {
			card.append(el("div", { class: "tool-pending" }, "running…"));
		}
		wrap.append(card);
		return wrap;
	}
	if (m.kind === "note") {
		// Extension-injected display note (e.g. /imggen's model-free image
		// result or a delegate report). Pure markdown render — same pipeline
		// as assistant text, lightweight row (no avatar, no LLM rewrite
		// buttons), with direct local TTS and copy controls when speakable.
		const row = el("div", { class: "row row-note" });
		const body = el("div", { class: "body" });
		const text = el("div", { class: "text markdown" }, " ");
		setRichText(text, m.text || " ");
		body.append(
			m.voicePlayback
				? el(
						"details",
						{ class: "relay-playback-note" },
						el("summary", {}, "Voice playback (approximate)"),
						text,
					)
				: text,
		);
		const canSpeak = !m.voicePlayback && !m.structural && Boolean(m.text.trim());
		if (m.ts !== undefined || canSpeak) {
			const meta = el("div", { class: "note-meta" });
			if (m.ts !== undefined) meta.append(makeTimestampEl(m.ts));
			if (canSpeak) {
				const actions = el("div", {
					class: "message-actions note-actions",
					role: "toolbar",
					"aria-label": "Note actions",
				});
				actions.append(
					makeSpeakButton(
						() => m.text,
						"Speak this message",
						"message-action speak-btn",
						"message-action-icon",
					),
					makeMessageActionButton("copy", "Copy this note", (button) => {
						if (!services.copyText) return;
						void services.copyText(m.text).then((ok) => {
							button.classList.toggle("is-success", ok);
							showToast(ok ? "Note copied." : "Clipboard access denied.", ok ? "info" : "error");
						});
					}),
					makeSelectTextButton(() => m.text),
				);
				meta.append(actions);
			}
			body.append(meta);
		}
		row.append(body);
		return row;
	}
	// error (voice-reply is attached inline to the assistant row, never
	// rendered as its own node, so it never reaches here — narrow so the
	// remaining union is just the error case with `.text`.)
	if (m.kind !== "error") return el("div", { class: "row" });
	return el("div", { class: "row row-error" }, el("div", { class: "body" }, m.text));
}

/** Enable spellcheck & autocapitalisation for normal text, disable while typing a /slash command. */
export function syncInputWritingAttrs(input: HTMLTextAreaElement | null): void {
	if (!input) return;
	const isSlash = input.value.startsWith("/");
	input.spellcheck = !isSlash;
	input.setAttribute("autocapitalize", isSlash ? "off" : "sentences");
}

function isCompactOrTouchViewport(): boolean {
	if (typeof window === "undefined") return false;
	return (
		window.innerWidth <= 720 ||
		Boolean(
			typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches,
		)
	);
}

function syncComposerSendHints(): void {
	const input = document.querySelector<HTMLTextAreaElement>("#input");
	const sendBtn = document.querySelector<HTMLButtonElement>("#send-btn");
	const enterSends = effectiveEnterToSend();
	const modKey =
		typeof navigator !== "undefined" && navigator.platform.includes("Mac") ? "⌘" : "Ctrl";
	if (input) {
		input.placeholder = isCompactOrTouchViewport()
			? "Send a message"
			: enterSends
				? "Send a message  ·  Shift+Enter for new line"
				: `Send a message  ·  ${modKey}+Enter to send`;
	}
	if (sendBtn && !state.isStreaming) {
		sendBtn.title = enterSends ? "Send (Enter)" : `Send (${modKey}+Enter)`;
	}
}

/** Apply the current per-session and device display preferences to the UI. */
export function syncDisplayPreferences(): void {
	applyTheme(state.theme);
	syncComposerSendHints();
	const thinkingHidden = !state.showThinking;
	for (const node of document.querySelectorAll<HTMLElement>("#messages .thinking")) {
		node.classList.toggle("display-hidden", thinkingHidden);
		node.setAttribute("aria-hidden", String(thinkingHidden));
	}
	const voiceBtn = document.querySelector<HTMLElement>("#voice-btn");
	const voiceEnabled = state.voiceMode !== "off";
	const voiceDescription = VOICE_MODE_DESCRIPTIONS[state.voiceMode];
	voiceBtn?.classList.toggle("voice-mode-on", voiceEnabled);
	voiceBtn?.setAttribute("title", voiceDescription);
	const headerVoice = document.querySelector<HTMLElement>("#header-voice");
	if (headerVoice) {
		headerVoice.dataset.voiceMode = state.voiceMode;
		headerVoice.classList.toggle("on", state.voiceMode === "reply");
		headerVoice.classList.toggle("voice-send", state.voiceMode === "send");
		headerVoice.setAttribute("aria-label", voiceDescription);
		headerVoice.setAttribute("title", `${voiceDescription} — click to cycle Off → V → V+`);
		const icon =
			state.voiceMode === "reply"
				? VOICE_MODE_REPLY_ICON
				: state.voiceMode === "send"
					? VOICE_MODE_SEND_ICON
					: VOICE_MODE_OFF_ICON;
		headerVoice.innerHTML = icon;
	}
	const autoStopBtn = document.querySelector<HTMLButtonElement>("#voice-autostop-btn");
	if (autoStopBtn) {
		const autoStop = state.voiceAutoStop;
		const desc = autoStop
			? "Auto-stop after 4s pause (click for manual stop with 60s pause limit)"
			: "Manual stop with 60s pause limit (click for 4s auto-stop)";
		autoStopBtn.textContent = autoStop ? "Auto 4s" : "Manual";
		autoStopBtn.classList.toggle("is-manual", !autoStop);
		autoStopBtn.setAttribute("aria-pressed", String(!autoStop));
		autoStopBtn.setAttribute("aria-label", desc);
		autoStopBtn.setAttribute("title", desc);
	}
	const toolsHidden = !state.showToolCalls;
	for (const node of document.querySelectorAll<HTMLElement>("#messages .row-tool")) {
		node.classList.toggle("display-hidden", toolsHidden);
		node.setAttribute("aria-hidden", String(toolsHidden));
	}
	for (const node of document.querySelectorAll<HTMLElement>(
		'#messages .row-assistant[data-internal-only="1"]',
	)) {
		const hasThinking = Boolean(node.querySelector(".thinking-body")?.textContent?.trim());
		const hidden = !state.showThinking || !hasThinking;
		node.classList.toggle("display-hidden", hidden);
		node.setAttribute("aria-hidden", String(hidden));
	}
}

/**
 * Sync the queued/delivered badges on rendered steering bubbles to the
 * current `state.messages`. Steering messages flip `delivered` from
 * false → true as the agent consumes them (driven by `queue_update`),
 * and we update the DOM in place rather than re-rendering the whole
 * transcript. Steer bubbles are matched to cache entries in DOM order,
 * which matches `state.messages` order.
 */
export function syncSteerBadges(): void {
	const steered = state.messages.filter((m) => m.kind === "steer");
	const nodes = document.querySelectorAll<HTMLElement>(".row-steer .steer-badge");
	let queuedPosition = 0;
	steered.forEach((m, i) => {
		if (m.kind !== "steer") return;
		const node = nodes[i];
		if (!node) return;
		if (m.delivered) {
			node.replaceChildren(...steerBadgeContent(true, 0));
		} else {
			queuedPosition += 1;
			node.replaceChildren(...steerBadgeContent(false, queuedPosition));
		}
		node.classList.toggle("delivered", m.delivered);
	});
}

/**
 * Show the spinning indicator on a speak button (generate/synthesize
 * phase). Captures the idle label the first time so it can be restored.
 */
function setBtnLoading(btn: HTMLElement): void {
	if (!btn.dataset.idleLabel) btn.dataset.idleLabel = btn.innerHTML;
	btn.textContent = "";
	btn.append(Object.assign(document.createElement("span"), { className: "speak-spinner" }));
	btn.classList.add("is-loading");
}

/** Steer-message badge content: a delivered tick, or a clock and queue position. */
function steerBadgeContent(delivered: boolean, queuedPosition: number): (Node | string)[] {
	return delivered ? ["✓ delivered"] : [iconEl(CLOCK_ICON), ` queued #${queuedPosition}`];
}

const VOICE_ICONS = { long: LONG_ICON, medium: MEDIUM_ICON, short: SHORT_ICON } as const;
const VOICE_NAMES = { long: "Long TTS", medium: "Medium TTS", short: "Short TTS" } as const;

/**
 * Clear the outstanding /voice-last request, if any: restore its button (a
 * voice-mode request has none), drop the pending state and the "generating…"
 * banner. Called on cancel, on a failure notice, and before a new request
 * replaces it. Once cleared, the reply (should one still arrive) is kept but
 * not auto-played (see pendingReplyText).
 */
export function resetPendingVoice(): void {
	if (!state.pendingVoiceVariant) return;
	const btn = state.pendingVoiceBtn;
	if (btn) {
		btn.classList.remove("is-loading");
		btn.innerHTML = btn.dataset.idleLabel ?? VOICE_ICONS[state.pendingVoiceVariant];
	}
	state.pendingVoiceVariant = null;
	state.pendingVoiceEntryId = null;
	state.pendingVoiceBtn = null;
	clearVoiceStatus();
	refreshStatus();
}

/**
 * Record a /voice-last request as outstanding and raise the "generating…"
 * banner. `btn` is the pressed variant button (spinning), or null for voice
 * mode's automatic Long. Replaces any earlier outstanding request so its
 * button is not left spinning.
 */
export function beginPendingVoice(
	variant: "long" | "medium" | "short",
	btn: HTMLElement | null,
	entryId: string,
): void {
	resetPendingVoice();
	if (btn) setBtnLoading(btn);
	state.pendingVoiceVariant = variant;
	state.pendingVoiceBtn = btn;
	state.pendingVoiceEntryId = entryId;
	showVoiceStatus(`${VOICE_NAMES[variant]} · generating spoken text via ${voiceRewriteLabel()}…`);
	refreshStatus();
}

/** Structural slice updateVoiceTextBox needs from an assistant message. */
interface VoiceTextSource {
	voiceMedium?: string;
	voiceShort?: string;
}

/**
 * Read-along box per assistant message, so a voice-reply arriving for a
 * specific message can update that message's box. A WeakMap keyed by the message
 * object: rows are rebuilt on re-render, and stale entries are ignored by
 * voiceBoxForMessage() when their element is no longer in the document.
 */
const voiceBoxByMessage = new WeakMap<object, HTMLElement>();

/** The read-along box rendered for `message`, if it is still in the document. */
export function voiceBoxForMessage(message: object): HTMLElement | null {
	const box = voiceBoxByMessage.get(message);
	return box?.isConnected ? box : null;
}

/**
 * Make an empty, hidden .voice-text read-along box. Populated by
 * updateVoiceTextBox() once a medium/short variant is generated. Long
 * is TTS-only and never appears here.
 */
function makeVoiceTextBox(): HTMLDivElement {
	return el("div", { class: "voice-text hidden" });
}

/**
 * A speak button: reads getText() through the local TTS path (voice.ts owns
 * the idle/loading/playing states, keyed on the button element). Used by the
 * assistant voice strip and by a user message's action strip.
 */
function makeSpeakButton(
	getText: () => string,
	title: string,
	className: string,
	iconClass: string,
): HTMLButtonElement {
	const button = el("button", {
		class: className,
		type: "button",
		"aria-label": title,
		title,
	}) as HTMLButtonElement;
	button.append(el("span", { class: iconClass, "aria-hidden": "true", html: SPEAK_ICON }));
	button.addEventListener("click", () => {
		const text = getText().trim();
		if (text) services.toggleSpeak?.(text, button);
	});
	return button;
}

function makeVoiceActions(
	getLongText: () => string,
	getMediumText: () => string,
	getShortText: () => string,
	getEntryId: () => string | undefined,
): HTMLElement {
	const actions = el("div", {
		class: "voice-actions",
		role: "toolbar",
		"aria-label": "Voice actions",
	});
	actions.append(
		makeVoiceVariantButton("long", getLongText, "Speak the detailed spoken version", getEntryId),
		makeVoiceVariantButton("medium", getMediumText, "Speak a summary of the answer", getEntryId),
		makeVoiceVariantButton(
			"short",
			getShortText,
			"Speak a brief summary of the answer",
			getEntryId,
		),
	);
	return actions;
}

/**
 * Chat notice for a model turn that ended in a provider error. pi retries only
 * transient errors and shows its own retry banner for those, so this never
 * promises a retry. A 413 is called out because resending fails the same way.
 */
export function modelErrorNotice(errorMessage: string | undefined): string {
	const raw = errorMessage ?? "";
	if (/\b413\b|request entity too large|payload_too_large/i.test(raw)) {
		return "The request was too large for the provider (HTTP 413), usually because of images in the chat history. Run /compact or start a new chat.";
	}
	const detail = raw
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 300);
	return detail ? `Model returned an error: ${detail}` : "Model returned an error.";
}

function makeVoiceTextSection(icon: string, label: string, text: string): HTMLElement {
	const s = el("div", { class: "voice-text-section" });
	s.append(el("div", { class: "voice-text-label" }, iconEl(icon), ` ${label}`));
	const body = el("div", { class: "markdown" });
	setRichText(body, text);
	s.append(body);
	return s;
}

/**
 * (Re)populate a read-along .voice-text box from an assistant message's
 * readable spoken variants. Renders medium then short (each with a small
 * label) so pressing MedTTS and ShortTTS in sequence accumulates both.
 * Clears + hides the box when neither variant exists yet. Idempotent —
 * safe to call on every voice-reply arrival.
 */
export function updateVoiceTextBox(box: HTMLElement, m: VoiceTextSource): void {
	const medium = m.voiceMedium?.trim() ?? "";
	const short = m.voiceShort?.trim() ?? "";
	box.replaceChildren();
	if (!medium && !short) {
		box.classList.add("hidden");
		return;
	}
	box.classList.remove("hidden");
	if (medium) box.append(makeVoiceTextSection(MEDIUM_ICON, "MedTTS", medium));
	if (short) box.append(makeVoiceTextSection(SHORT_ICON, "ShortTTS", short));
}

/**
 * A spoken-variant speak button (LongTTS / MedTTS / ShortTTS),
 * shown on every assistant row. Two behaviors depending on whether the
 * variant has been generated yet:
 *
 *   - Already generated (getText() non-empty): a normal speak toggle —
 *     press once to play, press again to stop.
 *   - Not yet generated: the press requests generation of JUST this
 *     variant (/voice-last <variant>), shows a spinner, and records this
 *     variant + button in state so the voice-reply handler auto-plays
 *     THIS variant on THIS button when it arrives. One press, one play.
 *
 * long is TTS-only; medium and short are also rendered as readable text
 * below the reply (see updateVoiceTextBox) so the user can read along.
 */
export function makeVoiceVariantButton(
	variant: "long" | "medium" | "short",
	getText: () => string,
	title: string,
	getEntryId: () => string | undefined,
): HTMLElement {
	const icon = VOICE_ICONS[variant];
	const label = variant === "long" ? "Long" : variant === "medium" ? "Med" : "Short";
	const btn = el("button", { class: "speak-btn voice-variant-btn", title }) as HTMLButtonElement;
	btn.append(
		el("span", { class: "voice-icon", html: icon }),
		el("span", { class: "voice-label" }, label),
	);
	btn.dataset.voiceVariant = variant;
	btn.setAttribute("aria-label", title);
	btn.addEventListener("click", () => {
		// Second press while this variant is still being written: cancel it.
		// The row can be re-rendered mid-generation, leaving the pending button
		// detached; its replacement counts as the same press.
		const entryId = getEntryId();
		if (entryId && state.pendingVoiceEntryId === entryId && state.pendingVoiceVariant === variant) {
			resetPendingVoice();
			return;
		}
		const existing = getText().trim();
		if (existing) {
			// Variant already generated — play it directly.
			services.toggleSpeak?.(existing, btn);
			return;
		}
		if (!entryId || !/^[\w-]+$/.test(entryId)) {
			showToast(
				"This answer isn't available for rewriting yet. Wait for it to finish or reopen the chat.",
				"warning",
			);
			return;
		}
		beginPendingVoice(variant, btn, entryId);
		services.sendSlashCommand?.(`/voice-last ${variant} --entry ${entryId}`);
	});
	return btn;
}

function previousUserPrompt(message: PersistedMessage): string | null {
	const index = state.messages.indexOf(message);
	if (index < 0) return null;
	for (let i = index - 1; i >= 0; i--) {
		const candidate = state.messages[i];
		if (candidate.kind === "user") return candidate.text;
	}
	return null;
}

type MessageIcon = "copy" | "select" | "retry" | "continue" | "fork" | "share" | "listen";

function messageIcon(name: MessageIcon): HTMLElement {
	const paths: Record<MessageIcon, string> = {
		copy: '<rect x="8" y="8" width="10" height="10" rx="1.5"/><path d="M6 15H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v1"/>',
		select:
			'<path d="M4 8V5a1 1 0 0 1 1-1h3"/><path d="M16 4h3a1 1 0 0 1 1 1v3"/><path d="M20 16v3a1 1 0 0 1-1 1h-3"/><path d="M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8 9h8"/><path d="M8 12h8"/><path d="M8 15h5"/>',
		retry:
			'<path d="M20 11a8 8 0 0 0-14.7-4L3 9"/><path d="M3 4v5h5"/><path d="M4 13a8 8 0 0 0 14.7 4L21 15"/><path d="M21 20v-5h-5"/>',
		continue: '<path d="M4 12h15"/><path d="m13 6 6 6-6 6"/>',
		fork: '<circle cx="6" cy="5" r="2"/><circle cx="18" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M6 7v4a4 4 0 0 0 4 4h6"/><path d="M18 7v3"/>',
		share:
			'<path d="M14 5h5v5"/><path d="m19 5-8 8"/><path d="M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>',
		listen:
			'<path d="M4 10v4"/><path d="M8 8v8"/><path d="M12 6v12"/><path d="M16 9v6"/><path d="M20 11v2"/>',
	};
	return el("span", {
		class: "message-action-icon",
		"aria-hidden": "true",
		html: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`,
	});
}

function makeMessageActionButton(
	icon: MessageIcon,
	title: string,
	onClick: (button: HTMLButtonElement) => void,
): HTMLButtonElement {
	const button = el("button", {
		class: "message-action",
		type: "button",
		"aria-label": title,
		title,
	});
	button.setAttribute("aria-label", title);
	button.append(messageIcon(icon));
	button.addEventListener("click", () => onClick(button));
	return button as HTMLButtonElement;
}

function makeSelectTextButton(getText: () => string, title = "Select text"): HTMLButtonElement {
	return makeMessageActionButton("select", title, () => {
		const text = getText();
		if (!text.trim()) return;
		openSelectTextModal(text, {
			title,
			copyText: services.copyText,
			showToast,
		});
	});
}

/**
 * The fork control: an `<a href="/fork/<session>/<n>" target="_blank">`, so
 * a tap opens the fork in a new window (the fork is made when that URL
 * loads) and this chat stays put. The message ordinal may not exist yet (a
 * streaming reply), so the href is refreshed whenever the pointer or focus
 * arrives and left off until `getSeq` has one.
 */
function makeForkLink(getSeq: () => number | undefined): HTMLAnchorElement {
	const title = "Fork this conversation here";
	const link = el("a", {
		class: "message-action",
		"aria-label": title,
		title,
		target: "_blank",
		rel: "noopener",
	}) as HTMLAnchorElement;
	link.append(messageIcon("fork"));
	const refreshHref = () => {
		const seq = getSeq();
		if (state.sessionId && seq !== undefined) link.href = forkPath(state.sessionId, seq);
		else link.removeAttribute("href");
	};
	refreshHref();
	for (const type of ["pointerdown", "touchstart", "mouseenter", "focus"]) {
		link.addEventListener(type, refreshHref, { passive: true });
	}
	return link;
}

/**
 * Common actions for an assistant response. Actions resolve the message
 * lazily so the same bar can be attached to a streaming placeholder before
 * its final text and sequence number exist.
 */
function makeAssistantActionBar(getMessage: () => PersistedMessage | null): HTMLElement {
	const bar = el("div", {
		class: "message-actions assistant-actions",
		role: "toolbar",
		"aria-label": "Answer actions",
	});
	const sendActionPrompt = (text: string) => {
		if (state.isStreaming) {
			showNotice("Wait for the current response to finish first.", "warning", {
				key: "response-busy",
				resolved: () => !state.isStreaming,
			});
			return;
		}
		if (services.sendPrompt?.(text)) showToast("Message sent.");
	};
	bar.append(
		makeMessageActionButton("copy", "Copy this answer", (button) => {
			const message = getMessage();
			if (message?.kind !== "assistant" || !message.text.trim()) return;
			if (!services.copyText) return;
			void services.copyText(message.text).then((ok) => {
				button.classList.toggle("is-success", ok);
				showToast(ok ? "Answer copied." : "Clipboard access denied.", ok ? "info" : "error");
			});
		}),
		makeSelectTextButton(() => {
			const message = getMessage();
			return message?.kind === "assistant" ? message.text : "";
		}),
		makeMessageActionButton("retry", "Retry the previous request", () => {
			const message = getMessage();
			if (message?.kind === "assistant") {
				const prompt = previousUserPrompt(message);
				if (prompt) sendActionPrompt(prompt);
			}
		}),
		makeMessageActionButton("continue", "Ask the agent to continue", () => {
			sendActionPrompt("Continue from your last answer.");
		}),
	);
	return bar;
}

/** Keep conversation actions beside the timestamp, separate from reply controls. */
function makeAssistantMetaRow(
	getMessage: () => PersistedMessage | null,
	ts: number | undefined,
): HTMLElement {
	const row = el("div", { class: "assistant-meta" });
	if (ts !== undefined) row.append(makeTimestampEl(ts));
	const actions = el("div", {
		class: "message-actions assistant-meta-actions",
		role: "toolbar",
		"aria-label": "Conversation actions",
	});
	actions.append(
		makeForkLink(() => {
			const message = getMessage();
			return message?.kind === "assistant" ? message.seq : undefined;
		}),
		makeMessageActionButton("share", "Copy a shareable link to this chat", () => {
			services.copyShareLink?.();
		}),
	);
	row.append(actions);
	return row;
}

function makeAssistantControls(
	getMessage: () => PersistedMessage | null,
	voiceActions: HTMLElement,
): HTMLElement {
	const row = el("div", { class: "assistant-controls" });
	row.append(voiceActions, makeAssistantActionBar(getMessage));
	return row;
}

export function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== "object") return String(args ?? "");
	const a = args as Record<string, unknown>;
	if (typeof a.command === "string") return a.command;
	if (typeof a.path === "string" && typeof a.content === "string")
		return `${a.path} (${a.content.length} chars)`;
	if (typeof a.path === "string") return a.path;
	return JSON.stringify(a);
}

/**
 * Extract a filesystem path from a tool call's args, if it has one.
 * Covers the write / edit / read tools (which take `path`) and any
 * future tool that follows the same convention. Returns null for
 * tools whose args don't carry a path (bash, web_search, …).
 */
/**
 * The full, untruncated text for a tool call's args — shown when the
 * user expands the card. For bash this is the whole command (the
 * summary line truncates it); for structured tools we pretty-print
 * the args as JSON so the expanded view is readable. Returns null
 * when there's nothing useful to expand.
 */
function fullToolText(args: unknown): string | null {
	if (!args || typeof args !== "object") return null;
	const a = args as Record<string, unknown>;
	if (typeof a.command === "string") return a.command;
	try {
		return JSON.stringify(a, null, 2);
	} catch {
		return null;
	}
}

/**
 * Build a tool card's header: gear icon, the (truncated) one-line
 * summary, an optional file download link, and — when the full args
 * are long enough to be worth expanding — a clickable expand toggle.
 * The toggle reveals a `<pre class="tool-args">` with the complete
 * command/args, mirroring how the assistant "thinking" block collapses.
 *
 * `card` receives the head (and the hidden args body, if any) in
 * display order; callers then append the result/pending block after.
 */
function mountToolHead(
	card: HTMLElement,
	name: string,
	args: unknown,
	downloadPath: string | null,
): void {
	const summary = summarizeArgs(args);
	const full = fullToolText(args);
	// Only offer expansion when there's real content beyond the summary
	// line (long bash commands, structured args, etc.). Short calls
	// (e.g. `read` of a short path) get no toggle to avoid noise.
	const expandable = full !== null && full.length > 48;
	const head = el(
		"div",
		{ class: `tool-head${expandable ? " tool-head-expandable" : ""}` },
		el("span", { class: "tool-icon" }, "⚙"),
		el("span", { class: "tool-name" }, `${name} ${summary}`),
	);
	if (downloadPath) head.append(makeFileDownloadLink(downloadPath, state.sessionCwd));
	if (expandable && full !== null) {
		const toggle = el(
			"button",
			{ class: "tool-toggle", type: "button", title: "Show full command" },
			"▸",
		);
		head.append(toggle);
		const body = el("pre", { class: "tool-args hidden" }, full);
		// Clicking anywhere on the head (including the chevron button,
		// whose click bubbles up) flips the expanded body. The download
		// link stops its own propagation, so it stays a real link.
		head.onclick = () => {
			const open = body.classList.toggle("hidden");
			toggle.textContent = open ? "▸" : "▾";
			toggle.title = open ? "Show full command" : "Hide";
			head.classList.toggle("tool-head-open", !open);
		};
		card.append(head);
		card.append(body);
		return;
	}
	card.append(head);
}

/**
 * Completed tool calls stay as compact one-line rows. The command/arguments
 * and result remain available by clicking the row, but long tool output no
 * longer pushes the conversation away from the assistant's answer.
 */
function appendToolResult(card: HTMLElement, result: string, isError: boolean): void {
	const resultNode = el("pre", { class: `tool-result ${isError ? "tool-error" : ""}` }, result);
	resultNode.classList.add("tool-result-collapsed");
	card.append(resultNode);

	const head = card.querySelector<HTMLElement>(".tool-head");
	if (!head) return;
	head.classList.add("tool-head-expandable");
	let toggle = head.querySelector<HTMLButtonElement>(".tool-toggle");
	if (!toggle) {
		toggle = el(
			"button",
			{ class: "tool-toggle", type: "button", title: "Show tool details" },
			"▸",
		) as HTMLButtonElement;
		head.append(toggle);
	}
	const status = el(
		"span",
		{ class: `tool-status${isError ? " tool-status-error" : ""}` },
		isError ? "✕" : "✓",
	);
	const anchor = head.querySelector<HTMLElement>(".tool-download") ?? toggle;
	head.insertBefore(status, anchor);
	const argsNode = card.querySelector<HTMLElement>(".tool-args");
	const setExpanded = (expanded: boolean) => {
		argsNode?.classList.toggle("hidden", !expanded);
		resultNode.classList.toggle("tool-result-collapsed", !expanded);
		toggle!.textContent = expanded ? "▾" : "▸";
		toggle!.title = expanded ? "Hide tool details" : "Show tool details";
		head.classList.toggle("tool-head-open", expanded);
	};
	setExpanded(head.classList.contains("tool-head-open"));
	// Replace the running-card toggle: one handler owns both details sections.
	head.onclick = () => setExpanded(!head.classList.contains("tool-head-open"));
}

function toolPathFromArgs(args: unknown): string | null {
	if (!args || typeof args !== "object") return null;
	const a = args as Record<string, unknown>;
	return typeof a.path === "string" && a.path.length > 0 ? a.path : null;
}

/**
 * Build a download link anchor for a file the agent touched. Points
 * at the server's /api/file route, which streams any file inside the
 * agent project directory. Returns null if the path is empty.
 */
function makeFileDownloadLink(path: string, cwd: string | null): HTMLAnchorElement {
	const params = new URLSearchParams({ path });
	if (cwd && !path.startsWith("/")) params.set("cwd", cwd);
	const url = `/api/file?${params.toString()}`;
	return el(
		"a",
		{
			class: "tool-download",
			href: url,
			download: "", // hint the browser to save rather than navigate
			target: "_blank",
			rel: "noopener",
			title: `Download ${path}`,
			onclick: (e: Event) => {
				// Allow the default anchor navigation to happen (the `download`
				// attribute + Content-Disposition: attachment triggers a save).
				// Stop propagation so the click doesn't bubble into any
				// future card-level handler.
				e.stopPropagation();
			},
		},
		"⬇ download",
	) as HTMLAnchorElement;
}

/**
 * The scroll container is `.messages-wrap`, NOT `#messages`. The messages
 * div is the inner content that grows; .messages-wrap is the one with
 * overflow-y: auto. If you query #messages for scrollTop/scrollHeight,
 * both values are wrong (scrollTop is always 0, scrollHeight equals
 * clientHeight) and scrolling silently does nothing.
 */
function getScrollContainer(): HTMLElement {
	const el = document.querySelector(".messages-wrap");
	return (el ?? $("#messages")) as HTMLElement;
}

/**
 * True iff the user is currently sitting at the bottom of the messages
 * list (within a small tolerance). Used to decide whether new streamed
 * tokens should keep the viewport pinned to the latest line, or leave
 * the user alone when they've deliberately scrolled up to re-read
 * something.
 */
export function isAtBottom(): boolean {
	const scroller = getScrollContainer();
	const slack = 80; // px — generous so "near the bottom" counts as pinned
	return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= slack;
}

export function scrollToBottom(): void {
	const scroller = getScrollContainer();
	scroller.scrollTop = scroller.scrollHeight;
}

/**
 * Scroll only if the user is already at (or near) the bottom. If they've
 * scrolled up, do nothing — we don't want to yank them away from the
 * earlier text they were re-reading. Used during streaming so the cursor
 * line doesn't keep moving once the reader has looked away from it.
 */
export function scrollToBottomIfPinned(): void {
	if (isAtBottom()) scrollToBottom();
}

// ---------------------------------------------------------------------------
// "Jump to previous user message" navigation
// ---------------------------------------------------------------------------
//
// A floating button (bottom-right of the messages area) + Alt+↑ shortcut
// that walks UP through the user's own messages one at a time, so a long
// transcript's "where did I say X?" is a few clicks away instead of a
// scroll-hunt. Stateful: the first click lands on the newest user message
// strictly above the current view (or the newest overall when pinned at
// the bottom); each subsequent click moves one older. Manual scrolling
// resets the walk so the next click restarts from wherever the user
// landed. Steer bubbles (queued, not-yet-sent) are excluded — only real
// delivered user messages count as waypoints.

let currentUserMsgIndex: number | null = null;
// Guard so the scroll listener can tell a programmatic scroll (from
// scrollRowToTop) apart from the user dragging the scrollbar / wheel.
// Programmatic scrolls must NOT reset currentUserMsgIndex.
let programmaticScroll = false;
let programmaticScrollTimer: ReturnType<typeof setTimeout> | null = null;

/** All rendered user-message rows, excluding queued "steer" bubbles. */
function userMessageRows(): HTMLElement[] {
	return Array.from(document.querySelectorAll<HTMLElement>("#messages .row-user:not(.row-steer)"));
}

/**
 * Scroll a row to the top of the messages area with a small gap, using
 * scrollTop math (not Element.scrollIntoView) so it matches the
 * instant-scroll behavior used everywhere else here — no smooth-scroll
 * that would queue glides and fight the user. Sets the programmatic-scroll
 * guard so the scroll listener doesn't treat this as a manual scroll.
 */
function scrollRowToTop(row: HTMLElement, gap = 12): void {
	const scroller = getScrollContainer();
	const dy = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - gap;
	programmaticScroll = true;
	if (programmaticScrollTimer) clearTimeout(programmaticScrollTimer);
	scroller.scrollTop += dy;
	// The (single, non-smooth) scroll event fires within a few ms; give
	// the guard a short tail so any async scroll dispatch is covered.
	programmaticScrollTimer = setTimeout(() => {
		programmaticScroll = false;
	}, 80);
}

/** Flash a brief highlight on a user bubble so the jump target is visible. */
function highlightUserRow(row: HTMLElement): void {
	const bubble = row.querySelector<HTMLElement>(".bubble");
	if (!bubble) return;
	bubble.classList.remove("jump-highlight");
	// Force a reflow so the animation restarts when the same bubble is
	// jumped to twice in a row (otherwise the class re-add is a no-op).
	void bubble.offsetWidth;
	bubble.classList.add("jump-highlight");
}

/**
 * Jump to the previous user message. Repeated calls walk up the
 * transcript one user message at a time. See the block comment above
 * for the full state model.
 */
export function jumpToPrevUserMessage(): void {
	const rows = userMessageRows();
	if (rows.length === 0) return;
	let idx: number;
	if (currentUserMsgIndex === null) {
		// Start: land on the newest user message strictly above the
		// current top of view; if none (we're at the very top, or pinned
		// at the bottom with nothing above the top edge), fall back to the
		// newest user message overall.
		const viewTop = getScrollContainer().getBoundingClientRect().top + 1;
		idx = -1;
		for (let i = rows.length - 1; i >= 0; i--) {
			if (rows[i].getBoundingClientRect().bottom <= viewTop) {
				idx = i;
				break;
			}
		}
		if (idx === -1) idx = rows.length - 1;
	} else {
		idx = Math.max(0, currentUserMsgIndex - 1);
	}
	currentUserMsgIndex = idx;
	scrollRowToTop(rows[idx]);
	highlightUserRow(rows[idx]);
	updateJumpFabState();
}

/**
 * Reflect the current nav state onto the FAB: hide it entirely when there
 * are no user messages (welcome screen / fresh chat), disable it at the
 * oldest message (nothing further up), and show a position hint in the
 * tooltip once navigating.
 */
export function updateJumpFabState(): void {
	const fab = document.getElementById("jump-prev-user");
	if (!fab) return;
	const rows = userMessageRows();
	if (rows.length === 0) {
		fab.classList.add("hidden");
		return;
	}
	fab.classList.remove("hidden");
	const atOldest = currentUserMsgIndex !== null && currentUserMsgIndex <= 0;
	fab.toggleAttribute("disabled", atOldest);
	fab.setAttribute(
		"title",
		currentUserMsgIndex !== null
			? `Your message ${currentUserMsgIndex + 1} of ${rows.length} — click for the one above (Alt+↑)`
			: "Jump to your previous message (Alt+↑)",
	);
}

/**
 * Clear the nav position. Called on manual scroll (the user moved
 * themselves, so the next click should restart from the new position)
 * and on send (a new message was added). No-op when not navigating, so
 * it's cheap to call from a scroll listener.
 */
export function resetJumpNav(): void {
	if (currentUserMsgIndex === null) return;
	currentUserMsgIndex = null;
	updateJumpFabState();
}

/**
 * Build the floating "jump to previous user message" button. Lives in
 * the bottom-right corner of the main column, above the composer. Its
 * visibility / disabled state is driven by updateJumpFabState().
 */
function makeJumpPrevUserFab(): HTMLElement {
	return el("button", {
		class: "jump-prev-user hidden",
		id: "jump-prev-user",
		type: "button",
		"aria-label": "Jump to your previous message",
		title: "Jump to your previous message (Alt+↑)",
		onclick: () => jumpToPrevUserMessage(),
		// Speech-bubble + chevron (not a bare arrow): this FAB sits right above
		// the composer's circular Send button, so a plain up-arrow collides
		// with it visually (see the mobile "two identical buttons" report).
		html:
			'<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
			'<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="m8 10 4-4 4 4"/></svg>',
	});
}

/**
 * Build the floating "jump to the latest message" button. Sits just
 * below the jump-to-previous-user button in the same stacked FAB group.
 * Only meaningful when the view is scrolled away from the bottom, so
 * its visibility is driven by updateJumpToBottomFabState() (hidden while
 * pinned at the bottom).
 */
function makeJumpToBottomFab(): HTMLElement {
	return el("button", {
		class: "jump-to-bottom hidden",
		id: "jump-to-bottom",
		type: "button",
		"aria-label": "Jump to the latest message",
		title: "Jump to the latest message",
		onclick: () => {
			scrollToBottom();
			updateJumpToBottomFabState();
		},
		html:
			'<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
			'<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="m8 11 4 4 4-4"/></svg>',
	});
}

/**
 * Show the jump-to-bottom button only when the view is NOT already at
 * the bottom — once pinned there it's redundant. Called from the scroll
 * listener (every scroll, programmatic or not) and after explicit
 * scrollToBottom() calls.
 */
export function updateJumpToBottomFabState(): void {
	const fab = document.getElementById("jump-to-bottom");
	if (!fab) return;
	fab.classList.toggle("hidden", isAtBottom());
}

export function appendNode(node: HTMLElement, opts: { pin?: boolean } = {}): void {
	// Capture pinning BEFORE appending. The new node may be tall (a ⚙
	// tool card, a thinking block, a result <pre>), and once it's in the
	// DOM it grows scrollHeight while scrollTop stays put — so an
	// after-append isAtBottom() check would falsely report "not at
	// bottom" (the 80px slack is consumed by the new block itself) and
	// silently skip the scroll. Worse, that poisons pinning for the
	// rest of the turn: every later streamed token's
	// scrollToBottomIfPinned() would then no-op because isAtBottom()
	// stays false. Capturing pre-append fixes both.
	const wasPinned = isAtBottom();
	$("#messages").append(node);
	updateWelcomeVisibility();
	// `pin` = only follow if the user was already near the bottom before
	// this block landed. Use this for blocks that appear mid-stream (a
	// new assistant turn, a tool/bash card) so we don't yank someone who
	// has scrolled up to re-read. Default (false) force-scrolls — correct
	// for the user's own messages and for explicit commands like /help.
	if (!opts.pin || wasPinned) scrollToBottom();
	// A new row may change the user-message count (the jump button's
	// show/disabled state) and whether we are still pinned at the bottom.
	updateJumpFabState();
	updateJumpToBottomFabState();
}

// Live rendering for the streaming case: we mutate the last assistant
// message's text node in place as `message_update` events arrive. We
// DON'T re-render the whole list on every event (would lose the cursor
// and cause flicker).

/**
 * Live rendering for the streaming case: returns the `.text` <pre> node
 * AND the thinking container so message_update can update both in place.
 */
export function appendAssistantPlaceholder(
	message: Extract<PersistedMessage, { kind: "assistant" }>,
): LiveAssistantDom {
	const wrap = el("div", {
		class: "row row-assistant display-hidden",
		"data-internal-only": "1",
		"aria-hidden": "true",
	});
	const avatar = el("div", { class: "avatar" });
	avatar.append(el("span", { class: "avatar-icon" }, "✦"));
	wrap.append(avatar);
	const body = el("div", { class: "body" });
	// Thinking block — created expanded by default; populated as
	// message_update events stream in thinking content. If the model never
	// emits thinking, the container stays empty and we remove it at
	// message_end so it doesn't leave a stray "▾ thinking" header.
	const thinkingWrap = el("div", {
		class: `thinking hidden-thinking${state.showThinking ? "" : " display-hidden"}`,
		"aria-hidden": String(!state.showThinking),
	});
	// Default expanded (▾). Click to collapse.
	const thinkingToggle = el("span", { class: "thinking-toggle" }, "▾ thinking");
	const thinkingPre = el("pre", { class: "thinking-body" }, "");
	thinkingWrap.append(thinkingToggle);
	thinkingWrap.append(thinkingPre);
	thinkingWrap.addEventListener("click", () => {
		thinkingPre.classList.toggle("hidden");
		thinkingToggle.textContent = thinkingPre.classList.contains("hidden")
			? "▸ thinking"
			: "▾ thinking";
	});
	body.append(thinkingWrap);
	const pre = el("div", { class: "text markdown streaming" });
	body.append(pre);
	// Timestamp (once it is known) plus the fork/share controls share the
	// meta line above the control row; renderMessageNode repaints them on a
	// full re-render. The just-pushed assistant message is the last entry in
	// state.
	{
		const am = state.messages[state.messages.length - 1];
		body.append(
			makeAssistantMetaRow(() => message, am && am.kind === "assistant" ? am.ts : undefined),
		);
	}
	// Long/Med/Short spoken-variant buttons on EVERY assistant row, including
	// the live-streaming placeholder — the variants are generated on
	// demand on first press (see makeVoiceVariantButton), so they can be
	// shown unconditionally without waiting for a voice-reply to arrive.
	// The getter resolves to the last assistant message's variant, which
	// is what /voice-last voices anyway.
	body.append(
		makeAssistantControls(
			// Capture this row's message, not the latest assistant at click time.
			// Streaming mutates the same object, so text and seq stay up to date.
			() => message,
			makeVoiceActions(
				// This row's own message, not "the last assistant message": once a
				// newer turn exists the row is no longer last, and resolving by
				// position would then play/read some other reply's variant.
				() => message.voiceLong ?? "",
				() => message.voiceMedium ?? "",
				() => message.voiceShort ?? "",
				() => message.entryId,
			),
		),
	);
	// Read-along box (hidden until a medium/short variant lands). Returned
	// so the voice-reply handler can populate it live without a re-render.
	const voiceBox = makeVoiceTextBox();
	voiceBoxByMessage.set(message, voiceBox);
	body.append(voiceBox);
	wrap.append(body);
	appendNode(wrap, { pin: true });
	return { textPre: pre, thinkingWrap, thinkingPre, voiceTextBox: voiceBox };
}
export function appendToolCall(name: string, args: unknown, toolCallId: string): void {
	const wrap = el("div", {
		class: `row row-tool${state.showToolCalls ? "" : " display-hidden"}`,
		"aria-hidden": String(!state.showToolCalls),
	});
	const card = el("div", { class: "tool-card" });
	const toolPath = toolPathFromArgs(args);
	mountToolHead(card, name, args, toolPath);
	const pending = el("div", { class: "tool-pending" }, "running…");
	card.append(pending);
	wrap.append(card);
	// Each result must update its own row even when tools run in parallel.
	wrap.dataset.toolCallId = toolCallId;
	wrap.dataset.toolPending = "1";
	appendNode(wrap, { pin: true });
}

export function finalizeToolCall(
	toolCallId: string,
	result: string | undefined,
	isError: boolean,
): void {
	// Capture pinning BEFORE mutating — the result <pre> can be tall and
	// would otherwise falsely flip isAtBottom() to false, poisoning
	// pinning for the rest of the turn (see appendNode for the full
	// rationale).
	const wasPinned = isAtBottom();
	const row = $("#messages").querySelector<HTMLElement>(
		`[data-tool-call-id="${CSS.escape(toolCallId)}"][data-tool-pending="1"]`,
	);
	if (!row) return;
	delete row.dataset.toolPending;
	const card = row.querySelector<HTMLElement>(".tool-card");
	const pending = row.querySelector(".tool-pending");
	if (pending) pending.remove();
	if (card && result !== undefined) {
		appendToolResult(card, result, isError);
	}
	// Polite scroll based on pre-mutation pinning state. Without this,
	// the tall result <pre> grows the page without the viewport
	// following, leaving the user above the bottom and silently killing
	// autoscroll for every subsequent streamed token.
	if (wasPinned) scrollToBottom();
}

export function appendError(text: string, options?: NoticeOptions): void {
	showNotice(text, "error", options);
	appendNode(el("div", { class: "row row-error" }, el("div", { class: "body" }, text)));
}

/**
 * Inline scrollback marker for a completed compaction — the before→after
 * size, plus WHY it happened (the compaction reason). The status bar only
 * shows compaction *while it runs*; this leaves a durable trace in the chat
 * itself so "why did my history shrink / why is the meter low now?" is
 * answerable from the transcript. Ephemeral by design: rebuilt only from
 * live events, so it is not part of the on-disk transcript.
 */
export function appendCompactionChip(
	reason: string,
	tokensBefore: number | null,
	tokensAfter: number | null,
	willRetry: boolean,
): void {
	const k = (n: number): string => `${Math.round(n / 1000)}k`;
	const why =
		reason === "overflow"
			? `context overflow — condensed history${willRetry ? " and resuming the cut-off turn" : ""}`
			: reason === "manual"
				? "context compacted on request"
				: "context near the limit — condensed history";
	const sizes =
		tokensBefore != null && tokensAfter != null
			? ` · ${k(tokensBefore)} → ${k(tokensAfter)} tok`
			: tokensBefore != null
				? ` · ${k(tokensBefore)} tok before`
				: "";
	const row = el(
		"div",
		{ class: "row row-compaction" },
		el("div", { class: "compaction-chip" }, iconEl(SHRINK_ICON), ` ${why}${sizes}`),
	);
	appendNode(row);
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

/**
 * Turn a pi `sourceInfo.source` identifier into a short display name for
 * the package that owns a command. pi reports sources like
 * `npm:pi-web-access` or `../../pi-venice-image`; we want `pi-web-access` /
 * `pi-venice-image`. Falls back to the raw source.
 */
function packageDisplayName(source: string | undefined): string {
	if (!source) return "(extension)";
	const clean = source.replace(/^npm:/, "");
	const seg = clean.split("/").pop();
	return seg || source;
}

/** Group extension commands by their owning package (sourceInfo.source). */
function groupExtensionPackages(commands: PiCommand[]): Map<string, PiCommand[]> {
	const groups = new Map<string, PiCommand[]>();
	for (const c of commands) {
		const key = c.sourceInfo?.source ?? c.name;
		const list = groups.get(key);
		if (list) list.push(c);
		else groups.set(key, [c]);
	}
	return groups;
}

/** Update the capabilities badge in the header. */
export function refreshCapabilitiesBadge(): void {
	const caps = state.capabilities;
	const badge = document.getElementById("caps-badge");
	if (!badge) return;
	if (!caps || caps.length === 0) {
		badge.style.display = "none";
		return;
	}
	const skills = caps.filter((c) => c.source === "skill");
	const extPkgs = new Set(
		caps.filter((c) => c.source === "extension").map((c) => c.sourceInfo?.source ?? c.name),
	);
	const parts: string[] = [];
	if (skills.length) parts.push(`${skills.length} skill${skills.length !== 1 ? "s" : ""}`);
	if (extPkgs.size) parts.push(`${extPkgs.size} extension${extPkgs.size !== 1 ? "s" : ""}`);
	badge.textContent = parts.join(" · ");
	badge.style.display = "";
}

/** Show/hide the capabilities popover. */
export function toggleCapabilitiesPopover(): void {
	const existing = document.getElementById("caps-popover");
	if (existing) {
		existing.remove();
		return;
	}
	const caps = state.capabilities;
	if (!caps || caps.length === 0) return;

	const overlay = el("div", { class: "modal-overlay", id: "caps-popover" });
	const box = el("div", { class: "caps-popover-box" });

	box.append(el("h3", { text: "Loaded capabilities" }));

	const extCmds = caps.filter((c) => c.source === "extension");
	if (extCmds.length > 0) {
		box.append(el("div", { class: "caps-section-header" }, "Extensions"));
		const groups = groupExtensionPackages(extCmds);
		for (const [source, cmds] of [...groups.entries()].sort((a, b) =>
			packageDisplayName(a[0]).localeCompare(packageDisplayName(b[0])),
		)) {
			const pkg = el("div", { class: "caps-package" });
			const row = el("div", { class: "caps-row caps-pkg-row" });
			row.append(el("span", { class: "caps-name" }, packageDisplayName(source)));
			row.append(
				el("span", { class: "caps-pkg" }, `${cmds.length} command${cmds.length === 1 ? "" : "s"}`),
			);
			pkg.append(row);

			const commandList = el("div", { class: "caps-command-list" });
			for (const c of cmds) {
				const cr = el("div", { class: "caps-row caps-command-row" });
				cr.append(el("span", { class: "caps-name" }, `/${c.name}`));
				if (c.description) cr.append(el("span", { class: "caps-desc" }, c.description));
				commandList.append(cr);
			}
			pkg.append(commandList);
			box.append(pkg);
		}
	}

	const skillCmds = caps.filter((c) => c.source === "skill");
	if (skillCmds.length > 0) {
		box.append(el("div", { class: "caps-section-header" }, "Skills"));
		const list = el("div", { class: "caps-list" });
		for (const s of skillCmds) {
			const row = el("div", { class: "caps-row caps-simple-row" });
			row.append(el("span", { class: "caps-name" }, s.name.replace(/^skill:/, "")));
			if (s.description) row.append(el("span", { class: "caps-desc" }, s.description));
			list.append(row);
		}
		box.append(list);
	}

	// Prompts section — prompt templates (project/user `.md` files).
	const promptCmds = caps.filter((c) => c.source === "prompt");
	if (promptCmds.length > 0) {
		box.append(el("div", { class: "caps-section-header" }, "Prompts"));
		const list = el("div", { class: "caps-list" });
		for (const p of promptCmds) {
			const row = el("div", { class: "caps-row caps-simple-row" });
			row.append(el("span", { class: "caps-name" }, `/${p.name}`));
			if (p.description) row.append(el("span", { class: "caps-desc" }, p.description));
			list.append(row);
		}
		box.append(list);
	}

	box.append(
		el("button", { class: "btn caps-close-btn", text: "Close", onclick: () => overlay.remove() }),
	);
	mountModal(overlay, box, { label: "Loaded capabilities" });
}

/** Pending manual close action for the open worker chat (prevents double-submits). */
let workerClosePending: {
	sessionId: string;
	action: "done" | "stopped";
	timer: ReturnType<typeof setTimeout>;
} | null = null;

function clearWorkerClosePending(): void {
	if (!workerClosePending) return;
	clearTimeout(workerClosePending.timer);
	workerClosePending = null;
}

function closeCurrentWorker(action: "done" | "stopped"): void {
	const sessionId = state.sessionId;
	if (!sessionId) return;
	const sent = services.sendSlashCommand?.(`/delegate ${action}`) ?? false;
	if (!sent) {
		showToast("Not connected to server.", "warning");
		return;
	}
	clearWorkerClosePending();
	const timer = setTimeout(() => {
		if (workerClosePending?.sessionId === sessionId) {
			workerClosePending = null;
			refreshWorkerStatusBar();
		}
	}, 5_000);
	workerClosePending = { sessionId, action, timer };
	refreshWorkerStatusBar();
}

function createWorkerStatusBar(): HTMLElement {
	const bar = el("div", {
		class: "worker-status-bar",
		id: "worker-status-bar",
		role: "region",
		"aria-label": "Worker status",
		hidden: true,
	});
	const label = el("span", { class: "worker-status-label" }, "❓ Worker needs your input");
	const actions = el("div", { class: "worker-status-actions" });
	const doneBtn = el(
		"button",
		{
			type: "button",
			class: "worker-status-btn",
			"data-worker-action": "done",
			onclick: () => closeCurrentWorker("done"),
		},
		"Mark done",
	);
	const stopBtn = el(
		"button",
		{
			type: "button",
			class: "worker-status-btn",
			"data-worker-action": "stopped",
			onclick: () => closeCurrentWorker("stopped"),
		},
		"Mark stopped",
	);
	actions.append(doneBtn, stopBtn);
	bar.append(label, actions);
	return bar;
}

function currentWorkerStatus(): string | undefined {
	if (!state.sessionId) return undefined;
	return (
		state.extensionStatusLabels.delegation ??
		lastSessions.find((s) => s.id === state.sessionId)?.delegation?.status
	);
}

/** Show one-click close buttons above the composer when viewing a needs_input worker. */
export function refreshWorkerStatusBar(): void {
	const bar = document.getElementById("worker-status-bar");
	const status = currentWorkerStatus();
	const visible =
		Boolean(state.sessionId) &&
		status === "needs_input" &&
		!state.isStreaming &&
		!externalRunner()?.progress;
	if (!visible || workerClosePending?.sessionId !== state.sessionId) {
		clearWorkerClosePending();
	}
	if (!bar) return;
	bar.hidden = !visible;
	if (!visible) return;
	const pending = workerClosePending;
	const doneBtn = bar.querySelector<HTMLButtonElement>('[data-worker-action="done"]');
	const stopBtn = bar.querySelector<HTMLButtonElement>('[data-worker-action="stopped"]');
	if (doneBtn) {
		doneBtn.disabled = Boolean(pending);
		doneBtn.textContent = pending?.action === "done" ? "Saving…" : "Mark done";
	}
	if (stopBtn) {
		stopBtn.disabled = Boolean(pending);
		stopBtn.textContent = pending?.action === "stopped" ? "Saving…" : "Mark stopped";
	}
}

/** Last markup written to each voice slot, so refreshStatus skips no-op rebuilds. */
const voiceSlotHtml = new WeakMap<HTMLElement, string>();

export function refreshStatus(): void {
	refreshNotices();
	refreshWorkerStatusBar();
	refreshChoiceCard();
	const runner = externalRunner();
	const usingClaudeCode = Boolean(runner?.active);
	const modelLabel = activeChatModelLabel();

	// Escape the dynamic bits we interpolate into innerHTML below.
	const esc = escapeHtml;

	// The existing fixed-height bar has two lines. Normally its metadata can
	// wrap across both; activity temporarily takes the second line. Voice
	// controls remain reachable beside the metadata without adding height.
	const coreEl = $<HTMLSpanElement>("#status-core");
	if (coreEl) {
		// Core slot — clickable chips: ♥ pinned model · think level · visual context meter (click to compact).
		const chooseLabel = `${usingClaudeCode ? "Choose model" : "Choose pinned model"} — current: ${modelLabel}`;
		const core = [
			`<button type="button" class="status-core-btn status-model-chip" data-status-model="${usingClaudeCode ? "all" : "pinned"}" title="${esc(chooseLabel)}" aria-label="${esc(chooseLabel)}">${esc(modelLabel)}</button>`,
			// Thinking is selectable for Claude Code too (its effort); only the
			// context meter is Pi-specific.
			`<button type="button" class="status-core-btn status-think-chip" data-status-think title="Thinking level (/think)" aria-label="Choose thinking level">think: ${esc(runner?.active ? (runner.effort ?? "—") : state.currentThinking)}</button>`,
			...(!usingClaudeCode ? [contextFillHtml()] : []),
		].join(" ");
		if (voiceSlotHtml.get(coreEl) !== core) {
			voiceSlotHtml.set(coreEl, core);
			coreEl.innerHTML = core;
			// Full value on hover when truncated.
			coreEl.title = coreEl.textContent ?? "";
		}
	}

	paintStatusDynamic();

	// Voice slot — transport controls when the seekable #voice-bar above the
	// composer is NOT visible (e.g. while initial synthesis is in flight before
	// audio starts, or fallback). When #voice-bar is already visible, suppress
	// the duplicate play/pause/stop buttons here to keep the footer clean.
	const voiceEl = $<HTMLSpanElement>("#status-voice");
	if (voiceEl) {
		let html = "";
		if (
			state.audioPlaying ||
			state.audioPaused ||
			state.ttsInFlight > 0 ||
			state.pendingVoiceVariant
		) {
			if (state.audioPlaying || state.audioPaused) {
				if (!isVoiceBarVisible()) {
					const toggle = state.audioPaused
						? `<button class="status-voice-ctrl" data-voice-resume title="Resume playback" aria-label="Resume voice playback">${PLAY_ICON}</button>`
						: `<button class="status-voice-ctrl" data-voice-pause title="Pause playback" aria-label="Pause voice playback">${PAUSE_ICON}</button>`;
					const label = state.audioPaused ? "‖ paused" : "♪ playing";
					html = `${toggle}<button class="status-stop-voice" data-stop-voice title="Stop all voice" aria-label="Stop all voice playback">${STOP_ICON}</button> ${esc(label)}`;
				}
			} else {
				// Synthesizing — nothing to pause yet (no audio loaded). Keep the
				// single stop button with a spinner so the user can cancel.
				html = `<button class="status-stop-voice" data-stop-voice title="Stop all voice" aria-label="Cancel voice synthesis"><span class="speak-spinner"></span> ${state.ttsInFlight > 0 ? "synthesizing…" : "generating…"}</button>`;
			}
		}
		// Rebuild only on change: every status refresh lands here, and swapping the
		// button out mid-click (mousedown on the old node, mouseup on the new) loses
		// the click.
		if (voiceSlotHtml.get(voiceEl) !== html) {
			voiceSlotHtml.set(voiceEl, html);
			voiceEl.innerHTML = html;
		}
	}

	refreshCapabilitiesBadge();

	const mp = $<HTMLButtonElement>("#model-picker");
	// Show the human-readable name when we have it (e.g. "DeepSeek V4
	// Pro"), otherwise fall back to the raw id. Keep the raw id in the
	// title attribute for hover-tooltips.
	mp.textContent = modelLabel;
	mp.title = `All models (/model) — current: ${usingClaudeCode ? modelLabel : (state.currentModelId ?? "…")}`;
}

/**
 * Paint the dynamic slot — the transient, frequently-changing info:
 * streaming timer, retry loader, cost, queued steers, connection status.
 *
 * This is the only slot the 1s working tick touches while streaming, so a
 * new second of elapsed time (or a counting-down retry) repaints a few
 * characters instead of rebuilding the whole bar. All values are escaped
 * where they interpolate into innerHTML.
 */
/** Format a model output rate compactly enough for the single-line status bar. */
function formatTokenRate(tokensPerSecond: number): string {
	if (tokensPerSecond >= 100) return tokensPerSecond.toFixed(0);
	if (tokensPerSecond >= 10) return tokensPerSecond.toFixed(1);
	return tokensPerSecond.toFixed(2);
}

function tokenSpeedLabel(): string | null {
	const speed = state.streamingTokenSpeed;
	if (!speed) return null;
	if (speed.active) {
		if (speed.startedAt === null) return null;
		const elapsedSeconds = (Date.now() - speed.startedAt) / 1000;
		const tokens = speed.reportedOutputTokens ?? Math.ceil(speed.estimatedCharacters / 4);
		if (elapsedSeconds < 0.25 || tokens <= 0) return null;
		// Pi's usage snapshots are exact when a provider supplies them during
		// streaming. Most providers only return usage at completion, so mark
		// the character-derived live value clearly as an estimate.
		const prefix = speed.reportedOutputTokens === null ? "≈ " : "";
		return `${prefix}${formatTokenRate(tokens / elapsedSeconds)} tok/s`;
	}
	// Keep the completed-turn average visible once the agent is idle. Final
	// provider usage, when supplied, replaces the live character estimate.
	if (!state.isStreaming && speed.finalTokensPerSecond !== null) {
		const prefix = speed.reportedOutputTokens === null ? "≈ " : "";
		return `${prefix}${formatTokenRate(speed.finalTokensPerSecond)} tok/s`;
	}
	return null;
}

function paintStatusDynamic(): void {
	const dynEl = $<HTMLSpanElement>("#status-dynamic");
	if (!dynEl) return;
	const esc = escapeHtml;

	const dyn: string[] = [];
	const c = state.costTotal;
	// Cost only at turn boundaries — rendering it live mid-run made the bar
	// grow a new part on every message_update; it's a session total, not a
	// live meter, so painting it when the run ends is enough.
	if (c.cost > 0 && !state.isStreaming) dyn.push(`$${c.cost.toFixed(4)}`);
	if (state.isStreaming) {
		// Time compaction separately so a long checkpoint doesn't look like a stalled reply.
		const startedAt = state.compaction?.startedAt ?? state.streamingStartedAt;
		const elapsed = startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
		const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
		const ss = String(elapsed % 60).padStart(2, "0");
		if (state.compaction) {
			const label =
				state.compaction.reason === "manual"
					? "Saving chat summary"
					: state.compaction.reason === "overflow"
						? "Chat is too large for this model — condensing history"
						: "Preparing chat to fit this model's context";
			const progress = state.compaction.progress;
			const checkpoint =
				progress && progress.totalBytes > 0
					? ` · ${progress.phase === "history" ? "history" : "last turn"} ${Math.floor((progress.processedBytes / progress.totalBytes) * 100)}%`
					: "";
			dyn.push(`<span class="streaming-dot"></span> ${label} ${mm}:${ss}${checkpoint}`);
		} else {
			dyn.push(`<span class="streaming-dot"></span> streaming ${mm}:${ss}`);
		}
	}
	const tokenSpeed = tokenSpeedLabel();
	if (tokenSpeed) dyn.push(esc(tokenSpeed));
	if (state.retry) {
		// Mirror the CLI's retry loader verbatim:
		//   "Retrying (1/3) in 8s… (interrupt to cancel)"
		// plus the error message (the bit the CLI folds into the spinner
		// context but agentchatbox surfaces explicitly so you can see WHY
		// it's retrying — a transient 429 reads very differently from a
		// dead socket). Countdown is live-updated by startRetryCountdown.
		const r = state.retry;
		const secs = Math.max(0, Math.ceil(r.remainingMs / 1000));
		dyn.push(
			`<span class="retry-banner">↻ Retrying (${r.attempt}/${r.maxAttempts}) in ${secs}s — ${esc(r.errorMessage)}</span>`,
		);
	}
	// An external-runner task bypasses pi, so isStreaming is false; the extension
	// publishes its own heartbeat (model · tool · elapsed · quiet warning).
	const claudeProgress = externalRunner()?.progress;
	if (claudeProgress) dyn.push(`<span class="streaming-dot"></span> ${esc(claudeProgress)}`);
	if (state.pendingSteerCount > 0) dyn.push(`⟳ ${state.pendingSteerCount} queued`);
	if (state.connectionStatus !== "open") {
		const tag =
			state.connectionStatus === "stalled"
				? "⚠ stalled — reconnecting"
				: `[${state.connectionStatus}]`;
		dyn.push(`<span class="retry-banner">${esc(tag)}</span>`);
	}
	const html = dyn.join(" · ");
	// innerHTML (not textContent) so the streaming dot can be a styled,
	// flashing <span>. All interpolated bits are escaped above. The title
	// keeps the full value reachable on hover when the slot truncates.
	dynEl.innerHTML = html;
	dynEl.title = dynEl.textContent ?? "";
}

/** Replace only the core slot until refreshStatus; voice playback controls must stay usable. */
export function setStatusMessage(text: string): void {
	const coreEl = $<HTMLSpanElement>("#status-core");
	if (coreEl) {
		voiceSlotHtml.delete(coreEl);
		coreEl.textContent = text;
	}
	const dynEl = $<HTMLSpanElement>("#status-dynamic");
	if (dynEl) dynEl.textContent = "";
}

/** Visual context-window meter chip (click to compact). Shifts amber at >=75% and red at >=90%. */
function contextFillHtml(): string {
	const esc = escapeHtml;
	const cu = state.contextUsage;
	if (!cu || cu.contextWindow <= 0 || cu.tokens == null || cu.percent == null) {
		return `<button type="button" class="status-core-btn status-context-btn" data-status-compact title="Context usage — click to compact (/compact)" aria-label="Compact conversation context"><span class="context-meter-track" aria-hidden="true"><span class="context-meter-fill" style="width:0%"></span></span><span class="context-meter-text">? tok</span></button>`;
	}
	const pct = Math.max(0, Math.min(100, cu.percent));
	const usedK = Math.round(cu.tokens / 1000);
	const winK = Math.round(cu.contextWindow / 1000);
	const tone = pct >= 90 ? " is-danger" : pct >= 75 ? " is-warn" : "";
	const label = `${usedK}k/${winK}k (${cu.percent.toFixed(0)}%)`;
	const title = `Context: ${cu.tokens.toLocaleString()} / ${cu.contextWindow.toLocaleString()} tokens (${cu.percent.toFixed(0)}%) — click to compact (/compact)`;
	const aria = `Context ${cu.percent.toFixed(0)}% full. Click to compact conversation.`;
	return `<button type="button" class="status-core-btn status-context-btn${tone}" data-status-compact title="${esc(title)}" aria-label="${esc(aria)}"><span class="context-meter-track" aria-hidden="true"><span class="context-meter-fill" style="width:${pct.toFixed(1)}%"></span></span><span class="context-meter-text">${esc(label)}</span></button>`;
}

// ---------------------------------------------------------------------------
// Shell (the whole UI scaffold)
// ---------------------------------------------------------------------------

/**
 * Handlers for the header / composer buttons. main.ts wires these in
 * once at boot — renderShell just calls them. This indirection keeps
 * render.ts from importing slashes.ts and voice.ts at module top-level.
 */
/** Add an image thumbnail above the composer while it is attached to the draft. */
export function addImageAttachmentPreview(
	url: string,
	filename: string,
	onRemove: () => void,
	previewUrl = url,
): void {
	const previews = document.getElementById("attachment-previews");
	if (
		!previews ||
		Array.from(previews.children).some((card) => card.getAttribute("data-url") === url)
	)
		return;
	const card = el("div", { class: "attachment-preview" });
	card.dataset.url = url;
	card.append(
		el("img", { src: previewUrl, alt: `Attached image: ${filename}`, decoding: "async" }),
		el(
			"button",
			{
				class: "attachment-preview-remove",
				type: "button",
				title: `Remove ${filename}`,
				"aria-label": `Remove ${filename}`,
				onclick: () => {
					onRemove();
					card.remove();
				},
			},
			"×",
		),
	);
	previews.append(card);
}

/** Show a completed non-image attachment without inserting text into the draft. */
export function addFileAttachmentPreview(
	url: string,
	filename: string,
	size: number,
	onRemove: () => void,
): void {
	const previews = document.getElementById("attachment-previews");
	if (
		!previews ||
		Array.from(previews.children).some((card) => card.getAttribute("data-url") === url)
	)
		return;
	const preview = addFileUploadPreview(filename, size, "", () => {});
	preview.complete(url, onRemove);
}

const pendingUploadCards = new Set<HTMLElement>();

/**
 * Rebuild attachment previews after renderShell() replaces the composer DOM.
 * Keep active card nodes so progress/cancel callbacks still reach the visible
 * composer; completed attachments are rebuilt from their small state metadata.
 */
export function restoreAttachmentPreviews(): void {
	const previews = document.getElementById("attachment-previews");
	for (const card of pendingUploadCards) previews?.append(card);
	for (const [url, attachment] of state.uploadedImages) {
		addImageAttachmentPreview(
			url,
			attachment.filename,
			() => {
				state.uploadedImages.delete(url);
			},
			attachment.previewUrl,
		);
	}
	for (const [url, attachment] of state.uploadedFiles) {
		addFileAttachmentPreview(url, attachment.filename, attachment.size, () => {
			state.uploadedFiles.delete(url);
		});
	}
}

export interface FileUploadPreview {
	setProgress: (loaded: number, total: number) => void;
	complete: (url: string, onRemove: () => void) => void;
	fail: (message: string) => void;
	cancelled: () => void;
	remove: () => void;
}

function formatAttachmentBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/**
 * Show a persistent progress card for any file while it is transferred. Files
 * have no browser thumbnail, so leaving completed non-image cards in place
 * makes it clear that the attachment is ready to send.
 */
export function addFileUploadPreview(
	filename: string,
	size: number,
	/** Position in the current batch, e.g. "3 of 5". */
	position: string,
	onCancel: () => void,
): FileUploadPreview {
	const previews = document.getElementById("attachment-previews");
	if (!previews) {
		return {
			setProgress: () => {},
			complete: () => {},
			fail: () => {},
			cancelled: () => {},
			remove: () => {},
		};
	}
	const progress = el("progress", { max: Math.max(size, 1), value: 0 });
	const stateText = el("span", {
		class: "attachment-file-state",
		text: `Queued ${position}`,
	});
	const detailText = el("span", {
		class: "attachment-file-detail",
		text: `${formatAttachmentBytes(size)} · Keep this tab open; Android may pause background uploads`,
	});
	const cancelButton = el(
		"button",
		{
			class: "attachment-upload-cancel",
			type: "button",
			title: `Cancel upload of ${filename}`,
			"aria-label": `Cancel upload of ${filename}`,
			onclick: () => {
				cancelButton.disabled = true;
				stateText.textContent = "Cancelling…";
				onCancel();
			},
		},
		"Cancel",
	);
	const card = el(
		"div",
		{ class: "attachment-preview attachment-file attachment-uploading" },
		el("span", { class: "attachment-file-icon", text: "↥", "aria-hidden": "true" }),
		el(
			"div",
			{ class: "attachment-file-copy" },
			el("span", { class: "attachment-file-name", text: filename, title: filename }),
			stateText,
			detailText,
			progress,
		),
		cancelButton,
	);
	previews.append(card);
	pendingUploadCards.add(card);

	const addRemoveButton = (onRemove: () => void, label: string) => {
		card.append(
			el(
				"button",
				{
					class: "attachment-preview-remove",
					type: "button",
					title: label,
					"aria-label": label,
					onclick: () => {
						onRemove();
						card.remove();
					},
				},
				"×",
			),
		);
	};

	return {
		setProgress: (loaded, total) => {
			const safeTotal = Math.max(total, 1);
			const safeLoaded = Math.min(loaded, safeTotal);
			progress.max = safeTotal;
			progress.value = safeLoaded;
			const percent = Math.floor((safeLoaded / safeTotal) * 100);
			stateText.textContent =
				percent >= 100 ? "Uploaded · waiting for server…" : `Uploading ${position} · ${percent}%`;
			detailText.textContent = `${formatAttachmentBytes(safeLoaded)} of ${formatAttachmentBytes(safeTotal)}`;
		},
		complete: (url, onRemove) => {
			pendingUploadCards.delete(card);
			card.dataset.url = url;
			cancelButton.remove();
			progress.value = progress.max;
			card.classList.remove("attachment-uploading");
			card.classList.add("attachment-uploaded");
			stateText.textContent = "Uploaded · ready to send";
			detailText.textContent = formatAttachmentBytes(size);
			addRemoveButton(onRemove, `Remove ${filename}`);
		},
		fail: (message) => {
			pendingUploadCards.delete(card);
			cancelButton.remove();
			card.classList.remove("attachment-uploading");
			card.classList.add("attachment-upload-failed");
			stateText.textContent = "Upload failed";
			detailText.textContent = message;
			addRemoveButton(() => {}, `Dismiss ${filename}`);
		},
		cancelled: () => {
			pendingUploadCards.delete(card);
			cancelButton.remove();
			card.classList.remove("attachment-uploading");
			card.classList.add("attachment-upload-cancelled");
			stateText.textContent = "Upload cancelled";
			detailText.textContent = "This file was not attached";
			addRemoveButton(() => {}, `Dismiss ${filename}`);
		},
		remove: () => {
			pendingUploadCards.delete(card);
			card.remove();
		},
	};
}

/** Remove composer-only attachment previews after the draft is submitted. */
export function clearAttachmentPreviews(): void {
	document.getElementById("attachment-previews")?.replaceChildren();
}

export interface ShellHandlers {
	handleSend: () => void;
	persistDraft: (text: string) => void;
	historyBack: () => void;
	historyForward: () => void;
	showSlashMenu: () => void;
	handleSlashMenuKeydown: (event: KeyboardEvent) => boolean;
	handleSlash: (cmd: string) => void;
	openModelPicker: () => void;
	openPinnedModelPicker?: () => void;
	openThinkPicker: () => void;
	openCompactDialog?: () => void;
	openOverflowMenu: () => void;
	openOmniLive?: () => void;
	openOmniAssistant?: () => void;
	/** Toggle Voice mode from the header pill (mirrors the Settings row). */
	toggleVoiceMode: () => void;
	handleVoiceRecord: () => Promise<void>;
	cancelVoiceRecord: () => void;
	toggleVoiceAutoStop: () => void;
	/** Stop all voice playback + cancel in-flight TTS (status-bar stop button). */
	stopAllVoice: () => void;
	/** Pause TTS playback, holding position (status-bar pause button). */
	pauseVoice: () => void;
	/** Resume paused TTS playback (status-bar resume button). */
	resumeVoice: () => void;
	handleFileAttach: (e: Event) => Promise<void>;
	handlePaste: (e: ClipboardEvent) => Promise<void>;
	handleDrop: (e: DragEvent) => Promise<void>;
	abort: () => void;
	abortRetry: () => void;
	/** Pin/unpin any session by id (sidebar star). Server persists + rebroadcasts. */
	setSessionPinned: (sessionId: string, pinned: boolean) => void;
	/** Rename any session by id (sidebar pencil). Server appends to the JSONL. */
	renameSessionById: (sessionId: string, name: string) => void;
	/** Delete any session by id (sidebar trash). Server removes the JSONL. */
	deleteSession: (sessionId: string) => void;
	/** Move any session into another project folder (sidebar folder button). */
	moveSession: (sessionId: string, projectId: string) => void;
	/** Start a fresh Global chat without a confirmation prompt. */
	newGlobalSession: () => void;
	// --- Projects --------------------------------------------------------
	/** Start a new chat in a specific project (folder "+" button). */
	newSessionInProject: (projectId: string) => void;
	createProject: (input: {
		name: string;
		icon?: string;
		instructions?: string;
		defaultModelId?: string | null;
		defaultProvider?: string | null;
		defaultThinkingLevel?: import("../shared/protocol.js").ThinkingLevel | null;
	}) => void;
	updateProject: (input: {
		id: string;
		name?: string;
		icon?: string;
		instructions?: string;
		defaultModelId?: string | null;
		defaultProvider?: string | null;
		defaultThinkingLevel?: import("../shared/protocol.js").ThinkingLevel | null;
	}) => void;
	deleteProject: (id: string) => void;
	reorderProjects: (order: string[]) => void;
}

let shellHandlers: ShellHandlers | null = null;
export function registerShellHandlers(h: ShellHandlers): void {
	shellHandlers = h;
}

// ── Notifications and bottom activity status ────────────────────
// Routine info uses the footer; warnings/errors stay beside the composer.
// Voice preparation has its own persistent entry with an independent lifecycle.
let statusNoticeTimer: ReturnType<typeof setTimeout> | null = null;

function setStatusActivity(id: string, text: string, detail = text): void {
	const entry = document.getElementById(id);
	const activity = document.getElementById("status-activity");
	if (!entry || !activity) return;
	entry.textContent = text;
	entry.title = detail;
	entry.hidden = !text;
	activity.hidden = !Array.from(activity.children).some((child) => !(child as HTMLElement).hidden);
}

/** Info updates replace one footer entry; warnings/errors remain prominent. */
export function showToast(message: string, type: "info" | "warning" | "error" = "info"): void {
	if (type === "info") {
		setStatusActivity("status-notice", message);
		if (statusNoticeTimer) clearTimeout(statusNoticeTimer);
		statusNoticeTimer = setTimeout(() => {
			setStatusActivity("status-notice", "");
			statusNoticeTimer = null;
		}, 8000);
		return;
	}
	showNotice(message, type);
}

/** Voice preparation lasts until playback, cancellation or failure. */
export function showVoiceStatus(header: string, bodyPreview?: string): void {
	setStatusActivity(
		"status-voice-detail",
		header,
		[header, bodyPreview].filter(Boolean).join("\n\n"),
	);
}

export function clearVoiceStatus(): void {
	setStatusActivity("status-voice-detail", "");
}

/** Open footer details, including the spoken-text preview, on any screen size. */
function showStatusDetail(detail: string): void {
	if (!detail) return;
	const overlay = el("div");
	const box = el("div", { class: "modal-box" });
	box.append(el("h3", {}, "Status details"), el("div", { class: "status-detail-text" }, detail));
	mountModal(overlay, box, { label: "Status details" });
}

/** Fullscreen image lightbox with 1:1 zoom, pinch-to-zoom, swipe-down-to-close, and download. */
function openImageLightbox(img: HTMLImageElement): void {
	const src = img.currentSrc || img.getAttribute("src");
	if (!src) return;
	const alt = img.getAttribute("alt")?.trim() || src.split("/").pop()?.split("?")[0] || "Image";
	const overlay = el("div", { class: "modal-overlay lightbox-overlay", id: "image-lightbox" });
	const box = el("div", { class: "modal-box lightbox-box" });
	const closeBtn = el(
		"button",
		{
			class: "modal-close-btn lightbox-close-btn",
			type: "button",
			title: "Close",
			"aria-label": `Close Image preview: ${alt}`,
		},
		"✕",
	);
	const header = el(
		"div",
		{ class: "lightbox-header" },
		el("span", { class: "lightbox-caption", title: alt }, alt),
		closeBtn,
	);
	const stage = el("div", { class: "lightbox-stage" });
	const preview = el("img", {
		class: "lightbox-img",
		src,
		alt,
		draggable: false,
	}) as HTMLImageElement;
	stage.append(preview);

	const zoomBtn = el(
		"button",
		{
			class: "btn lightbox-btn",
			type: "button",
			title: "Toggle 100% zoom",
		},
		"Zoom 100%",
	) as HTMLButtonElement;

	const openLink = el(
		"a",
		{
			class: "btn lightbox-btn",
			href: src,
			target: "_blank",
			rel: "noopener noreferrer",
			download: "",
			title: "Download or open original image",
		},
		"Download",
	);
	const toolbar = el(
		"div",
		{ class: "lightbox-toolbar" },
		el("div", { class: "lightbox-actions" }, zoomBtn, openLink),
	);
	box.append(header, stage, toolbar);

	let gestures: ReturnType<typeof attachLightboxGestures> | null = null;
	const modal = mountModal(overlay, box, {
		label: `Image preview: ${alt}`,
		showCloseButton: false,
		onDismiss: () => gestures?.destroy(),
	});
	closeBtn.addEventListener("click", () => modal.dismiss());

	const syncZoomButton = (active: boolean) => {
		zoomBtn.textContent = active ? "Fit to screen" : "Zoom 100%";
		zoomBtn.setAttribute("aria-pressed", String(active));
	};

	gestures = attachLightboxGestures({
		overlay,
		box,
		stage,
		img: preview,
		onZoomStateChange: (active) => syncZoomButton(active),
		onDismiss: () => modal.dismiss(),
	});

	zoomBtn.addEventListener("click", () => {
		if (gestures!.isZoomed()) gestures!.reset();
		else gestures!.zoomTo100();
	});
	preview.addEventListener("click", (e) => {
		if (gestures!.shouldIgnoreMouseClick(e)) return;
		if (gestures!.isZoomed()) gestures!.reset();
		else gestures!.zoomTo100(e.clientX, e.clientY);
	});
}

let windowDndWired = false;
let windowDragDepth = 0;
let viewportHintListenerWired = false;

function setDropOverlayVisible(visible: boolean): void {
	let overlay = document.getElementById("drop-overlay");
	if (visible) {
		if (!overlay) {
			overlay = el(
				"div",
				{
					class: "drop-overlay",
					id: "drop-overlay",
					"aria-live": "polite",
				},
				el(
					"div",
					{ class: "drop-overlay-card" },
					el("div", { class: "drop-overlay-icon", "aria-hidden": "true" }, "↥"),
					el("div", { class: "drop-overlay-title" }, "Drop files to attach"),
					el(
						"div",
						{ class: "drop-overlay-sub" },
						"Images and files will attach to your current message",
					),
				),
			);
			document.body.append(overlay);
		}
		overlay.hidden = false;
	} else if (overlay) {
		overlay.hidden = true;
	}
}

function wireWindowFileDrop(): void {
	if (windowDndWired || typeof window === "undefined") return;
	windowDndWired = true;
	const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes("Files"));
	window.addEventListener("dragenter", (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		windowDragDepth++;
		setDropOverlayVisible(true);
	});
	window.addEventListener("dragover", (e) => {
		if (!hasFiles(e)) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
	});
	window.addEventListener("dragleave", (e) => {
		if (windowDragDepth <= 0) return;
		if (!e.relatedTarget || windowDragDepth === 1) {
			windowDragDepth = Math.max(0, windowDragDepth - 1);
		} else {
			windowDragDepth = Math.max(0, windowDragDepth - 1);
		}
		if (windowDragDepth === 0) setDropOverlayVisible(false);
	});
	window.addEventListener("drop", (e) => {
		windowDragDepth = 0;
		setDropOverlayVisible(false);
		if (!e.dataTransfer?.files?.length) return;
		e.preventDefault();
		void shellHandlers?.handleDrop(e);
	});
	window.addEventListener("blur", () => {
		windowDragDepth = 0;
		setDropOverlayVisible(false);
	});
}

function resetTransientShellAudioAndNotices(): void {
	if (state.audioPlaying || state.audioPaused || state.ttsInFlight > 0) {
		shellHandlers?.stopAllVoice();
	}
	state.audioPlaying = false;
	state.audioPaused = false;
	state.ttsInFlight = 0;
	if (statusNoticeTimer) clearTimeout(statusNoticeTimer);
	statusNoticeTimer = null;
	setStatusActivity("status-notice", "");
	setStatusActivity("status-voice-detail", "");
}

/**
 * Update the mounted chat shell in place when switching sessions or replaying a
 * transcript. Keeps #sidebar, #header, #composer, focus, and sidebar scroll
 * position intact instead of tearing down #app.
 */
export function refreshChatSurface(): void {
	if (!document.getElementById("messages") || !document.getElementById("sidebar")) {
		renderShell();
		return;
	}
	resetTransientShellAudioAndNotices();
	const titleEl = document.getElementById("title");
	if (titleEl) titleEl.textContent = state.title;
	renderHistory();
	clearAttachmentPreviews();
	restoreAttachmentPreviews();
	for (const row of document.querySelectorAll<HTMLElement>(".session-item")) {
		const active = Boolean(state.sessionId && row.dataset.sessionId === state.sessionId);
		row.classList.toggle("active", active);
		const link = row.querySelector<HTMLAnchorElement>(".session-item-link");
		if (link) {
			if (active) link.setAttribute("aria-current", "page");
			else link.removeAttribute("aria-current");
		}
	}
	refreshStatus();
	syncDisplayPreferences();
	syncInputWritingAttrs(document.querySelector<HTMLTextAreaElement>("#input"));
}

let closePlusMenuImpl: (() => void) | null = null;

/** Close the composer `+` popover menu if it is open. */
export function closePlusMenu(): void {
	closePlusMenuImpl?.();
}

export function renderShell(): void {
	if (!shellHandlers) {
		throw new Error(
			"renderShell called before registerShellHandlers — main.ts must wire the UI handlers first",
		);
	}
	closePlusMenu();
	closePlusMenuImpl = null;
	resetTransientShellAudioAndNotices();
	// Keep the attached voice drawer (and its live iframe/mic) mounted across
	// normal transcript renders. Reparenting an iframe would reload it.
	for (const child of [...document.body.children]) {
		if (child.id !== "relay-voice-ui" && child.id !== "drop-overlay") child.remove();
	}
	const root = el("div", { id: "app" });
	document.body.prepend(root);
	wireWindowFileDrop();

	// ── Sidebar ────────────────────────────────────────────────────
	const sidebar = el("aside", {
		class: "sidebar",
		id: "sidebar",
		"aria-label": "Conversations and projects",
	});
	const sidebarHeader = el("div", { class: "sidebar-header" });
	// Keep the two primary drawer actions on one compact line. New chat is an
	// <a href="/"> so middle/modifier clicks retain native new-tab behavior;
	// a plain click stays in the SPA and closes the drawer on touch layouts.
	const sidebarNewChat = el(
		"a",
		{
			class: "new-chat-btn",
			href: "/",
			rel: "noopener",
			"aria-label": "Start a new chat",
			title: "New chat — middle-click to open in a new tab",
			onclick: (e: MouseEvent) => {
				if (e.button !== 0) return;
				if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
				e.preventDefault();
				shellHandlers?.newGlobalSession();
				toggleSidebar(true);
			},
		},
		el("span", {
			class: "new-chat-icon",
			"aria-hidden": "true",
			html: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
		}),
		el("span", {}, "New chat"),
	);
	sidebarHeader.append(
		el(
			"button",
			{
				class: "icon-btn",
				type: "button",
				title: "Close sidebar",
				"aria-label": "Close sidebar",
				onclick: () => toggleSidebar(true),
			},
			"✕",
		),
		el("span", { class: "spacer" }),
		sidebarNewChat,
	);
	sidebar.append(sidebarHeader);

	// Semantic search box. /api/health resolves asynchronously after the shell
	// is painted, so keep the row in the DOM and reveal it when that result
	// arrives. Rendering it only when state.searchEnabled was already true made
	// visibility depend on whether a later transcript happened to rebuild the
	// shell — a startup race that made the box appear only sometimes.
	const searchRow = el("div", {
		class: "sidebar-search-row",
		id: "sidebar-search-row",
		hidden: !state.searchEnabled,
	});
	searchRow.append(
		el("input", {
			class: "sidebar-search",
			id: "sidebar-search",
			type: "search",
			placeholder: "Search chats by meaning…",
			"aria-label": "Search conversations by meaning",
			autocomplete: "off",
			on: {
				input: (e: Event) => {
					const q = (e.target as HTMLInputElement).value;
					void onSidebarSearchInput(q);
				},
			},
		}),
		el(
			"button",
			{
				class: "search-info-btn",
				type: "button",
				title: "How does this search work?",
				"aria-label": "How does this search work?",
				onclick: toggleSearchHelp,
			},
			"ⓘ",
		),
	);
	sidebar.append(searchRow);

	// Session list area — split into two independently-scrolling panes
	// (Projects on top, Global/Other on the bottom) divided by a draggable
	// splitter. Populated by renderSidebarSessions(); search takes over the
	// bottom pane and hides the top via the .search-active class.
	const sessionsWrap = el("div", { class: "sidebar-sessions", id: "sidebar-sessions" });
	const projectsPane = el("div", {
		class: "sidebar-pane sidebar-projects-pane",
		id: "sidebar-projects-pane",
	});
	const splitter = el("div", {
		class: "sidebar-splitter",
		id: "sidebar-splitter",
		role: "separator",
		tabIndex: 0,
		"aria-label": "Resize project and conversation lists",
		"aria-orientation": "horizontal",
	});
	const sessionsPane = el("div", {
		class: "sidebar-pane sidebar-sessions-pane",
		id: "sidebar-sessions-pane",
	});
	sessionsPane.append(el("div", { class: "sidebar-empty" }, "Loading sessions…"));
	sessionsWrap.append(projectsPane, splitter, sessionsPane);
	sidebar.append(sessionsWrap);

	root.append(sidebar);
	// Wire the draggable splitter AFTER the sidebar is in the document so
	// getBoundingClientRect() returns real dimensions for the default split.
	// Idempotent across renderShell rebuilds (per-drag listeners are cleaned
	// up on mouseup, so nothing leaks).
	initSidebarSplitter();

	// ── Main column ────────────────────────────────────────────────
	const main = el("main", { class: "main" });
	root.append(main);

	// Header — left hamburger, title, model picker in the middle
	// (like "GLM-4.7 ▾"), and a single wrench "Settings" affordance on
	// the right. The full picker pills (voice/speed/tts) are moved into
	// the overflow menu on every screen size to keep the bar clean.
	const header = el("div", { class: "header" });
	header.append(
		el(
			"button",
			{
				class: "icon-btn",
				id: "menu-toggle",
				type: "button",
				title: "Open sidebar",
				"aria-label": "Open sidebar",
				"aria-controls": "sidebar",
				"aria-expanded": "true",
				onclick: () => toggleSidebar(false),
			},
			"☰",
		),
		el(
			"div",
			{ class: "header-brand" },
			// ACB logo (the still cube) on the left, then the chat
			// title. Only the welcome-screen logo animates.
			el("img", {
				class: "header-mark",
				src: "/acb-logo-static.svg",
				alt: "ACB",
				width: 24,
				height: 24,
				draggable: false,
			}),
			el("span", { class: "title", id: "title" }, state.title),
		),
		el("div", { class: "spacer" }),
		el(
			"button",
			{
				class: "picker-btn caps-badge",
				id: "caps-badge",
				type: "button",
				title: "Loaded tools, skills, extensions — click for details",
				"aria-label": "Show loaded capabilities",
				onclick: () => toggleCapabilitiesPopover(),
				style: "display:none",
			},
			"",
		),
		// Cycle Off → V → V+. Device-wide, like the Settings row it mirrors.
		// Starting a new chat lives in the drawer behind the ☰ button.
		el("button", {
			class: "header-voice",
			id: "header-voice",
			type: "button",
			"data-voice-mode": "off",
			title: "Voice mode off — click to cycle Off → V → V+",
			"aria-label": VOICE_MODE_DESCRIPTIONS.off,
			html: VOICE_MODE_OFF_ICON,
			onclick: () => shellHandlers?.toggleVoiceMode(),
		}),
		el(
			"button",
			{
				class: "picker-btn header-model",
				id: "model-picker",
				type: "button",
				title: "Model (/model)",
				"aria-label": "Choose chat model",
			},
			"…",
		),
		// Right-side single icon-button that opens the overflow menu
		// where every option lives. Wrench glyph signals "settings" and
		// replaces the old sparkle "API ↗" treatment.
		el(
			"button",
			{
				class: "header-overflow",
				id: "overflow-menu",
				type: "button",
				title: "Settings",
				"aria-label": "Open settings",
				onclick: () => shellHandlers?.openOverflowMenu(),
			},
			el("span", {
				html: `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94L14.7 6.3z"/></svg>`,
			}),
		),
	);
	main.append(header);

	// Messages area — scrollable wrapper containing welcome + messages
	const messagesWrap = el("div", { class: "messages-wrap" });

	// Welcome / empty state — ACB brand mark, question heading, and a
	// row of mode chips that act like quick-start buttons. The mark is
	// centered above the heading so the empty state reads as a brand
	// surface rather than a wall of text.
	const welcome = el("div", { class: "welcome", id: "welcome" });
	welcome.append(el("div", { class: "welcome-brand" }, "Agent Chat Box"));
	// ACB mark: the still cube, as in the header. Deliberately not animated:
	// the old animated cube burnt ~20% of a core for 11s on every load.
	welcome.append(
		el("img", {
			class: "welcome-mark",
			src: "/acb-logo-static.svg",
			alt: "agentchatbox",
			width: 72,
			height: 72,
			draggable: false,
		}),
	);
	welcome.append(el("h1", { class: "welcome-title" }, "What can I do for you?"));
	welcome.append(
		el("p", { class: "welcome-sub" }, "Ask anything — I'll think, use tools, and answer."),
	);
	const modes = el("div", { class: "welcome-modes" });
	renderWelcomeSuggestions(modes);
	welcome.append(modes);
	messagesWrap.append(welcome);

	// Messages list
	messagesWrap.append(el("div", { class: "messages", id: "messages" }));

	// Messages region wraps the scroll area + the floating nav buttons
	// (jump to previous user message, and jump to latest), so the group
	// anchors to the bottom-right of the messages viewport — independent
	// of how tall the composer / status bar happen to be. Clicking the
	// up button (or Alt+↑) walks up through the user's own messages one
	// at a time; the down button jumps straight to the bottom.
	const messagesRegion = el("section", {
		class: "messages-region",
		"aria-label": "Conversation transcript",
	});
	messagesRegion.append(createChatFindBar());
	messagesRegion.append(messagesWrap);
	const jumpFabs = el("div", { class: "jump-fabs" });
	jumpFabs.append(makeJumpPrevUserFab());
	jumpFabs.append(makeJumpToBottomFab());
	messagesRegion.append(jumpFabs);
	main.append(messagesRegion);

	// A manual scroll (wheel / drag / touch) means the user repositioned
	// themselves, so the next jump should restart from the new spot.
	// Programmatic scrolls from scrollRowToTop set a guard to skip this.
	// The jump-to-bottom button tracks every scroll (programmatic or
	// not) so it appears once the view leaves the bottom and hides again
	// once it returns.
	messagesWrap.addEventListener("scroll", () => {
		if (!programmaticScroll) resetJumpNav();
		updateJumpToBottomFabState();
	});
	// Delegated clicks inside the transcript: 1-click code block copy and
	// click-to-zoom lightbox on rendered images.
	messagesWrap.addEventListener("click", (e) => {
		const target = e.target as HTMLElement | null;
		if (!target) return;
		const copyBtn = target.closest<HTMLButtonElement>(".code-copy-btn");
		if (copyBtn) {
			const block = copyBtn.closest(".code-block");
			const text =
				block?.querySelector("pre code")?.textContent ?? block?.querySelector("pre")?.textContent;
			if (text == null || !services.copyText) return;
			void services.copyText(text).then((ok) => {
				if (!ok) {
					showToast("Clipboard access denied.", "error");
					return;
				}
				copyBtn.classList.add("is-copied");
				const label = copyBtn.querySelector<HTMLElement>(".code-copy-label");
				if (label) label.textContent = "Copied";
				setTimeout(() => {
					copyBtn.classList.remove("is-copied");
					if (label) label.textContent = "Copy";
				}, 1800);
			});
			return;
		}
		const img = target.closest<HTMLImageElement>(".markdown img");
		if (img && !img.closest("a[href]")) {
			openImageLightbox(img);
		}
	});

	// Composer — pill with attach, slash command + voice buttons on the left,
	// textarea in the middle, and send/stop button on the right.
	const composerWrap = el("div", { class: "composer-wrap" });
	const notices = el("div", {
		class: "composer-notices",
		id: "composer-notices",
		"aria-label": "Warnings and errors",
		hidden: true,
	});
	composerWrap.append(notices);
	mountNotices(notices);
	composerWrap.append(createWorkerStatusBar(), createChoiceCard());
	// A textarea cannot paint an inline image. Keep each attached image as a
	// removable thumbnail just above the composer; its transport reference is
	// kept out of the visible draft.
	composerWrap.append(el("div", { class: "attachment-previews", id: "attachment-previews" }));
	composerWrap.append(createVoiceBar());
	const plusMenu = el(
		"div",
		{
			class: "plus-menu",
			id: "plus-menu",
			role: "menu",
			"aria-label": "Add to chat",
			hidden: true,
		},
		el(
			"button",
			{
				class: "plus-menu-item",
				id: "plus-menu-attach",
				type: "button",
				role: "menuitem",
				onclick: () => {
					closePlusMenu();
					$<HTMLInputElement>("#file-input").click();
				},
			},
			iconEl(PAPERCLIP_ICON),
			el("span", { class: "plus-menu-label" }, "Attach file"),
		),
		el(
			"button",
			{
				class: "plus-menu-item",
				id: "plus-menu-photo",
				type: "button",
				role: "menuitem",
				onclick: () => {
					closePlusMenu();
					$<HTMLInputElement>("#photo-input").click();
				},
			},
			iconEl(CAMERA_ICON),
			el("span", { class: "plus-menu-label" }, "Take photo"),
		),
		el(
			"button",
			{
				class: "plus-menu-item",
				id: "plus-menu-video",
				type: "button",
				role: "menuitem",
				onclick: () => {
					closePlusMenu();
					$<HTMLInputElement>("#video-input").click();
				},
			},
			iconEl(VIDEO_RECORD_ICON),
			el("span", { class: "plus-menu-label" }, "Record video"),
		),
		el(
			"button",
			{
				class: "plus-menu-item",
				id: "plus-menu-relay",
				type: "button",
				role: "menuitem",
				title: "Relay (/relay · Shift-click for new Relay chat)",
				"aria-label": "Open Relay",
				"aria-controls": "relay-voice-panel",
				"aria-expanded": String(document.body.classList.contains("relay-voice-expanded")),
				onclick: (e: MouseEvent) => {
					closePlusMenu();
					shellHandlers?.handleSlash(e.shiftKey ? "relay new" : "relay");
				},
			},
			iconEl(RELAY_ICON),
			el("span", { class: "plus-menu-label" }, "Relay"),
			el("span", { class: "plus-menu-live-dot", "aria-hidden": "true" }),
		),
		el(
			"button",
			{
				class: "plus-menu-item",
				id: "plus-menu-live",
				type: "button",
				role: "menuitem",
				onclick: () => {
					closePlusMenu();
					shellHandlers?.openOmniLive?.();
				},
			},
			iconEl(LIVE_CAMERA_ICON),
			el("span", { class: "plus-menu-label" }, "Live camera"),
		),
		el(
			"button",
			{
				class: "plus-menu-item",
				id: "plus-menu-omni",
				type: "button",
				role: "menuitem",
				onclick: () => {
					closePlusMenu();
					shellHandlers?.openOmniAssistant?.();
				},
			},
			iconEl(MIC_ICON),
			el("span", { class: "plus-menu-label" }, "Omni Assistant"),
		),
	);
	const attachBtn = el(
		"button",
		{
			class: "icon-btn",
			id: "attach-btn",
			type: "button",
			title: "Add file, photo, video, Relay, Live camera or Omni Assistant",
			"aria-label": "More options",
			"aria-haspopup": "menu",
			"aria-controls": "plus-menu",
			"aria-expanded": "false",
		},
		"+",
	);
	const plusWrap = el("div", { class: "composer-plus-wrap" }, attachBtn, plusMenu);
	const onPlusOutsidePointer = (event: PointerEvent) => {
		if (!plusWrap.contains(event.target as Node)) closeMenu();
	};
	const onPlusKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			closeMenu();
			attachBtn.focus();
		}
	};
	const closeMenu = () => {
		if (plusMenu.hidden) return;
		plusMenu.hidden = true;
		attachBtn.setAttribute("aria-expanded", "false");
		document.removeEventListener("pointerdown", onPlusOutsidePointer, true);
		document.removeEventListener("keydown", onPlusKeyDown, true);
	};
	const openMenu = () => {
		if (!plusMenu.hidden || attachBtn.disabled) return;
		plusMenu.hidden = false;
		attachBtn.setAttribute("aria-expanded", "true");
		document.addEventListener("pointerdown", onPlusOutsidePointer, true);
		document.addEventListener("keydown", onPlusKeyDown, true);
	};
	attachBtn.onclick = () => {
		if (plusMenu.hidden) openMenu();
		else closeMenu();
	};
	closePlusMenuImpl = closeMenu;

	const composer = el("div", { class: "composer", id: "composer" });
	composer.append(
		plusWrap,
		el("button", {
			class: "icon-btn",
			id: "voice-btn",
			type: "button",
			title: "Voice note (transcribes locally on server)",
			"aria-label": "Record a voice note",
			onclick: () => {
				void shellHandlers?.handleVoiceRecord();
			},
			html: MIC_ICON,
		}),
		el("button", {
			class: "icon-btn",
			id: "voice-cancel-btn",
			type: "button",
			title: "Cancel recording (discard audio)",
			"aria-label": "Cancel recording",
			hidden: true,
			onclick: () => shellHandlers?.cancelVoiceRecord(),
			html: CANCEL_ICON,
		}),
		el(
			"button",
			{
				class: "voice-autostop-btn",
				id: "voice-autostop-btn",
				type: "button",
				title: "Auto-stop after 4s pause (click for manual stop with 60s pause limit)",
				"aria-label": "Auto-stop after 4s pause (click for manual stop with 60s pause limit)",
				"aria-pressed": "false",
				hidden: true,
				onclick: () => shellHandlers?.toggleVoiceAutoStop(),
			},
			"Auto 4s",
		),
		el("textarea", {
			id: "input",
			class: "input",
			rows: 1,
			placeholder: isCompactOrTouchViewport()
				? "Send a message"
				: `Send a message  ·  ${
						navigator.platform.includes("Mac") ? "⌘+Enter" : "Ctrl+Enter"
					} to send`,
			"aria-label": "Message",
			autocomplete: "off",
			autocapitalize: "sentences",
			spellcheck: true,
			"aria-autocomplete": "list",
			"aria-expanded": "false",
		}),
		el(
			"div",
			{ class: "composer-right" },
			el("button", {
				class: "composer-expand-btn",
				id: "composer-expand-btn",
				type: "button",
				title: "Expand message box",
				"aria-label": "Expand message box",
				"aria-expanded": "false",
				hidden: true,
				html: EXPAND_ICON,
				onclick: () => {
					const expanded = !composer.classList.contains("is-expanded");
					setComposerExpanded(expanded);
					autoSize();
					$<HTMLTextAreaElement>("#input").focus({ preventScroll: true });
				},
			}),
			el(
				"div",
				{ class: "composer-actions" },
				el("button", {
					class: "send-btn",
					id: "send-btn",
					type: "button",
					title: "Send",
					"aria-label": "Send message",
					html: SEND_ICON,
					onclick: () => shellHandlers?.handleSend(),
				}),
				el("button", {
					class: "stop-btn",
					id: "stop-btn",
					type: "button",
					title: "Stop the current run",
					"aria-label": "Stop the current run",
					html: COMPOSER_STOP_ICON,
					hidden: true,
					onclick: () => shellHandlers?.abort(),
				}),
			),
		),
	);
	composerWrap.append(composer);
	main.append(composerWrap);
	const photoInput = el("input", {
		type: "file",
		id: "photo-input",
		accept: "image/*",
		hidden: true,
	});
	photoInput.setAttribute("capture", "environment");
	const videoInput = el("input", {
		type: "file",
		id: "video-input",
		accept: "video/*",
		hidden: true,
	});
	videoInput.setAttribute("capture", "environment");
	main.append(
		el("input", {
			type: "file",
			id: "file-input",
			hidden: true,
			multiple: true,
		}),
		photoInput,
		videoInput,
	);

	// Activity reuses the existing bar's second line, never a separate block.
	// Separate entries keep info and voice-preparation lifecycles independent.
	const activity = el("div", {
		class: "status-activity",
		id: "status-activity",
		hidden: true,
		role: "status",
		"aria-live": "polite",
	});
	for (const id of ["status-voice-detail", "status-notice"]) {
		activity.append(
			el("button", {
				class: "status-activity-entry",
				id,
				type: "button",
				hidden: true,
				"aria-haspopup": "dialog",
				onclick: (e: MouseEvent) => showStatusDetail((e.currentTarget as HTMLElement).title),
			}),
		);
	}
	const statusBar = el("div", { class: "status-bar", id: "status-bar" });
	const summary = el("span", { class: "status-summary" });
	summary.append(
		el("span", { class: "status-slot status-core", id: "status-core" }, "connecting…"),
		el("span", { class: "status-slot status-dynamic", id: "status-dynamic" }),
	);
	statusBar.append(summary, el("span", { class: "status-voice", id: "status-voice" }), activity);
	// Delegated click handler for interactive chips and voice controls injected
	// into the status bar as innerHTML.
	statusBar.addEventListener("click", (e) => {
		const target = e.target as HTMLElement;
		if (target.closest("[data-stop-voice]")) {
			shellHandlers?.stopAllVoice();
		} else if (target.closest("[data-voice-pause]")) {
			shellHandlers?.pauseVoice();
		} else if (target.closest("[data-voice-resume]")) {
			shellHandlers?.resumeVoice();
		} else if (target.closest("[data-status-model]")) {
			if (shellHandlers?.openPinnedModelPicker) shellHandlers.openPinnedModelPicker();
			else shellHandlers?.openModelPicker();
		} else if (target.closest("[data-status-think]")) {
			shellHandlers?.openThinkPicker();
		} else if (target.closest("[data-status-compact]")) {
			if (shellHandlers?.openCompactDialog) shellHandlers.openCompactDialog();
			else shellHandlers?.handleSlash("compact");
		}
	});
	main.append(statusBar);

	// File and camera-capture input handlers
	for (const id of ["#file-input", "#photo-input", "#video-input"]) {
		$(id).addEventListener("change", (e) => {
			void shellHandlers?.handleFileAttach(e);
		});
	}

	// Input handlers
	const input = $<HTMLTextAreaElement>("#input");
	input.addEventListener("keydown", (e) => {
		if (shellHandlers?.handleSlashMenuKeydown(e)) return;
		if (e.key === "Enter" && !e.isComposing) {
			if (e.ctrlKey || e.metaKey) {
				e.preventDefault();
				shellHandlers?.handleSend();
				return;
			}
			if (!e.shiftKey && !e.altKey && effectiveEnterToSend()) {
				e.preventDefault();
				shellHandlers?.handleSend();
				return;
			}
		} else if (
			e.key === "ArrowUp" &&
			!e.altKey &&
			(input.value === "" || input.selectionStart === 0)
		) {
			e.preventDefault();
			shellHandlers?.historyBack();
		} else if (
			e.key === "ArrowDown" &&
			!e.altKey &&
			state.historyIdx !== null &&
			!input.value.slice(input.selectionEnd).includes("\n")
		) {
			// Only while recalling history, and only from the last line, so the
			// caret can still move down through a multi-line draft.
			e.preventDefault();
			shellHandlers?.historyForward();
		}
	});
	input.addEventListener("input", () => {
		autoSize();
		syncInputWritingAttrs(input);
		shellHandlers?.persistDraft(input.value);
		shellHandlers?.showSlashMenu();
	});
	// Paste files (e.g. screenshots copied to clipboard) routes through the
	// same attach pipeline as the file picker; file drops are handled window-wide.
	input.addEventListener("paste", (e) => {
		void shellHandlers?.handlePaste(e);
	});
	$("#model-picker").addEventListener("click", () => shellHandlers?.openModelPicker());

	// Desktop: sidebar open by default. Mobile: collapsed.
	if (window.innerWidth <= 720) toggleSidebar(true);
	installSidebarSwipe(toggleSidebar);
	if (typeof window.matchMedia === "function" && !viewportHintListenerWired) {
		viewportHintListenerWired = true;
		window.matchMedia("(max-width: 720px)").addEventListener?.("change", (event) => {
			syncComposerSendHints();
			if (event.matches) toggleSidebar(true);
		});
	}

	renderHistory();
	restoreAttachmentPreviews();
	refreshStatus();
	// The header pill is built "off"; repaint it (and the mic) from state, since
	// a rebuild after the session's prefs were applied would otherwise lose it.
	syncDisplayPreferences();
	syncInputWritingAttrs(input);
}

// ---------------------------------------------------------------------------
// Sidebar helpers
// ---------------------------------------------------------------------------

/**
 * Welcome-screen mode chips: quick-start commands shown on a fresh chat.
 * Labels and icons are browser presentation; command behavior is registered
 * by pi extensions (`acb-workflows` and `plan-usage`).
 * Icons are inline SVGs so they stay crisp.
 */
const WELCOME_SUGGESTIONS: {
	title: string;
	sub: string;
	command: string;
	icon: string;
}[] = [
	{
		title: "Where am I working?",
		sub: "Machine, working directory and repository",
		command: "where",
		icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s7-6.6 7-11.5a7 7 0 10-14 0C5 15.4 12 22 12 22z"/><circle cx="12" cy="10.5" r="2.5"/></svg>`,
	},
	{
		title: "What are my abilities?",
		sub: "Tools, skills and models in this session",
		command: "abilities",
		icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z"/></svg>`,
	},
	{
		title: "Tell me about my infrastructure",
		sub: "Servers, hosted apps, backups and operational docs",
		command: "infra",
		icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>`,
	},
	{
		title: "Check plan usage",
		sub: "Remaining allowances and balances across providers",
		command: "usage-all",
		icon: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/></svg>`,
	},
];

function renderWelcomeSuggestions(modes: HTMLElement): void {
	const available = new Set(
		(state.capabilities ?? [])
			.filter((command) => command.source === "extension")
			.map((command) => command.name.toLowerCase()),
	);
	modes.replaceChildren();
	for (const suggestion of WELCOME_SUGGESTIONS) {
		const enabled = available.has(suggestion.command);
		const button = el(
			"button",
			{
				class: "welcome-mode",
				type: "button",
				title: enabled ? suggestion.sub : `${suggestion.sub} (loading…)`,
				disabled: !enabled,
				"aria-label": suggestion.sub,
			},
			el("span", { class: "welcome-mode-icon", html: suggestion.icon }),
			el("span", { class: "welcome-mode-label" }, suggestion.title),
		);
		button.onclick = () => {
			if (services.sendSlashCommand?.(`/${suggestion.command}`)) {
				button.disabled = true;
			}
		};
		modes.append(button);
	}
}

/** Repaint command-backed welcome shortcuts after pi reports capabilities. */
export function refreshWelcomeSuggestions(): void {
	const modes = document.querySelector<HTMLElement>(".welcome-modes");
	if (modes) renderWelcomeSuggestions(modes);
}

/**
 * Toggle the sidebar open/closed. On mobile, a dim overlay is shown when
 * the sidebar is open so taps outside dismiss it.
 */
export function toggleSidebar(collapse?: boolean): void {
	const sidebar = document.getElementById("sidebar");
	if (!sidebar) return;
	const nextCollapsed = collapse ?? !sidebar.classList.contains("collapsed");
	sidebar.classList.toggle("collapsed", nextCollapsed);
	sidebar.setAttribute("aria-hidden", String(nextCollapsed));
	const menuToggle = document.getElementById("menu-toggle");
	menuToggle?.setAttribute("aria-expanded", String(!nextCollapsed));

	// Mobile: manage the dim overlay
	let dim = document.querySelector<HTMLElement>(".sidebar-dim");
	if (!nextCollapsed) {
		if (!dim) {
			dim = el("div", {
				class: "sidebar-dim",
				role: "button",
				tabIndex: 0,
				"aria-label": "Close sidebar",
			});
			dim.addEventListener("click", () => toggleSidebar(true));
			dim.addEventListener("keydown", (event: KeyboardEvent) => {
				if (event.key === "Enter" || event.key === " ") toggleSidebar(true);
			});
			document.body.append(dim);
		}
	} else {
		dim?.remove();
	}
}

/** Apply the asynchronous /api/health search capability to the live shell. */
export function refreshSidebarSearchVisibility(): void {
	const row = document.getElementById("sidebar-search-row");
	if (row) row.hidden = !state.searchEnabled;
}

/**
 * Pop up a short explanation of how semantic search works. Dismissable by
 * clicking outside or the ✕ — same overlay pattern as the capabilities
 * popover.
 */
function toggleSearchHelp(): void {
	const existing = document.getElementById("search-help");
	if (existing) {
		existing.remove();
		return;
	}
	const overlay = el("div", { class: "modal-overlay", id: "search-help" });
	const box = el("div", { class: "caps-popover-box search-help-box" });
	box.append(el("h3", { text: "Search chats by meaning" }));
	box.append(
		el(
			"p",
			{ class: "muted" },
			"This searches your past conversations by what they mean, not by exact words. Describe what you remember in your own words — even if no words overlap, it finds the match.",
		),
	);
	box.append(
		el(
			"p",
			{ class: "muted" },
			"For example: \u201cI moved MavalETH from server 3 to server 2\u201d finds a chat that actually said \u201crelocate the service from srv-03 to srv-02.\u201d",
		),
	);
	box.append(
		el(
			"p",
			{ class: "muted" },
			"How: every message is turned into a number-fingerprint that captures its meaning (using a small local model, no API key). Your query gets the same treatment, and the system matches by similarity. Results show the message that matched as a snippet.",
		),
	);
	mountModal(overlay, box, { label: "Search chats by meaning" });
}

/**
 * Debounced handler for the sidebar search box. A non-empty query swaps the
 * sessions list for ranked semantic results; an empty query restores the
 * normal date-grouped list by re-rendering whatever the last sessions list
 * was (cached in `lastSessions`).
 */
let searchDebounce: ReturnType<typeof setTimeout> | null = null;
let searchGeneration = 0;
let lastSessions: SessionSummary[] = [];

/**
 * Elapsed clock for the in-flight search. Exactly one search owns the pane at
 * a time (the previous one is cancelled by the generation counter), so a
 * single module-level ticker is enough — it is stopped whenever a newer search
 * takes over, when a response lands, and when the box is cleared.
 */
let searchTicker: ReturnType<typeof setInterval> | null = null;
let searchStartedAt = 0;

function stopSearchTicker(): void {
	if (searchTicker) clearInterval(searchTicker);
	searchTicker = null;
}

/**
 * Fill the sidebar pane with the "searching" placeholder while a semantic
 * search is in flight.
 *
 * A plain "Searching…" line reads as a stall: the very first query loads the
 * local MiniLM model (several seconds) before anything can be ranked, and a
 * first-run index sweep can hold the pane for much longer. Movement is what
 * separates "working" from "stuck", so this shows a spinner, a sweeping
 * progress bar and skeleton result cards, states a live elapsed count, and
 * swaps in a longer explanation once the wait outlives a glance. The clock is
 * the load-bearing part: it keeps counting under prefers-reduced-motion, where
 * the animations are disabled.
 */
function renderSearchingState(container: HTMLElement): void {
	stopSearchTicker();
	searchStartedAt = Date.now();

	const label = el("span", { class: "search-progress-label" }, "Searching your chats…");
	const clock = el("span", { class: "search-progress-clock", "aria-hidden": "true" });
	// Revealed only once the wait outlives a glance. Kept separate from the
	// status line so nothing reflows above it while the clock is running.
	const hint = el(
		"div",
		{ class: "search-progress-hint", hidden: true },
		"Still working — the first search loads the local model, later ones are instant.",
	);
	const skeleton = el("div", { class: "search-skeleton", "aria-hidden": "true" });
	for (let i = 0; i < 3; i++) {
		skeleton.append(
			el(
				"div",
				{ class: "search-skeleton-card" },
				el("span", { class: "search-skeleton-line is-title" }),
				el("span", { class: "search-skeleton-line" }),
				el("span", { class: "search-skeleton-line is-short" }),
			),
		);
	}

	const box = el(
		"div",
		{ class: "sidebar-empty search-progress", role: "status", "aria-live": "polite" },
		el(
			"div",
			{ class: "search-progress-head" },
			el("span", { class: "search-spinner", "aria-hidden": "true" }),
			label,
			clock,
		),
		el("div", { class: "search-progress-bar", "aria-hidden": "true" }, el("span")),
		hint,
		skeleton,
	);
	clearSidebarPane(container);
	container.append(box);

	const tick = () => {
		const seconds = Math.round((Date.now() - searchStartedAt) / 1000);
		clock.textContent = seconds >= 1 ? `${seconds}s` : "";
		// Only a first-run wait reaches this far; say why so it reads as expected work.
		if (seconds >= 3) hint.hidden = false;
	};
	tick();
	searchTicker = setInterval(tick, 500);
}

/**
 * Status rows above the search results while the background index sweep is
 * still running (and/or when part of the index could not be built). The
 * spinner carries the motion between the 1.5s poll redraws, and the sweep's
 * own counters turn a long first-run wait into visible progress.
 */
function searchIndexNotice(data: {
	indexing?: boolean;
	error?: string | null;
	progress?: { done: number; total: number } | null;
}): HTMLElement {
	const stack = el("div", { class: "search-status-stack", role: "status", "aria-live": "polite" });
	if (data.indexing) {
		const progress = data.progress;
		stack.append(
			el(
				"div",
				{ class: "sidebar-empty search-index-note" },
				el("span", { class: "search-spinner", "aria-hidden": "true" }),
				el(
					"span",
					{},
					progress
						? `Indexing ${progress.done} of ${progress.total} conversations…`
						: "Updating search index — results may be incomplete…",
				),
			),
		);
	}
	// A failed index is reported alongside (not instead of) a running sweep, so
	// the user still sees which conversations are missing from the results.
	if (data.error) {
		stack.append(
			el("div", { class: "sidebar-empty search-index-note is-error" }, `⚠ ${data.error}`),
		);
	}
	return stack;
}

function onSidebarSearchInput(q: string, refresh = true): void {
	const generation = ++searchGeneration;
	const trimmed = q.trim();
	if (trimmed) state.searchActive = true;
	if (searchDebounce) clearTimeout(searchDebounce);
	searchDebounce = setTimeout(async () => {
		if (!trimmed) {
			state.searchActive = false;
			stopSearchTicker();
			setSidebarSearchMode(false);
			renderSidebarSessions(lastSessions);
			return;
		}
		// Search owns the bottom pane; the top (Projects) pane + splitter
		// are hidden via the .search-active class so results get full height.
		setSidebarSearchMode(true);
		const container = document.getElementById("sidebar-sessions-pane");
		// A refresh=true pass is the one the user is waiting on. The 1.5s index
		// re-polls (refresh=false) render straight into the results instead.
		if (container && refresh) renderSearchingState(container);
		try {
			const data = await searchSessions(trimmed, 10, refresh);
			// Generation check first: a newer keystroke now owns the pane *and* its
			// ticker, so this response must leave both alone.
			if (generation !== searchGeneration) return;
			stopSearchTicker();
			if (!container?.isConnected) return;
			renderSidebarSearchResults(data.results);
			if (data.indexing || data.error) container.prepend(searchIndexNotice(data));
			if (data.indexing) searchDebounce = setTimeout(() => onSidebarSearchInput(q, false), 1500);
		} catch {
			if (generation !== searchGeneration) return;
			stopSearchTicker();
			if (container) {
				clearSidebarPane(container);
				container.append(el("div", { class: "sidebar-empty" }, "Search failed."));
			}
		}
	}, 250);
}

/** Toggle the sidebar's search layout: when active, the Projects pane and
 *  splitter are hidden (via CSS) so the sessions pane fills the area with
 *  ranked search results. Pure visual flag; does not touch state. */
function setSidebarSearchMode(active: boolean): void {
	const wrap = document.getElementById("sidebar-sessions");
	if (wrap) wrap.classList.toggle("search-active", active);
}

/** Render semantic-search hits as flat result cards (no date grouping). */
function renderSidebarSearchResults(hits: SessionSearchHit[]): void {
	const container = document.getElementById("sidebar-sessions-pane");
	if (!container) return;
	clearSidebarPane(container);
	if (hits.length === 0) {
		container.append(el("div", { class: "sidebar-empty" }, "No matches by meaning."));
		return;
	}
	for (const h of hits) {
		// Same <a href> trick as the regular sidebar rows: middle-click
		// opens the matched session in a new tab, left-click resumes
		// in-app. See renderSessionItem for the rationale.
		const item = el("a", {
			class: "session-item search-hit",
			href: sessionPath(h.sessionId),
			rel: "noopener",
		});
		if (h.sessionId === state.sessionId) item.classList.add("active");
		item.append(el("div", { class: "session-item-title" }, h.title || "Untitled"));
		item.append(el("div", { class: "search-snippet" }, h.snippet));
		const session = lastSessions.find((s) => s.id === h.sessionId);
		if (session?.delegation) {
			const parent = lastSessions.find((s) => s.id === session.delegation?.parentSessionId);
			item.append(
				el("div", {
					class: "session-item-meta",
					text: `${parent ? `↳ ${parent.title} · ` : ""}${session.cwd}`,
					title: `Working folder: ${session.cwd}`,
				}),
			);
		}
		const timeStr = formatRelativeTime(h.modifiedAt);
		item.append(el("div", { class: "session-item-meta" }, `${h.messageCount} msgs · ${timeStr}`));
		item.addEventListener("click", (e) => {
			if (e.button !== 0) return;
			if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
			e.preventDefault();
			shellHandlers?.handleSlash(`resume ${h.sessionId}`);
			toggleSidebar(true);
		});
		container.append(item);
	}
}

function clearSidebarPane(pane: HTMLElement): void {
	for (const list of pane.querySelectorAll<WindowedSessionList>(".windowed-session-list")) {
		list.dispose?.();
	}
	pane.replaceChildren();
}

/**
 * Render the list of sessions into the sidebar, grouped by project folder.
 * Called by main.ts when the server delivers the session list. Each project
 * is a collapsible folder (state in localStorage); sessions inside are sorted
 * newest-first, with pinned sessions floating to the top of their folder.
 * Delegated workers stay under their parent regardless of their actual cwd.
 * Orphaned sessions (a deleted project's leftovers) land in a trailing
 * "Other" bucket. When the search box is active this is a no-op.
 */
export function renderSidebarSessions(sessions: SessionSummary[]): void {
	const wrap = document.getElementById("sidebar-sessions");
	if (!wrap) return;
	// Cache the full list so the search box can restore it when cleared.
	lastSessions = sessions;
	refreshWorkerStatusBar();
	// If the user is mid-search, don't clobber the search results.
	if (state.searchActive) return;
	// Don't tear down the DOM under an active pointer drag; flush on release.
	if (projectDragActive) {
		pendingSidebarRerender = true;
		return;
	}

	const projectsPane = document.getElementById("sidebar-projects-pane");
	const sessionsPane = document.getElementById("sidebar-sessions-pane");
	if (!projectsPane || !sessionsPane) return;
	// Rebuilding the folder headers is cheap, but don't make a sidebar refresh
	// throw away the user's scroll position. The windowed lists below restore
	// their visible rows against these offsets on the next microtask.
	const projectsScrollTop = projectsPane.scrollTop;
	const sessionsScrollTop = sessionsPane.scrollTop;
	// Each windowed list listens for scroll on its pane; unbind them before
	// the rebuild discards the lists, or every refresh would leak a listener.
	clearSidebarPane(projectsPane);
	clearSidebarPane(sessionsPane);

	// Build ancestry before project buckets: visual nesting must not change cwd.
	const { roots, parents } = buildSessionTree(sessions);
	const projects = [...state.projects];
	const buckets = new Map<string, SessionNode[]>();
	for (const project of projects) buckets.set(project.id, []);
	buckets.set("other", []);
	const bucketFor = (node: SessionNode) => {
		const pid = node.session.projectId ?? "global";
		return buckets.has(pid) ? pid : "other";
	};
	for (const node of roots) buckets.get(bucketFor(node))!.push(node);
	if (!state.sessionId) sidebarRevealedPath = null;
	if (state.sessionId) {
		const path = [state.sessionId];
		while (parents.has(path.at(-1)!)) path.push(parents.get(path.at(-1)!)!);
		const root = roots.find((node) => node.session.id === path.at(-1));
		const revealPath = path.join("/");
		if (root && sidebarRevealedPath !== revealPath) {
			sidebarRevealedPath = revealPath;
			sidebarPendingReveal = state.sessionId;
			const collapsedWorkers = readCollapseState(WORKER_COLLAPSE_KEY);
			for (const id of path.slice(1)) collapsedWorkers.delete(id);
			writeCollapseState(collapsedWorkers, WORKER_COLLAPSE_KEY);
			const pid = bucketFor(root);
			const collapsedProjects = readCollapseState();
			collapsedProjects.delete(pid);
			if (pid !== "global" && pid !== "other") collapsedProjects.delete(PROJECTS_CONTAINER_ID);
			writeCollapseState(collapsedProjects);
			const dateGroup = sessionDateGroup(root.modifiedAt, Date.now(), !!root.session.pinned);
			const collapsedGroups = readCollapseState(DATE_GROUP_COLLAPSE_KEY);
			collapsedGroups.delete(dateGroupCollapseId(pid, dateGroup.key));
			writeCollapseState(collapsedGroups, DATE_GROUP_COLLAPSE_KEY);
			sidebarPages.set(pid, Math.floor(buckets.get(pid)!.indexOf(root) / SIDEBAR_PAGE_SIZE));
		}
	}

	// (Global always renders below with its own empty-state hint, so no
	// separate whole-list empty state is needed.)

	// Global always exists. Split out the user-created projects (everything
	// non-global) so they can nest inside a top-level "Projects" container
	// in the TOP pane, with Global and Other rendered in the BOTTOM pane.
	const globalProject = projects.find((p) => p.id === "global");
	const userProjects = projects.filter((p) => p.id !== "global");

	// Keep the Projects heading visible even when there are no projects: its
	// compact + action is now the single discoverable way to create one. With
	// no project rows, the pane shrinks to the heading and drops the splitter.
	wrap.classList.toggle("no-projects", userProjects.length === 0);

	// 1) Top pane — top-level "Projects" container holding every user project.
	projectsPane.append(renderProjectsContainer(userProjects, buckets));

	// 2) Bottom pane — Global as its own top-level folder (the default
	//    home for new chats).
	if (globalProject) {
		const items = buckets.get("global") ?? [];
		sessionsPane.append(renderProjectFolder(globalProject, items));
	}

	// 3) Trailing "Other" bucket for orphaned sessions (deleted projects).
	const other = buckets.get("other") ?? [];
	if (other.length > 0) {
		sessionsPane.append(
			renderProjectFolder({ id: "other", name: "Other", icon: "", cwd: "" }, other),
		);
	}
	projectsPane.scrollTop = projectsScrollTop;
	sessionsPane.scrollTop = sessionsScrollTop;
	scheduleSidebarDayRefresh();
}

let lastSidebarDayKey: string | null = null;
let sidebarMidnightTimer: ReturnType<typeof setTimeout> | null = null;
let sidebarDayListenersBound = false;

function refreshSidebarIfDayChanged(): void {
	if (state.searchActive || lastSessions.length === 0) return;
	if (brisbaneDayKey(Date.now()) !== lastSidebarDayKey) {
		renderSidebarSessions(lastSessions);
	}
}

function scheduleSidebarDayRefresh(): void {
	const now = Date.now();
	lastSidebarDayKey = brisbaneDayKey(now);
	if (sidebarMidnightTimer) clearTimeout(sidebarMidnightTimer);
	sidebarMidnightTimer = setTimeout(() => {
		sidebarMidnightTimer = null;
		refreshSidebarIfDayChanged();
	}, msUntilNextBrisbaneMidnight(now));
	if (!sidebarDayListenersBound && typeof document !== "undefined") {
		sidebarDayListenersBound = true;
		document.addEventListener("visibilitychange", () => {
			if (document.visibilityState === "visible") refreshSidebarIfDayChanged();
		});
		window.addEventListener("focus", refreshSidebarIfDayChanged);
	}
}

/** localStorage-backed collapse state per project id. */
const PROJECT_COLLAPSE_KEY = "acb-project-collapse";
const WORKER_COLLAPSE_KEY = "acb-worker-collapse";
const DATE_GROUP_COLLAPSE_KEY = "acb-date-group-collapse";
const sidebarPages = new Map<string, number>();
let sidebarRevealedPath: string | null = null;
let sidebarPendingReveal: string | null = null;
function readCollapseState(key = PROJECT_COLLAPSE_KEY): Set<string> {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return new Set();
		const arr = JSON.parse(raw) as unknown;
		return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === "string")) : new Set();
	} catch {
		return new Set();
	}
}
function writeCollapseState(set: Set<string>, key = PROJECT_COLLAPSE_KEY): void {
	try {
		localStorage.setItem(key, JSON.stringify([...set]));
	} catch {
		/* ignore quota */
	}
}

/**
 * The top-level "Projects" container — a single expandable row at the top
 * of the sidebar that nests every user-created project (Global and Other
 * are siblings, NOT inside this container). Its own collapse state uses a
 * reserved id so it's independent of any individual project's collapse.
 */
const PROJECTS_CONTAINER_ID = "__projects__";
let projectsReorderMode = false;
let projectDragActive = false;
let pendingSidebarRerender = false;

type ProjectFocusTarget =
	| { projectId: string; role: "up" | "down" | "toggle" }
	| { role: "reorder-toggle" };

function restoreProjectFocus(target?: ProjectFocusTarget): void {
	if (!target) return;
	const pane = document.getElementById("sidebar-projects-pane");
	if (!pane) return;
	if (target.role === "reorder-toggle") {
		pane.querySelector<HTMLButtonElement>(".projects-reorder-action")?.focus();
		return;
	}
	const folder = Array.from(pane.querySelectorAll<HTMLElement>(".project-folder")).find(
		(node) => node.dataset.projectId === target.projectId,
	);
	if (!folder) return;
	if (target.role === "toggle") {
		folder.querySelector<HTMLButtonElement>(".project-folder-toggle")?.focus();
		return;
	}
	const primary = folder.querySelector<HTMLButtonElement>(
		target.role === "up" ? ".project-move-up" : ".project-move-down",
	);
	if (primary && !primary.disabled) {
		primary.focus();
		return;
	}
	const fallback = folder.querySelector<HTMLButtonElement>(
		target.role === "up" ? ".project-move-down" : ".project-move-up",
	);
	if (fallback && !fallback.disabled) fallback.focus();
}

function commitProjectOrder(nextUserIds: string[], focusTarget?: ProjectFocusTarget): void {
	const byId = new Map(state.projects.map((p) => [p.id, p]));
	const nextProjects: ProjectSummary[] = [];
	const globalProject = byId.get(GLOBAL_PROJECT_ID);
	if (globalProject) nextProjects.push(globalProject);
	const seen = new Set<string>([GLOBAL_PROJECT_ID]);
	for (const id of nextUserIds) {
		const project = byId.get(id);
		if (project && !seen.has(id)) {
			seen.add(id);
			nextProjects.push(project);
		}
	}
	for (const project of state.projects) {
		if (!seen.has(project.id)) {
			seen.add(project.id);
			nextProjects.push(project);
		}
	}
	state.projects = nextProjects;
	renderSidebarProjects(nextProjects);
	restoreProjectFocus(focusTarget);
	shellHandlers?.reorderProjects(nextProjects.map((p) => p.id));
}

function moveUserProject(projectId: string, delta: -1 | 1, role: "up" | "down" | "toggle"): void {
	const userIds = state.projects.filter((p) => p.id !== GLOBAL_PROJECT_ID).map((p) => p.id);
	const nextUserIds = moveProjectInOrder(userIds, projectId, delta);
	if (!nextUserIds) return;
	commitProjectOrder(nextUserIds, { projectId, role });
}

function renderProjectsContainer(
	userProjects: ProjectSummary[],
	buckets: Map<string, SessionNode[]>,
): HTMLElement {
	if (userProjects.length < 2) projectsReorderMode = false;
	const collapsed = !projectsReorderMode && readCollapseState().has(PROJECTS_CONTAINER_ID);
	const wrap = el("div", {
		class: `projects-container${collapsed ? " collapsed" : ""}${projectsReorderMode ? " reordering" : ""}`,
	});
	wrap.dataset.projectId = PROJECTS_CONTAINER_ID;

	const header = el("div", { class: "project-folder-header projects-container-header" });
	const chevron = el("span", {
		class: "project-chevron",
		text: collapsed ? "▸" : "▾",
		"aria-hidden": "true",
	});
	const icon = renderBrandFolderIcon();
	const name = el("span", { class: "project-name", text: "Projects" });
	const count = el("span", {
		class: "project-count",
		text: String(userProjects.length),
		"aria-label": `${userProjects.length} projects`,
	});
	const bodyId = "projects-container-body";
	const toggle = el("button", {
		class: "project-folder-toggle",
		type: "button",
		"aria-expanded": String(!collapsed),
		"aria-controls": bodyId,
	});
	toggle.append(chevron, icon, name, count);
	header.append(toggle);

	if (userProjects.length > 1) {
		const reorderBtn = el("button", {
			class: `project-action projects-reorder-action${projectsReorderMode ? " active" : ""}`,
			type: "button",
			title: projectsReorderMode ? "Done reordering projects" : "Reorder projects",
			"aria-label": projectsReorderMode ? "Done reordering projects" : "Reorder projects",
			"aria-pressed": String(projectsReorderMode),
			...(projectsReorderMode ? { text: "Done" } : { html: REORDER_ICON }),
		});
		reorderBtn.addEventListener("click", (event) => {
			event.stopPropagation();
			projectsReorderMode = !projectsReorderMode;
			if (projectsReorderMode) {
				const set = readCollapseState();
				if (set.delete(PROJECTS_CONTAINER_ID)) writeCollapseState(set);
			}
			renderSidebarSessions(lastSessions);
			restoreProjectFocus({ role: "reorder-toggle" });
		});
		header.append(reorderBtn);
	}

	if (!projectsReorderMode) {
		const addProject = el("button", {
			class: "project-action projects-add-action",
			type: "button",
			title: "Create a project",
			"aria-label": "Create a project",
			text: "+",
		});
		addProject.addEventListener("click", (event) => {
			event.stopPropagation();
			openProjectEditor();
		});
		header.append(addProject);
	}
	wrap.append(header);

	const body = el("div", { class: "projects-container-body", id: bodyId });
	userProjects.forEach((p, index) => {
		const items = buckets.get(p.id) ?? [];
		body.append(
			renderProjectFolder(p, items, {
				reordering: projectsReorderMode,
				reorderIndex: index,
				reorderTotal: userProjects.length,
			}),
		);
	});
	if (userProjects.length > 1) {
		installProjectDrag(body, {
			reordering: projectsReorderMode,
			onDragStateChange: (dragging, willReorder) => {
				projectDragActive = dragging;
				if (!dragging && pendingSidebarRerender) {
					pendingSidebarRerender = false;
					if (!willReorder) renderSidebarSessions(lastSessions);
				}
			},
			onReorder: (nextUserIds) => commitProjectOrder(nextUserIds),
		});
	}
	if (collapsed) body.style.display = "none";
	wrap.append(body);

	toggle.addEventListener("click", () => {
		if (projectsReorderMode) {
			projectsReorderMode = false;
			renderSidebarSessions(lastSessions);
			return;
		}
		const set = readCollapseState();
		if (set.has(PROJECTS_CONTAINER_ID)) set.delete(PROJECTS_CONTAINER_ID);
		else set.add(PROJECTS_CONTAINER_ID);
		writeCollapseState(set);
		const isCollapsed = set.has(PROJECTS_CONTAINER_ID);
		chevron.textContent = isCollapsed ? "▸" : "▾";
		body.style.display = isCollapsed ? "none" : "";
		wrap.classList.toggle("collapsed", isCollapsed);
		toggle.setAttribute("aria-expanded", String(!isCollapsed));
	});
	if (projectsReorderMode) {
		wrap.addEventListener("keydown", (event) => {
			if (event.key !== "Escape" || projectDragActive) return;
			event.preventDefault();
			event.stopPropagation();
			projectsReorderMode = false;
			renderSidebarSessions(lastSessions);
			restoreProjectFocus({ role: "reorder-toggle" });
		});
	}
	return wrap;
}

/**
 * Draggable splitter between the Projects (top) and Global/Other (bottom)
 * sidebar panes. The Projects pane height is persisted to localStorage so
 * the user's preferred split survives reloads. The document-level
 * mousemove/mouseup handlers are attached when a drag starts and removed
 * when it ends; the per-element handlers are rebound on every rebuild
 * because the splitter node is brand new each time.
 */
const SIDEBAR_SPLIT_KEY = "acb-sidebar-projects-pane-height";
const SIDEBAR_SPLIT_MIN = 60; // px — don't let either pane collapse to nothing

function initSidebarSplitter(): void {
	const splitter = document.getElementById("sidebar-splitter");
	const wrap = document.getElementById("sidebar-sessions");
	const projectsPane = document.getElementById("sidebar-projects-pane");
	if (!splitter || !wrap || !projectsPane) return;

	// Restore the persisted height (px). Falls back to ~38% of the wrap,
	// clamped, so first run looks reasonable rather than lopsided.
	let heightPx: number | null = null;
	try {
		const raw = localStorage.getItem(SIDEBAR_SPLIT_KEY);
		if (raw) {
			const px = Number.parseInt(raw, 10);
			if (Number.isFinite(px) && px > 0) heightPx = px;
		}
	} catch {
		/* ignore */
	}
	if (heightPx === null) {
		const wrapH = wrap.getBoundingClientRect().height;
		// If the sidebar isn't laid out yet (collapsed, display:none ancestor),
		// fall back to a fixed default rather than computing 0 * 0.38 = 0.
		heightPx = wrapH > 0 ? Math.round(wrapH * 0.38) : 220;
	}
	const resizeTo = (requested: number, persist = false) => {
		const wrapH = wrap.getBoundingClientRect().height;
		const max = Math.max(SIDEBAR_SPLIT_MIN, wrapH - SIDEBAR_SPLIT_MIN - splitter.offsetHeight);
		const next = Math.max(SIDEBAR_SPLIT_MIN, Math.min(max, requested));
		projectsPane.style.height = `${next}px`;
		splitter.setAttribute("aria-valuemin", String(SIDEBAR_SPLIT_MIN));
		splitter.setAttribute("aria-valuemax", String(Math.round(max)));
		splitter.setAttribute("aria-valuenow", String(Math.round(next)));
		if (persist) {
			try {
				localStorage.setItem(SIDEBAR_SPLIT_KEY, String(Math.round(next)));
			} catch {
				/* ignore quota */
			}
		}
	};
	resizeTo(heightPx);

	// Keyboard users can resize the two panes in useful 24px steps.
	splitter.addEventListener("keydown", (event) => {
		if (wrap.classList.contains("no-projects")) return;
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		const current = projectsPane.getBoundingClientRect().height;
		resizeTo(current + (event.key === "ArrowDown" ? 24 : -24), true);
	});

	// Per-instance mousedown: start a drag.
	splitter.addEventListener("mousedown", (e) => {
		if (wrap.classList.contains("no-projects")) return;
		e.preventDefault();
		const startY = e.clientY;
		const startHeight = projectsPane.getBoundingClientRect().height;
		document.body.classList.add("sidebar-resizing");
		splitter.classList.add("dragging");
		// Capture the latest dimensions on the fly so clamping tracks a
		// resized window even mid-drag.
		const applyMove = (clientY: number) => {
			const delta = clientY - startY;
			resizeTo(startHeight + delta);
		};
		const onMove = (ev: MouseEvent) => applyMove(ev.clientY);
		const onUp = () => {
			document.body.classList.remove("sidebar-resizing");
			splitter.classList.remove("dragging");
			document.removeEventListener("mousemove", onMove);
			document.removeEventListener("mouseup", onUp);
			const h = projectsPane.getBoundingClientRect().height;
			if (h > 0) resizeTo(h, true);
		};
		document.addEventListener("mousemove", onMove);
		document.addEventListener("mouseup", onUp);
	});

	// Double-click resets to the default 38% split and clears the saved pref.
	splitter.addEventListener("dblclick", () => {
		if (wrap.classList.contains("no-projects")) return;
		const wrapH = wrap.getBoundingClientRect().height;
		const def = wrapH > 0 ? Math.round(wrapH * 0.38) : 220;
		resizeTo(def);
		try {
			localStorage.removeItem(SIDEBAR_SPLIT_KEY);
		} catch {
			/* ignore */
		}
	});
}

/**
 * The sidebar can contain hundreds of sessions. Keep the scrollable area at
 * its full height, but only mount rows near the current viewport. Rows have a
 * fixed pitch because their title is deliberately single-line ellipsized;
 * that makes the window position deterministic without measuring hundreds of
 * nodes on every scroll.
 */
const SIDEBAR_SESSION_ROW_PITCH = 59;
const SIDEBAR_SESSION_ROW_HEIGHT = 57;
const SIDEBAR_GROUP_HEADER_HEIGHT = 30;
// Mobile rows put the title on its own line and keep the action buttons beside
// the metadata below it. Keep the original compact row pitch now that the
// controls use smaller, directly clickable targets.
const SIDEBAR_MOBILE_ROW_PITCH = 59;
const SIDEBAR_MOBILE_ROW_HEIGHT = 57;
const SIDEBAR_WINDOW_OVERSCAN = 6;
const SIDEBAR_PAGE_SIZE = 100;

type WindowedSessionList = HTMLDivElement & {
	refresh?: () => void;
	dispose?: () => void;
};

function findFirstVisibleEntry(entries: SidebarListEntry[], visibleTop: number): number {
	let lo = 0;
	let hi = entries.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (entries[mid].top + entries[mid].height <= visibleTop) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function findFirstEntryAfterBottom(entries: SidebarListEntry[], visibleBottom: number): number {
	let lo = 0;
	let hi = entries.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (entries[mid].top < visibleBottom) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function renderDateGroupHeader(
	entry: Extract<SidebarListEntry, { kind: "header" }>,
	onToggle: (groupKey: string) => void,
): HTMLElement {
	const btn = el("button", {
		class: `group-label group-toggle${entry.collapsed ? " collapsed" : ""}`,
		type: "button",
		"aria-expanded": String(!entry.collapsed),
		"aria-label": `${entry.collapsed ? "Expand" : "Collapse"} ${entry.label}`,
	});
	btn.dataset.groupKey = entry.key;
	btn.append(
		el("span", {
			class: "group-chevron",
			text: entry.collapsed ? "▸" : "▾",
			"aria-hidden": "true",
		}),
		el("span", { class: "group-label-text", text: entry.label }),
		el("span", {
			class: "group-count",
			text: String(entry.count),
			"aria-label": `${entry.count} conversations`,
		}),
	);
	btn.addEventListener("click", (e) => {
		e.stopPropagation();
		onToggle(entry.key);
	});
	return btn;
}

function renderWindowedSessionList(
	items: SessionTreeRow[],
	projectId: string,
	onToggleGroup: (groupKey: string) => void,
): WindowedSessionList {
	const compactLayout = window.matchMedia(
		"(hover: none), (pointer: coarse), (max-width: 720px)",
	).matches;
	const rowPitch = compactLayout ? SIDEBAR_MOBILE_ROW_PITCH : SIDEBAR_SESSION_ROW_PITCH;
	const rowHeight = compactLayout ? SIDEBAR_MOBILE_ROW_HEIGHT : SIDEBAR_SESSION_ROW_HEIGHT;
	const collapsedGroups = readCollapseState(DATE_GROUP_COLLAPSE_KEY);
	const { entries, totalHeight } = buildSidebarEntries(items, {
		headerHeight: SIDEBAR_GROUP_HEADER_HEIGHT,
		rowPitch,
		rowHeight,
		isGroupCollapsed: (key) => collapsedGroups.has(dateGroupCollapseId(projectId, key)),
	});
	const list = el("div", { class: "windowed-session-list" }) as WindowedSessionList;
	list.style.height = `${totalHeight}px`;
	let renderedStart = -1;
	let renderedEnd = -1;

	const refresh = () => {
		const pane = list.closest<HTMLElement>(".sidebar-pane");
		if (!pane) return;
		const paneRect = pane.getBoundingClientRect();
		const listRect = list.getBoundingClientRect();
		const listTop = pane.scrollTop + listRect.top - paneRect.top;
		const visibleTop = Math.max(0, pane.scrollTop - listTop);
		const visibleBottom = Math.min(totalHeight, pane.scrollTop + pane.clientHeight - listTop);
		const start = Math.max(0, findFirstVisibleEntry(entries, visibleTop) - SIDEBAR_WINDOW_OVERSCAN);
		const end = Math.min(
			entries.length,
			findFirstEntryAfterBottom(entries, visibleBottom) + SIDEBAR_WINDOW_OVERSCAN,
		);
		if (start === renderedStart && end === renderedEnd) return;
		renderedStart = start;
		renderedEnd = end;

		const fragment = document.createDocumentFragment();
		for (let i = start; i < end; i++) {
			const entry = entries[i];
			const node =
				entry.kind === "header"
					? renderDateGroupHeader(entry, onToggleGroup)
					: renderSessionItem(entry.row.node.session, entry.row);
			node.classList.add("windowed-session-item");
			node.style.top = `${entry.top}px`;
			node.style.height = `${entry.height}px`;
			fragment.append(node);
		}
		list.replaceChildren(fragment);
	};

	let boundPane: HTMLElement | null = null;
	list.refresh = refresh;
	list.dispose = () => {
		boundPane?.removeEventListener("scroll", refresh);
		boundPane = null;
	};
	queueMicrotask(() => {
		if (!list.isConnected) return;
		boundPane = list.closest<HTMLElement>(".sidebar-pane");
		boundPane?.addEventListener("scroll", refresh, { passive: true });
		const activeEntry = entries.find(
			(entry) => entry.kind === "session" && entry.row.node.session.id === sidebarPendingReveal,
		);
		if (boundPane && activeEntry) {
			const top =
				list.getBoundingClientRect().top - boundPane.getBoundingClientRect().top + activeEntry.top;
			if (top < 0 || top + rowPitch > boundPane.clientHeight) {
				boundPane.scrollTop += top - Math.max(0, (boundPane.clientHeight - rowPitch) / 2);
			}
			sidebarPendingReveal = null;
		}
		refresh();
	});
	return list;
}

/**
 * Render a collapsible project folder with sessions nested inside.
 * The folder header shows icon + name + count, a "+" to start a new chat
 * in this project, and (for non-Global) an edit affordance. Clicking the
 * header toggles collapse.
 */
function renderBrandFolderIcon(): HTMLElement {
	return el("span", {
		class: "project-icon project-icon-folder",
		"aria-hidden": "true",
		html: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none"><path d="M3 7a3 3 0 0 1 3-3h3l2 2h7a3 3 0 0 1 3 3v2H3z" fill="#234b8b"/><path d="M2.5 8.5h19v8A3.5 3.5 0 0 1 18 20H6a3.5 3.5 0 0 1-3.5-3.5z" fill="#27c4c8" stroke="#234b8b" stroke-width=".7"/></svg>`,
	});
}

interface ProjectReorderRenderOptions {
	reordering: boolean;
	reorderIndex: number;
	reorderTotal: number;
}

function renderProjectFolder(
	p: ProjectSummary,
	items: SessionNode[],
	reorderOpts?: ProjectReorderRenderOptions,
): HTMLElement {
	const collapsed = readCollapseState().has(p.id);
	const isOther = p.id === "other";
	const isGlobal = p.id === "global";
	const wrap = el("div", {
		class: `project-folder${collapsed && !reorderOpts?.reordering ? " collapsed" : ""}`,
	});
	wrap.dataset.projectId = p.id;

	const header = el("div", { class: "project-folder-header" });
	const icon = isOther
		? el("span", { class: "project-icon", html: PACKAGE_ICON, "aria-hidden": "true" })
		: p.icon === "📁" || p.icon === "📂" || !p.icon
			? renderBrandFolderIcon()
			: el("span", { class: "project-icon", text: p.icon, "aria-hidden": "true" });
	const name = el("span", { class: "project-name", text: p.name });
	const count = el("span", {
		class: "project-count",
		text: items.length > 0 ? String(items.length) : "",
		"aria-label": `${items.length} conversations`,
	});

	if (reorderOpts?.reordering) {
		const dragHandle = el("span", {
			class: "project-drag-handle",
			html: GRIP_ICON,
			title: `Drag to reorder ${p.name}`,
			"aria-hidden": "true",
		});
		const label = el("div", { class: "project-reorder-label" });
		label.append(icon, name, count);
		const actions = el("div", {
			class: "project-actions project-reorder-actions",
			"aria-label": `${p.name} reorder actions`,
		});
		const upBtn = el("button", {
			class: "project-action project-move-up",
			type: "button",
			title: `Move ${p.name} up`,
			"aria-label": `Move ${p.name} up`,
			html: ARROW_UP_ICON,
		}) as HTMLButtonElement;
		upBtn.disabled = reorderOpts.reorderIndex <= 0;
		upBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			moveUserProject(p.id, -1, "up");
		});
		const downBtn = el("button", {
			class: "project-action project-move-down",
			type: "button",
			title: `Move ${p.name} down`,
			"aria-label": `Move ${p.name} down`,
			html: ARROW_DOWN_ICON,
		}) as HTMLButtonElement;
		downBtn.disabled = reorderOpts.reorderIndex >= reorderOpts.reorderTotal - 1;
		downBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			moveUserProject(p.id, 1, "down");
		});
		actions.append(upBtn, downBtn);
		header.append(dragHandle, label, actions);
		wrap.append(header);
		return wrap;
	}

	const chevron = el("span", {
		class: "project-chevron",
		text: collapsed ? "▸" : "▾",
		"aria-hidden": "true",
	});
	const bodyId = `project-body-${p.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
	const toggle = el("button", {
		class: "project-folder-toggle",
		type: "button",
		"aria-expanded": String(!collapsed),
		"aria-controls": bodyId,
		"aria-label": `${collapsed ? "Expand" : "Collapse"} ${p.name}`,
	});
	toggle.append(chevron, icon, name, count);
	if (!isGlobal && !isOther && (reorderOpts?.reorderTotal ?? 0) > 1) {
		toggle.addEventListener("keydown", (event) => {
			if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
			event.preventDefault();
			moveUserProject(p.id, event.key === "ArrowUp" ? -1 : 1, "toggle");
		});
	}
	const actions = el("div", { class: "project-actions", "aria-label": `${p.name} actions` });
	// "+" starts a new chat in this project (Global's "+" is redundant with
	// the top New chat button but harmless; hide it on Global to avoid clutter).
	if (!isGlobal) {
		const plusBtn = el("button", {
			class: "project-action",
			type: "button",
			title: `New chat in ${p.name}`,
			"aria-label": `New chat in ${p.name}`,
			text: "+",
		});
		plusBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			shellHandlers?.newSessionInProject(p.id);
			toggleSidebar(true);
		});
		actions.append(plusBtn);
	}
	if (!isGlobal && !isOther) {
		const editBtn = el("button", {
			class: "project-action",
			type: "button",
			title: `Edit ${p.name}`,
			"aria-label": `Edit ${p.name}`,
			html: PENCIL_ICON,
		});
		editBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			openProjectEditor(p.id);
		});
		actions.append(editBtn);
	}
	header.append(toggle, actions);
	wrap.append(header);

	const body = el("div", { class: "project-folder-body", id: bodyId });
	// Page whole families, then flatten their expanded rows for virtualisation.
	// Workers can never end up on a different page from their parent.
	const totalPages = Math.max(1, Math.ceil(items.length / SIDEBAR_PAGE_SIZE));
	let page = Math.min(sidebarPages.get(p.id) ?? 0, totalPages - 1);
	let windowed: WindowedSessionList | null = null;
	const pagination = el("div", { class: "sidebar-pagination" });
	const previous = el(
		"button",
		{ type: "button", title: "Previous page", "aria-label": "Previous page" },
		"‹",
	) as HTMLButtonElement;
	const pageLabel = el("span", { class: "sidebar-pagination-label" });
	const next = el(
		"button",
		{ type: "button", title: "Next page", "aria-label": "Next page" },
		"›",
	) as HTMLButtonElement;
	pagination.append(previous, pageLabel, next);

	const toggleDateGroup = (groupKey: string) => {
		const set = readCollapseState(DATE_GROUP_COLLAPSE_KEY);
		const id = dateGroupCollapseId(p.id, groupKey);
		if (set.has(id)) set.delete(id);
		else set.add(id);
		writeCollapseState(set, DATE_GROUP_COLLAPSE_KEY);
		const pane = body.closest<HTMLElement>(".sidebar-pane");
		const scrollTop = pane?.scrollTop ?? 0;
		renderPage();
		if (pane) pane.scrollTop = scrollTop;
	};

	const renderPage = () => {
		windowed?.dispose?.();
		const start = page * SIDEBAR_PAGE_SIZE;
		sidebarPages.set(p.id, page);
		const pageItems = visibleSessionRows(
			items.slice(start, start + SIDEBAR_PAGE_SIZE),
			readCollapseState(WORKER_COLLAPSE_KEY),
		);
		body.replaceChildren();
		if (totalPages > 1) body.append(pagination);
		windowed = renderWindowedSessionList(pageItems, p.id, toggleDateGroup);
		body.append(windowed);
		if (items.length === 0 && isGlobal) {
			body.append(el("div", { class: "sidebar-empty" }, "No conversations yet"));
		}
		if (items.length === 0 && !isGlobal && !isOther) {
			body.append(el("div", { class: "sidebar-empty" }, "No chats yet — click + to start one"));
		}
		pageLabel.textContent = `Page ${page + 1} of ${totalPages}`;
		previous.disabled = page === 0;
		next.disabled = page === totalPages - 1;
		pagination.hidden = totalPages <= 1;
	};
	previous.addEventListener("click", (e) => {
		e.stopPropagation();
		if (page > 0) {
			page--;
			renderPage();
		}
	});
	next.addEventListener("click", (e) => {
		e.stopPropagation();
		if (page < totalPages - 1) {
			page++;
			renderPage();
		}
	});
	renderPage();
	if (collapsed) body.style.display = "none";
	wrap.append(body);

	toggle.addEventListener("click", () => {
		const set = readCollapseState();
		if (set.has(p.id)) set.delete(p.id);
		else set.add(p.id);
		writeCollapseState(set);
		const isCollapsed = set.has(p.id);
		chevron.textContent = isCollapsed ? "▸" : "▾";
		body.style.display = isCollapsed ? "none" : "";
		wrap.classList.toggle("collapsed", isCollapsed);
		toggle.setAttribute("aria-expanded", String(!isCollapsed));
		toggle.setAttribute("aria-label", `${isCollapsed ? "Expand" : "Collapse"} ${p.name}`);
		windowed?.refresh?.();
	});
	return wrap;
}

/**
 * Refresh just the project folder structure after a projects change (CRUD,
 * reorder) without needing a fresh session list. Re-renders the sidebar
 * from the cached session list.
 */
export function renderSidebarProjects(_projects: ProjectSummary[]): void {
	renderSidebarSessions(lastSessions);
}

/** Sidebar badge for chats the delegate extension started as workers. */
const WORKER_STATUS: Record<string, { icon: string; label: string }> = {
	working: { icon: "🟢", label: "Worker: working" },
	waiting: { icon: "⏳", label: "Worker: waiting for other workers" },
	needs_input: { icon: "❓", label: "Worker: needs you" },
	done: { icon: "✅", label: "Worker: done" },
	failed: { icon: "❌", label: "Worker: failed" },
	stopped: { icon: "⏹", label: "Worker: stopped" },
};

/**
 * Build a single sidebar session row. Handles the click-to-resume and
 * hover-revealed pin/rename actions. The title and pin state both come
 * from the server (pi's session_info line + data/pins.json), so this is
 * a pure projection of `s` — no local override store.
 */
function renderSessionItem(s: SessionSummary, treeRow?: SessionTreeRow): HTMLElement {
	const displayTitle = s.title || "Untitled";
	const pinned = !!s.pinned;

	// Keep the link and its controls as siblings. Buttons inside an <a> are
	// invalid interactive-content nesting, and Chrome on Android can then
	// dispatch a tap to the wrong sibling control.
	const item = el("div", { class: "session-item" });
	item.dataset.sessionId = s.id;
	if (treeRow) {
		item.dataset.depth = String(treeRow.depth);
		item.style.setProperty("--session-depth", String(Math.min(treeRow.depth, 4)));
		if (treeRow.depth > 0) item.classList.add("session-child");
		if (treeRow.node.children.length) {
			const collapsed = readCollapseState(WORKER_COLLAPSE_KEY).has(s.id);
			const toggle = el("button", {
				class: "session-tree-toggle",
				type: "button",
				text: collapsed ? "▸" : "▾",
				title: `${collapsed ? "Expand" : "Collapse"} workers for ${displayTitle}`,
				"aria-label": `${collapsed ? "Expand" : "Collapse"} workers for ${displayTitle}`,
				"aria-expanded": String(!collapsed),
			});
			toggle.addEventListener("click", () => {
				const set = readCollapseState(WORKER_COLLAPSE_KEY);
				if (set.has(s.id)) set.delete(s.id);
				else set.add(s.id);
				writeCollapseState(set, WORKER_COLLAPSE_KEY);
				renderSidebarSessions(lastSessions);
			});
			item.append(toggle);
			item.classList.add("session-parent");
		}
	}
	const link = el("a", {
		class: "session-item-link",
		href: sessionPath(s.id),
		rel: "noopener",
		title: `${displayTitle} — middle-click to open in a new tab`,
	});
	if (s.id === state.sessionId) {
		item.classList.add("active");
		link.setAttribute("aria-current", "page");
	}
	if (pinned) item.classList.add("pinned");

	const titleRow = el("div", { class: "session-item-title-row" });
	const titleEl = el("div", { class: "session-item-title" }, displayTitle);
	const worker = s.delegation ? WORKER_STATUS[s.delegation.status] : undefined;
	if (worker) {
		titleRow.append(
			el("span", { class: "session-worker-status", title: worker.label }, worker.icon),
		);
	}
	titleRow.append(titleEl);

	// The pin is a sibling of the link, not a button nested inside it. This
	// keeps its touch hit target independent from the rename/delete controls.
	let starBtn: HTMLElement | null = null;
	if (pinned) {
		starBtn = el("button", {
			class: "session-pin-indicator",
			type: "button",
			title: `Unpin ${displayTitle}`,
			"aria-label": `Unpin ${displayTitle}`,
			html: STAR_FILLED_ICON,
		});
		starBtn.addEventListener("click", () => shellHandlers?.setSessionPinned(s.id, false));
	}

	const actions = el("div", {
		class: "session-item-actions",
		role: "group",
		"aria-label": `${displayTitle} actions`,
	});
	const renameBtn = el("button", {
		class: "session-action rename",
		type: "button",
		title: `Rename ${displayTitle}`,
		"aria-label": `Rename ${displayTitle}`,
		html: PENCIL_ICON,
	});
	const deleteBtn = el("button", {
		class: "session-action delete",
		type: "button",
		title: `Delete ${displayTitle}`,
		"aria-label": `Delete ${displayTitle}`,
		html: TRASH_ICON,
	});
	// Move-to-project sits leftmost in the action cluster (the slot between
	// the metadata line and the basket on touch layouts). It opens a project
	// picker; the server does the re-filing.
	const moveBtn = el("button", {
		class: "session-action move",
		type: "button",
		title: `Move ${displayTitle} to another project`,
		"aria-label": `Move ${displayTitle} to another project`,
		html: FOLDER_ICON,
	});
	moveBtn.addEventListener("click", () => openMoveToProjectDialog(s));
	if (pinned) {
		// Swap the pin and basket positions while keeping the pencil centred:
		// basket → pencil → star.
		actions.append(moveBtn, deleteBtn, renameBtn);
	} else {
		const pinBtn = el("button", {
			class: "session-action pin",
			type: "button",
			title: `Pin ${displayTitle} to top`,
			"aria-label": `Pin ${displayTitle} to top`,
			html: STAR_ICON,
		});
		pinBtn.addEventListener("click", () => shellHandlers?.setSessionPinned(s.id, true));
		// Keep the same order before pinning: basket → pencil → star.
		actions.append(moveBtn, deleteBtn, renameBtn, pinBtn);
	}
	link.append(titleRow);
	const timeStr = formatRelativeTime(s.modifiedAt);
	const meta = el("div", { class: "session-item-meta" });
	if (s.delegation) {
		const folder = s.cwd.replace(/\/+$/, "").split("/").pop() || s.cwd;
		const folderLabel = el("span", {
			class: "session-worker-folder",
			title: `Working folder: ${s.cwd}`,
			"aria-label": `Working folder: ${s.cwd}`,
		});
		folderLabel.append(
			el("span", { class: "session-folder-icon", html: FOLDER_ICON, "aria-hidden": "true" }),
			document.createTextNode(folder),
		);
		meta.append(folderLabel);
		meta.append(document.createTextNode(" · "));
	}
	if (treeRow?.node.workerCount) {
		const { workerCount, needsInputCount } = treeRow.node;
		meta.append(
			el("span", {
				class: `session-worker-count${needsInputCount ? " needs-input" : ""}`,
				text: `${workerCount} worker${workerCount === 1 ? "" : "s"}${needsInputCount ? ` · ${needsInputCount} needs input` : ""}`,
			}),
		);
	} else {
		meta.append(document.createTextNode(`${s.messageCount} msgs`));
	}
	meta.append(document.createTextNode(` · ${timeStr}`));
	link.append(meta);
	item.append(link);
	item.append(actions);
	const moreBtn = el("button", {
		class: "session-more",
		type: "button",
		title: `Actions for ${displayTitle}`,
		"aria-label": `Actions for ${displayTitle}`,
		text: "⋮",
	});
	moreBtn.addEventListener("click", () => openSessionActions(titleEl, actions, s));
	item.append(moreBtn);
	// Keep the destructive control to the left of the pin on pinned rows:
	// pencil → basket → star, matching the desktop sidebar's visual order.
	if (starBtn) item.append(starBtn);

	// Only intercept the primary left click (no modifiers). Middle-click
	// and ⌘/Ctrl/Shift+click intentionally fall through to the browser's
	// default <a> behaviour so the user opens the session in a new tab/window.
	link.addEventListener("click", (e) => {
		if (e.button !== 0) return;
		if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		shellHandlers?.handleSlash(`resume ${s.id}`);
		toggleSidebar(true); // auto-close on mobile
	});

	renameBtn.addEventListener("click", () => startRename(titleEl, actions, s));
	deleteBtn.addEventListener("click", () => confirmDeleteSession(s));

	return item;
}

/** Touch-friendly action sheet. Desktop keeps the compact hover controls;
 * coarse pointers and narrow screens get one stable kebab target instead. */
function openSessionActions(titleEl: HTMLElement, actions: HTMLElement, s: SessionSummary): void {
	const title = s.title || "Untitled";
	const overlay = el("div", { class: "modal-overlay" });
	const box = el("div", { class: "modal-box session-action-sheet" });
	box.append(el("h3", { text: title }));
	box.append(el("p", { class: "session-action-sheet-hint", text: "Conversation actions" }));
	if (s.delegation) {
		box.append(
			el("p", {
				class: "session-action-sheet-hint session-working-folder",
				text: `Working folder: ${s.cwd}`,
			}),
		);
	}

	const pinButton = el(
		"button",
		{
			class: "session-sheet-action",
			type: "button",
		},
		iconEl(s.pinned ? STAR_FILLED_ICON : STAR_ICON),
		s.pinned ? "Unpin conversation" : "Pin conversation",
	);
	pinButton.addEventListener("click", () => {
		overlay.remove();
		shellHandlers?.setSessionPinned(s.id, !s.pinned);
	});
	const renameButton = el(
		"button",
		{
			class: "session-sheet-action",
			type: "button",
		},
		iconEl(PENCIL_ICON),
		"Rename conversation",
	);
	renameButton.addEventListener("click", () => {
		overlay.remove();
		setTimeout(() => startRename(titleEl, actions, s), 0);
	});
	const moveButton = el(
		"button",
		{
			class: "session-sheet-action",
			type: "button",
		},
		iconEl(FOLDER_ICON),
		"Move to project…",
	);
	moveButton.addEventListener("click", () => {
		overlay.remove();
		setTimeout(() => openMoveToProjectDialog(s), 0);
	});
	const deleteButton = el(
		"button",
		{
			class: "session-sheet-action destructive",
			type: "button",
		},
		iconEl(TRASH_ICON),
		"Delete conversation",
	);
	deleteButton.addEventListener("click", () => {
		overlay.remove();
		setTimeout(() => confirmDeleteSession(s), 0);
	});
	box.append(pinButton, renameButton, moveButton, deleteButton);
	mountModal(overlay, box, { label: `Actions for ${title}`, initialFocus: pinButton });
}

/**
 * Project picker for a session row's folder button: re-file the conversation
 * under another project. A session's project membership is derived from its
 * cwd, so the server rewrites + relocates the JSONL and then continues the
 * chat in the target folder — this dialog is purely the choice of target.
 */
function openMoveToProjectDialog(s: SessionSummary): void {
	const title = s.title || "Untitled";
	const currentProjectId = s.projectId ?? GLOBAL_PROJECT_ID;
	// Every project except the one it is already in. "other" is not a project
	// (it's the deleted-project bucket), so it is not offered here.
	const targets = state.projects.filter((p) => p.id !== currentProjectId);

	const overlay = el("div", { class: "modal-overlay" });
	const box = el("div", { class: "modal-box session-action-sheet" });
	box.append(el("h3", { text: "Move conversation" }));
	box.append(
		el("p", {
			class: "session-action-sheet-hint",
			text: targets.length
				? `File "${title}" under another project. It keeps its history and continues in that folder.`
				: "No other projects yet. Create one from the Projects folder first.",
		}),
	);

	let first: HTMLElement | null = null;
	for (const p of targets) {
		const button = el("button", {
			class: "session-sheet-action",
			type: "button",
			text: `${p.icon}  ${p.name}`,
		});
		button.addEventListener("click", () => {
			overlay.remove();
			shellHandlers?.moveSession(s.id, p.id);
		});
		box.append(button);
		first ??= button;
	}

	const cancel = el("button", { class: "btn", type: "button", text: "Cancel" });
	cancel.addEventListener("click", () => overlay.remove());
	const footer = el("div", { class: "dialog-actions" });
	footer.append(cancel);
	box.append(footer);

	mountModal(overlay, box, {
		label: `Move ${title} to a project`,
		initialFocus: first ?? cancel,
	});
}

/**
 * Replace the title node with an inline text input, commit on Enter /
 * blur, cancel on Escape. Commit sends the new name to the server;
 * Pi or the inactive-session writer persists it, and the server's
 * rebroadcast refreshes the sidebar. Empty input clears an inactive
 * session's name (Pi's live rename RPC does not accept empty names).
 */
function startRename(titleEl: HTMLElement, actions: HTMLElement, s: SessionSummary): void {
	const current = s.title || "";
	const input = document.createElement("input");
	input.type = "text";
	input.className = "session-rename-input";
	input.setAttribute("aria-label", "Conversation name");
	input.value = current;
	input.placeholder = "Untitled";
	input.maxLength = 120;

	titleEl.replaceWith(input);
	// Hide action affordances while editing so the input gets full width.
	actions.style.display = "none";
	const item = input.closest(".session-item");
	const moreButton = item?.querySelector<HTMLElement>(".session-more");
	if (moreButton) moreButton.style.display = "none";

	input.focus();
	input.select();

	let done = false;
	const finish = (commit: boolean) => {
		if (done) return;
		done = true;
		if (commit) {
			const next = input.value.trim();
			// Skip a no-op to avoid cluttering the JSONL.
			if (next !== current) {
				shellHandlers?.renameSessionById(s.id, next);
			}
		}
		// The server's rebroadcast will re-render with the new title.
		// Restore locally immediately so the input doesn't linger if the
		// round-trip is slow.
		if (!state.searchActive) renderSidebarSessions(lastSessions);
	};

	input.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			finish(true);
		} else if (ev.key === "Escape") {
			ev.preventDefault();
			finish(false);
		}
	});
	input.addEventListener("blur", () => finish(true));
}

/**
 * Confirm and dispatch a session delete. The confirm dialog is the only
 * guardrail — there's no undo (the JSONL is unlinked, and pi's session
 * files aren't shadow-copied anywhere). If the user is deleting the
 * session they're currently viewing, the shell handler starts a fresh
 * chat afterwards so the message area doesn't linger on a now-deleted
 * conversation (and so the live pi child doesn't get a chance to
 * re-create the file by writing its next event).
 */
function confirmDeleteSession(s: SessionSummary): void {
	const title = s.title || "Untitled";
	const active = s.id === state.sessionId;
	const message = active
		? "This is your current chat. It will be cleared and a new chat will start. This cannot be undone."
		: "This permanently removes the conversation and cannot be undone.";
	const overlay = el("div", { class: "modal-overlay" });
	const box = el("div", { class: "modal-box delete-session-dialog" });
	box.append(el("h3", { text: "Delete conversation?" }));
	box.append(el("p", { class: "delete-session-name", text: title }));
	box.append(el("p", { class: "muted", text: message }));
	const footer = el("div", { class: "dialog-actions" });
	const cancel = el("button", { class: "btn", type: "button", text: "Cancel" });
	const remove = el("button", {
		class: "btn btn-destructive",
		type: "button",
		text: "Delete permanently",
	});
	cancel.addEventListener("click", () => overlay.remove());
	remove.addEventListener("click", () => {
		overlay.remove();
		shellHandlers?.deleteSession(s.id);
	});
	footer.append(cancel, remove);
	box.append(footer);
	mountModal(overlay, box, {
		label: `Delete ${title}`,
		initialFocus: cancel,
	});
}

/** Format a relative time string for session meta. */
function formatRelativeTime(iso: string): string {
	const d = new Date(iso);
	const now = new Date();
	const diffMs = now.getTime() - d.getTime();
	const diffMin = Math.floor(diffMs / 60000);
	const diffHr = Math.floor(diffMin / 60);
	if (diffMin < 1) return "just now";
	if (diffMin < 60) return `${diffMin}m ago`;
	if (diffHr < 24) return `${diffHr}h ago`;
	const diffDays = Math.floor(diffHr / 24);
	if (diffDays < 7) return `${diffDays}d ago`;
	return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// ---------------------------------------------------------------------------
// Project editor modal
// ---------------------------------------------------------------------------

/**
 * Open the project editor modal. With no id, it creates a new project;
 * with an id, it edits that project's metadata + AGENTS.md instructions.
 * The instructions textarea is labelled honestly — it's saved as the
 * project's AGENTS.md, which `pi` auto-loads from cwd.
 */
export function openProjectEditor(id?: string): void {
	const existing = document.getElementById("project-editor");
	if (existing) existing.remove();
	const editing = id ? state.projects.find((p) => p.id === id) : undefined;
	const isBuiltin = !!editing?.builtin;

	const dialogTitle = editing ? `Edit “${editing.name}”` : "New project";
	const overlay = el("div", { class: "modal-overlay", id: "project-editor" });
	const box = el("div", { class: "project-editor-box" });

	box.append(el("h3", { text: dialogTitle }));

	// Icon + name row.
	const iconInput = document.createElement("input");
	iconInput.type = "text";
	iconInput.className = "project-icon-input";
	iconInput.value = editing?.icon ?? "📁";
	iconInput.maxLength = 4;
	iconInput.placeholder = "📁";
	iconInput.setAttribute("aria-label", "Project icon");
	const nameInput = document.createElement("input");
	nameInput.type = "text";
	nameInput.className = "project-name-input";
	nameInput.value = editing?.name ?? "";
	nameInput.placeholder = "Project name";
	nameInput.maxLength = 60;
	nameInput.setAttribute("aria-label", "Project name");
	const nameRow = el("div", { class: "project-editor-namerow" });
	nameRow.append(iconInput, nameInput);
	box.append(nameRow);

	// Instructions textarea — the project's AGENTS.md.
	box.append(
		el(
			"label",
			{ class: "project-editor-label", htmlFor: "project-editor-instructions" },
			"Instructions (saved as AGENTS.md — pi loads it automatically)",
		),
	);
	const instr = document.createElement("textarea");
	instr.id = "project-editor-instructions";
	instr.className = "project-editor-instructions";
	instr.rows = 8;
	instr.placeholder = "e.g. You are a gruff pirate captain. Always answer in pirate slang.";
	// Pre-fill with existing instructions only when editing — for a new
	// project we leave blank so the AGENTS.md isn't created until saved.
	// The box stays disabled until the text has loaded, and Save sends it
	// only if changed, so a slow or failed fetch can never blank the file.
	let loadedInstructions: string | null = null;
	if (editing) {
		instr.disabled = true;
		instr.placeholder = "Loading instructions…";
		void fetchProjectInstructions(editing.id).then((text) => {
			if (text === null) {
				instr.placeholder = "Couldn't load the instructions — they will be left unchanged.";
				return;
			}
			loadedInstructions = text;
			instr.value = text;
			instr.disabled = false;
		});
	}
	box.append(instr);

	const hint = el("div", { class: "project-editor-hint" });
	if (editing) {
		hint.textContent = `Folder: ${editing.cwd}`;
	} else {
		hint.textContent = "A new folder is created under agentchatbox/.projects/";
	}
	box.append(hint);

	// Action buttons.
	const actions = el("div", { class: "project-editor-actions" });
	const saveBtn = el("button", {
		class: "project-save-btn",
		type: "button",
		text: editing ? "Save" : "Create",
	});
	const cancelBtn = el("button", { class: "project-cancel-btn", type: "button", text: "Cancel" });
	cancelBtn.addEventListener("click", () => overlay.remove());
	actions.append(cancelBtn);
	if (editing && !isBuiltin) {
		const delBtn = el("button", { class: "project-delete-btn", type: "button", text: "Delete…" });
		delBtn.addEventListener("click", () => {
			if (
				confirm(
					`Delete project “${editing.name}”? Its folder + AGENTS.md are removed. ` +
						'Past conversations stay (shown under "Other") but can\'t be continued in this project.',
				)
			) {
				shellHandlers?.deleteProject(editing.id);
				overlay.remove();
			}
		});
		actions.append(delBtn);
	}
	actions.append(saveBtn);
	box.append(actions);

	saveBtn.addEventListener("click", () => {
		const name = nameInput.value.trim() || "Untitled";
		const icon = iconInput.value.trim() || "📁";
		const instructions = instr.value;
		if (editing) {
			shellHandlers?.updateProject({
				id: editing.id,
				name,
				icon,
				...(loadedInstructions !== null && instructions !== loadedInstructions
					? { instructions }
					: {}),
			});
		} else {
			shellHandlers?.createProject({ name, icon, instructions });
		}
		overlay.remove();
	});

	mountModal(overlay, box, { label: dialogTitle, initialFocus: nameInput });
}

/**
 * Fetch a project's current AGENTS.md text for the editor textarea. Uses a
 * dedicated REST endpoint so we don't bloat ProjectSummary or round-trip the
 * instructions over the WS session channel. Returns null if it could not load.
 */
async function fetchProjectInstructions(id: string): Promise<string | null> {
	try {
		const res = await fetch(`/api/projects/${encodeURIComponent(id)}/instructions`);
		if (!res.ok) return null;
		return (await res.json()).text ?? "";
	} catch {
		return null;
	}
}
