/**
 * agentchatbox client — pi-CLI renderer.
 *
 * The browser no longer runs the pi Agent. It opens a WebSocket to /api/chat
 * and renders the events the server sends. This file is now the orchestrator:
 *
 *   - Module wiring (registers the cross-module shell handlers in render.ts)
 *   - Boot: probe the server, open the WebSocket, hook the dispatch loop
 *   - `onEvent`: turns Agent events into DOM updates
 *   - History (↑/↓), handleSend, sendAsUser
 *
 * The actual rendering lives in render.ts, slash commands in slashes.ts,
 * voice/file-attach in voice.ts, and the DOM helpers in dom.ts.
 */

import type {
	AssistantMessage,
	TextContent,
	ThinkingContent,
	ToolResultMessage,
} from "@earendil-works/pi-ai";
import { extractText } from "../shared/content.js";
import type { ProjectSummary, PromptImage, SessionSummary } from "../shared/protocol.js";
import { THINKING_LEVELS } from "../shared/thinking.js";
import { getHealth, getModels, type ModelInfo, sessionExists } from "./api.js";
import { closeChatFind, openChatFind } from "./chat-find.js";
import { copyText } from "./clipboard.js";
import {
	noteAssistantMessageEnd,
	noteContextMessage,
	reconcileContextUsage,
	resetContextEstimate,
	seedPostCompactionEstimate,
} from "./context-estimate.js";
import { $, type LiveAssistantDom, uuid } from "./dom.js";
import { type ExtensionUiResponder, handleExtensionUiRequest } from "./extension-ui.js";
import { setRichText } from "./linkify.js";
import { clearNotice, refreshNotices, setNoticeSession, showNotice } from "./notices.js";
import {
	applyDeviceDisplayPrefs,
	applySessionPrefs,
	DISPLAY_DEFAULTS_KEY,
	reloadDisplayPrefs,
	saveSessionPrefs,
} from "./prefs.js";
import { projectDisplayNote, projectTranscript } from "./project.js";
import { openQuickSwitcher } from "./quick-switcher.js";
import { type DisplayChange, relayVoiceDisplay, userMessageDisplay } from "./relay-display.js";
import {
	appendAssistantPlaceholder,
	appendCompactionChip,
	appendError,
	appendNode,
	appendToolCall,
	autoSize,
	beginPendingVoice,
	claudeRunActive,
	clearAttachmentPreviews,
	finalizeToolCall,
	isAtBottom,
	jumpToPrevUserMessage,
	lastAssistantVoiceBox,
	matchesVoiceHint,
	modelErrorNotice,
	refreshChatSurface,
	refreshSidebarSearchVisibility,
	refreshStatus,
	refreshWelcomeSuggestions,
	registerShellHandlers,
	renderMessageNode,
	renderShell,
	renderSidebarProjects,
	renderSidebarSessions,
	resetJumpNav,
	resetPendingVoice,
	type ShellHandlers,
	scrollToBottom,
	setStreaming,
	showToast,
	syncDisplayPreferences,
	syncInputWritingAttrs,
	syncSteerBadges,
	syncStopButton,
	toggleSidebar,
	updateVoiceTextBox,
	voiceBoxForHint,
	voiceBoxForMessage,
} from "./render.js";
import { services, setServices } from "./services.js";
import {
	closeSlashMenu,
	getCommandPaletteEntries,
	handleSlash,
	handleSlashMenuKeydown,
	isKnownSlash,
	openCompactDialog,
	openModelPicker,
	openOverflowMenu,
	openPinnedModelPicker,
	openThemePicker,
	openThinkPicker,
	renderSessionsIntoPicker,
	resetChatState,
	selectModel,
	setChatControls,
	showSlashMenu,
} from "./slashes.js";
import {
	defaultModelForNewChats,
	type PersistedMessage,
	refreshCurrentModelLabel,
	state,
} from "./state.js";
import { applyTheme, watchSystemTheme } from "./theme.js";
import {
	readAskFromUrl,
	readForkFromUrl,
	readSessionIdFromUrl,
	shareableSessionUrl,
	writeSessionIdToUrl,
} from "./url.js";
import {
	cancelVoiceRecord,
	handleDrop,
	handleFileAttach,
	handlePaste,
	handleVoiceRecord,
	isUploadInProgress,
	isVoiceInputBusy,
	pauseVoice,
	promptImageLimitError,
	resumeVoice,
	speakText,
	stopAllVoice,
	toggleSpeak,
	toggleVoiceAutoStop,
} from "./voice.js";
import { nextVoiceMode, VOICE_MODE_DESCRIPTIONS } from "./voice-mode.js";
import { isVoiceFailureNotice, pendingReplyText, voiceableReplyStamp } from "./voice-pending.js";
import {
	endRelayVoice,
	isVoiceTestActive,
	isVoiceTestOpen,
	prepareRelayTypedInput,
} from "./voice-test.js";
import { createChatClient } from "./ws.js";

// ---------------------------------------------------------------------------
// History (↑/↓)
// ---------------------------------------------------------------------------

function historyBack(): void {
	if (state.history.length === 0) return;
	const idx =
		state.historyIdx === null ? state.history.length - 1 : Math.max(0, state.historyIdx - 1);
	state.historyIdx = idx;
	const input = $<HTMLTextAreaElement>("#input");
	input.value = state.history[idx];
	syncInputWritingAttrs(input);
	persistDraft(input.value);
	autoSize();
}

function historyForward(): void {
	if (state.historyIdx === null) return;
	const idx = state.historyIdx + 1;
	const input = $<HTMLTextAreaElement>("#input");
	if (idx >= state.history.length) {
		state.historyIdx = null;
		input.value = "";
	} else {
		state.historyIdx = idx;
		input.value = state.history[idx];
	}
	syncInputWritingAttrs(input);
	persistDraft(input.value);
	autoSize();
}

// ---------------------------------------------------------------------------
// Composer drafts and inline actions
// ---------------------------------------------------------------------------

const DRAFT_STORAGE_PREFIX = "acb-draft-v1:";

function draftStorageKey(sessionId = state.sessionId): string {
	return `${DRAFT_STORAGE_PREFIX}${sessionId ?? "new"}`;
}

function persistDraft(text: string): void {
	try {
		const storage = state.sessionId ? localStorage : sessionStorage;
		const key = draftStorageKey();
		if (text) storage.setItem(key, text);
		else storage.removeItem(key);
	} catch {
		// Draft persistence is best-effort; the live composer remains usable
		// when storage is disabled or full.
	}
}

/** Bind an unbound draft only to the first new session, never a resumed chat. */
function bindInitialDraft(): void {
	const input = $<HTMLTextAreaElement>("#input");
	try {
		const unboundKey = draftStorageKey(null);
		const unbound = sessionStorage.getItem(unboundKey);
		const sessionKey = draftStorageKey();
		// A visible draft may have been typed while pi was starting. Otherwise
		// keep an existing session draft in preference to the unbound one.
		const text = input.value || (!localStorage.getItem(sessionKey) ? unbound : null);
		if (!text) return;
		localStorage.setItem(sessionKey, text);
		if (unbound === text) sessionStorage.removeItem(unboundKey);
	} catch {
		/* Keep the live composer usable if storage is unavailable. */
	}
}

function restoreSavedDraft(): void {
	const input = $<HTMLTextAreaElement>("#input");
	if (input.value) return;
	try {
		const storage = state.sessionId ? localStorage : sessionStorage;
		const text = storage.getItem(draftStorageKey());
		if (text) {
			input.value = text;
			syncInputWritingAttrs(input);
			autoSize();
		}
	} catch {
		/* ignore storage failures */
	}
}

let offeredLegacyDraft = false;

/** Old versions shared one unbound key across tabs; never adopt it silently. */
function offerLegacyDraft(): void {
	if (offeredLegacyDraft) return;
	try {
		if (!localStorage.getItem(draftStorageKey(null))) return;
	} catch {
		return;
	}
	offeredLegacyDraft = true;
	showNotice(
		"An older unassigned draft is available. Recover it into an empty composer.",
		"warning",
		{
			key: "legacy-draft",
			action: {
				label: "Recover old draft",
				run: () => {
					const input = $<HTMLTextAreaElement>("#input");
					if (input.value) {
						showToast("Clear the current draft before recovering the older one.", "warning");
						return;
					}
					try {
						const text = localStorage.getItem(draftStorageKey(null));
						if (text) {
							input.value = text;
							syncInputWritingAttrs(input);
							persistDraft(text);
							autoSize();
						}
						clearNotice("legacy-draft");
					} catch {
						showToast("Could not read the older draft from browser storage.", "warning");
					}
				},
			},
		},
	);
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

function clearComposerDraft(): void {
	const input = $<HTMLTextAreaElement>("#input");
	input.value = "";
	syncInputWritingAttrs(input);
	clearAttachmentPreviews();
	persistDraft("");
	autoSize();
	refreshNotices();
}

type SessionSwitch = { target: string | null; deleteAfter?: string };
/** The previous view stays intact until the requested session is ready. */
let sessionSwitch: SessionSwitch | null = null;
let pendingSend: { id: string; commit: () => void } | null = null;
let deferredSteering: unknown[] | null = null;
let sessionMoving = false;
const relaySessions = new Set<string>();

function updateComposerLock(): void {
	const locked = Boolean(sessionSwitch || pendingSend || sessionMoving);
	for (const id of ["#input", "#send-btn", "#attach-btn", "#voice-btn"]) {
		const node = document.querySelector<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>(
			id,
		);
		if (node) node.disabled = locked;
	}
}

function setSessionSwitch(pending: SessionSwitch | null): void {
	sessionSwitch = pending;
	updateComposerLock();
	if (pending) {
		showNotice("Opening chat — the current draft is safe. Please wait.", "warning", {
			key: "session-opening",
		});
	} else clearNotice("session-opening");
}

function handleSend(): void {
	closeSlashMenu();
	if (sessionSwitch || pendingSend || sessionMoving) return;
	if (isUploadInProgress()) {
		showNotice("Upload in progress — wait for it to finish before sending.", "warning", {
			key: "upload-pending",
			resolved: () => !isUploadInProgress(),
		});
		return;
	}
	const imageLimitError = promptImageLimitError();
	if (imageLimitError) {
		showNotice(`${imageLimitError} Remove an image before sending.`, "warning", {
			key: "image-limit",
			resolved: () => !promptImageLimitError(),
		});
		return;
	}
	const input = $<HTMLTextAreaElement>("#input");
	const trimmed = input.value.trim();
	// Attachments live in their previews, not the textarea, so a prompt
	// containing only files or images is valid too.
	if (!trimmed && state.uploadedImages.size === 0 && state.uploadedFiles.size === 0) return;

	// Known slash commands consume the composer immediately. Normal prompts
	// stay in the input until the WebSocket accepts them, so a disconnected
	// or not-yet-ready session never loses the user's draft.
	if (trimmed.startsWith("/") && isKnownSlash(trimmed)) {
		state.uploadedImages.clear();
		state.uploadedFiles.clear();
		clearComposerDraft();
		handleSlash(trimmed.replace(/^\//, ""));
		return;
	}

	// While the agent is streaming, a typed message is a steering comment:
	// queued and delivered after the current turn's tool calls finish.
	const requestId = uuid();
	if (state.isStreaming) sendSteer(trimmed, requestId);
	else sendAsUser(trimmed, requestId);
}

/**
 * Stop the current run. A /cc task runs outside pi, so pi's abort would do
 * nothing; the extension's own /cc stop command cancels it.
 */
function stopRun(): void {
	if (!state.isStreaming && claudeRunActive()) sendPromptHook("/cc stop");
	else abortPiHook();
}

function showSendConnectionNotice(): void {
	showNotice("Not connected — your draft was kept. Reconnect, then send it again.", "warning", {
		key: "send-connection",
		action: { label: "Reconnect", run: () => reconnectHook() },
	});
}

function prepareTypedMessage(): boolean {
	if (sessionSwitch || pendingSend || sessionMoving) return false;
	if (state.connectionStatus === "open" && !prepareRelayTypedInput()) {
		showNotice("Relay is getting ready — your draft has been kept.", "warning", {
			key: "relay-opening",
		});
		return false;
	}
	return true;
}

/** Send a typed message as the user; agent workflows belong to pi extensions. */
function sendAsUser(trimmed: string, requestId?: string): boolean {
	if (!prepareTypedMessage()) return false;
	const messageText = withAttachmentMarkdown(trimmed);
	if (!messageText) return false;
	const images = collectUploadedImages();
	if (!sendPromptHook(messageText, images.length > 0 ? images : undefined, requestId)) {
		showSendConnectionNotice();
		return false;
	}
	const finish = () => {
		clearNotice("send-connection");
		const attachmentTitle = state.uploadedFiles.values().next().value?.filename ?? "Photo";
		state.uploadedImages.clear();
		state.uploadedFiles.clear();

		// Push typed text to history only after acceptance; attachment Markdown
		// is transport/display metadata and should not reappear in the composer.
		if (trimmed && state.history[state.history.length - 1] !== trimmed) state.history.push(trimmed);
		state.historyIdx = null;

		// Add user message to in-memory transcript. ts is stamped locally
		// at send time (ms-accurate enough for a relative "2m" label); the
		// authoritative SDK timestamp lands on resume via projectTranscript.
		const userMsg = { kind: "user" as const, text: messageText, ts: Date.now() };
		state.messages.push(userMsg);
		// New message resets the jump walk: the next Alt+↑ / button press
		// should start fresh from this newest position, not resume a stale
		// index from before the send.
		resetJumpNav();
		appendNode(renderMessageNode(userMsg));

		// Auto-title from the first user message.
		if (state.title === "New chat" || !state.title) {
			state.title = trimmed.split(/[.\n!?]/)[0].slice(0, 50) || attachmentTitle.slice(0, 50);
			$<HTMLSpanElement>("#title").textContent = state.title;
		}
	};
	if (requestId) {
		pendingSend = {
			id: requestId,
			commit: () => {
				finish();
				clearComposerDraft();
			},
		};
		updateComposerLock();
	} else finish();
	return true;
}

/** The reply voice mode last asked for, so a repeat agent_end cannot voice it twice. */
let lastAutoVoicedStamp: number | null = null;

/**
 * Voice mode: ask for the Long spoken variant of the reply identified by
 * `stamp` (null = nothing to speak). The voice-reply handler plays it on arrival.
 * Only the visible tab speaks, so background chats never talk over the one being
 * listened to (their Long button still works).
 */
function autoVoiceReply(stamp: number | null): void {
	if (state.voiceMode !== "reply" || sessionSwitch || state.compaction || isVoiceTestActive())
		return;
	if (document.visibilityState !== "visible") return;
	if (stamp === null || stamp === lastAutoVoicedStamp) return;
	lastAutoVoicedStamp = stamp;
	beginPendingVoice("long", null, "");
	sendPromptHook("/voice-last long");
}

/**
 * Wires `sendAsUser` to the boot-local chat client. It remains a module-level
 * hook because composer handlers are registered before the WebSocket client
 * finishes booting.
 */
type SendPromptHook = (text: string, images?: PromptImage[], requestId?: string) => boolean;
let sendPromptHook: SendPromptHook = () => false;
let abortPiHook: () => void = () => {};
let reconnectHook: () => void = () => {};
/** Closure over `chatClient.steer`, wired in boot(). */
let steerHook: SendPromptHook = () => false;
/** Closure over `chatClient.getSessionStats`, wired in boot(). onEvent is
 *  module-scoped but `chatClient` is a boot()-local const, so the event
 *  handlers reach it through this hook (same pattern as steerHook). */
let getSessionStatsHook: () => void = () => {
	/* will be replaced by boot() */
};

/**
 * Closure over `chatClient.extensionUiResponse`, wired in boot(). Used
 * by the extension_ui_request event handler to send dialog responses
 * back to pi. Null until boot() completes.
 */
let extensionUiResponder: ExtensionUiResponder | null = null;

/**
 * Monotonic count of JSONL `type:"message"` entries seen so far in the
 * live event stream. Seeded to the transcript length on resume (so live
 * appends continue with correct ordinals) and reset to 0 on each ready
 * (new session). Drives the `seq` stamp each fork button reads.
 */
let liveMessageSeq = 0;

// Live DOM rows and the export/history state both represent one tool call.
const pendingTools = new Map<string, Extract<PersistedMessage, { kind: "tool" }>>();

function startTool(id: string, name: string, args: unknown): void {
	if (pendingTools.has(id)) return;
	const row = { kind: "tool" as const, name, args };
	pendingTools.set(id, row);
	state.messages.push(row);
	appendToolCall(name, args, id);
}

function finishTool(id: string, name: string, result: string | undefined, isError: boolean): void {
	const row = pendingTools.get(id);
	if (row) {
		pendingTools.delete(id);
		row.result = result;
		row.isError = isError;
		finalizeToolCall(id, result, isError);
	} else if (name && result !== undefined) {
		// The start event can be missing from a bounded reconnect buffer.
		const completed = { kind: "tool" as const, name, args: "(unavailable)", result, isError };
		state.messages.push(completed);
		appendNode(renderMessageNode(completed), { pin: true });
	}
}

interface ClaudeActivity {
	t?: string;
	text?: string;
	id?: string;
	name?: string;
	args?: unknown;
	isError?: boolean;
	saved?: number;
}

/**
 * Paint one live step of a /cc run. The claude-delegate extension sends these
 * as JSON status events (thinking, tool start, tool end); they reuse the
 * renderer's thinking block and tool cards so Claude Code looks like any other
 * model. `saved` counts the session messages the extension wrote for the step,
 * keeping the fork ordinal aligned with the transcript.
 */
function handleClaudeActivity(raw: string): void {
	let a: ClaudeActivity;
	try {
		a = JSON.parse(raw) as ClaudeActivity;
	} catch {
		return;
	}
	if (a.t === "thinking" && typeof a.text === "string") {
		const msg: PersistedMessage = { kind: "assistant", text: "", thinking: a.text, ts: Date.now() };
		state.messages.push(msg);
		appendNode(renderMessageNode(msg), { pin: true });
	} else if (a.t === "tool" && typeof a.id === "string" && typeof a.name === "string") {
		startTool(a.id, a.name, a.args);
	} else if (a.t === "tool_end" && typeof a.id === "string") {
		finishTool(a.id, a.name ?? "", a.text, a.isError === true);
		if (typeof a.saved === "number") liveMessageSeq += a.saved;
	}
}

/**
 * Collect a small upload reference for every image attached to the composer.
 * The server resolves each reference from its private upload store, avoiding
 * duplicate base64 in the browser socket and keeping upload URLs out of the
 * visible draft.
 */
function collectUploadedImages(): PromptImage[] {
	return Array.from(state.uploadedImages.keys(), (url) => ({ url }));
}

/** Add attachment references only when sending, keeping the typed draft and
 * history clean while preserving images and file links in the sent message. */
function withAttachmentMarkdown(text: string): string {
	const images = Array.from(
		state.uploadedImages,
		([url, image]) => `![image: ${image.filename}](${url})`,
	);
	const files = Array.from(
		state.uploadedFiles,
		([url, file]) => `[file: ${file.filename}](${url})`,
	);
	return [...images, ...files, text].filter(Boolean).join("\n");
}

/** Reconcile display-only voice evidence with the ordinary timeline. */
function paintRelayDisplay(change: DisplayChange | null): void {
	if (!change) return;
	if (change.added) {
		appendNode(renderMessageNode(change.message), { pin: change.message.kind === "note" });
		return;
	}
	const kind = change.message.kind;
	const index = state.messages.filter((m) => m.kind === kind).indexOf(change.message);
	const selector =
		kind === "user" ? "#messages .row-user:not(.row-steer)" : `#messages .row-${kind}`;
	const row = document.querySelectorAll(selector)[index];
	row?.replaceWith(renderMessageNode(change.message));
}

function showRelayContext(message: {
	details?: { kind?: string; id?: string; user?: string; heard?: string };
	timestamp?: number;
}): void {
	const context = message.details;
	if (context?.kind !== "voice_context" || typeof context.id !== "string") return;
	for (const change of relayVoiceDisplay(
		state.messages,
		{ ...context, id: context.id },
		message.timestamp,
	))
		paintRelayDisplay(change);
}

/** Fallback ordinal for a pending user bubble when Pi's echo contains no text. */
function stampLastUserBlock(seq: number): void {
	for (let i = state.messages.length - 1; i >= 0; i--) {
		const m = state.messages[i];
		if (m.kind === "user") {
			if (m.seq === undefined) m.seq = seq;
			return;
		}
	}
}

/**
 * Recover a steering message that pi can no longer drain on its own.
 *
 * pi only drains its steering queue mid-run (after tool calls, before
 * the next LLM call). If the agent goes idle with a steer still queued —
 * it finished its turn in the window after the steer landed, or the
 * steer arrived after idle (an inherent race, since `isStreaming` is
 * checked client-side) — the message would sit in pi's queue forever
 * and the "⏳ queued" badge would never clear.
 *
 * Re-send the stranded steer as a prompt: pi drains any leftover
 * steering queue at the top of every run, so the steer is honored, and
 * the prompt itself is what triggers the turn that delivers it. (The
 * steer text may also appear as the prompt; that's harmless — it just
 * reinforces the instruction. Images were already handed to pi with
 * the original steer and live in its queue, so they are not re-sent.)
 */
function recoverStrandedSteer(): void {
	if (state.isStreaming || sessionSwitch) return;
	const stranded = state.messages.find(
		(m): m is Extract<PersistedMessage, { kind: "steer" }> => m.kind === "steer" && !m.delivered,
	);
	if (!stranded) return;
	if (!stranded.text) return;
	sendPromptHook(stranded.text);
	setStreaming(true);
}

/**
 * Queue a steering message while the agent is running. Rendered as a
 * user-style bubble with a "queued" badge; the badge flips to
 * "delivered" once `queue_update` reports the agent has consumed it.
 * Steering text is NOT pushed into `state.history` — it's an inline
 * course-correction, not a standalone prompt you'd recall with ↑/↓.
 */
function sendSteer(trimmed: string, requestId?: string): boolean {
	if (!prepareTypedMessage()) return false;
	const messageText = withAttachmentMarkdown(trimmed);
	if (!messageText) return false;
	const images = collectUploadedImages();
	if (!steerHook(messageText, images.length > 0 ? images : undefined, requestId)) {
		showSendConnectionNotice();
		return false;
	}
	const finish = () => {
		clearNotice("send-connection");
		state.uploadedImages.clear();
		state.uploadedFiles.clear();
		const msg: PersistedMessage = { kind: "steer", text: messageText, delivered: false };
		state.messages.push(msg);
		appendNode(renderMessageNode(msg), { pin: true });
		state.pendingSteerCount += 1;
		refreshStatus();
	};
	if (requestId) {
		pendingSend = {
			id: requestId,
			commit: () => {
				finish();
				clearComposerDraft();
			},
		};
		updateComposerLock();
	} else finish();
	return true;
}

/**
 * Reconcile against pi's complete pending queue. A transcript rebuild drops
 * optimistic bubbles because undelivered instructions are not on disk yet;
 * restore them from this snapshot, matching occurrences so repeated text is
 * neither duplicated nor collapsed. This only paints state, never resends it.
 */
function reconcileSteerQueue(serverSteering: unknown[]): void {
	const pending = serverSteering.filter((text): text is string => typeof text === "string");
	state.pendingSteerCount = pending.length;
	for (const m of state.messages) {
		if (m.kind !== "steer" || m.delivered) continue;
		const index = pending.indexOf(m.text);
		if (index >= 0) pending.splice(index, 1);
		else m.delivered = true;
	}
	for (const text of pending) {
		const msg: PersistedMessage = { kind: "steer", text, delivered: false };
		state.messages.push(msg);
		appendNode(renderMessageNode(msg));
	}
	syncSteerBadges();
	refreshStatus();
}

// ---------------------------------------------------------------------------
// Event handling — bridge server events to DOM
// ---------------------------------------------------------------------------

let lastAssistant: PersistedMessage | null = null;
/** pi 0.84+ sends `message_update` as deltas only — the cumulative
 *  `message.content` stays empty mid-stream. We accumulate the streamed
 *  deltas here so live rendering keeps working; the cumulative content
 *  (when a provider still populates it) stays authoritative and syncs
 *  the accumulators back. */
let streamText = "";
let streamThinking = "";
let lastAssistantDom: LiveAssistantDom | null = null;

/**
 * Remove the whole live assistant row whose handles we captured in
 * `appendAssistantPlaceholder`. `LiveAssistantDom` deliberately exposes
 * only the in-place-updatable nodes (text/thinking), not the container —
 * so to discard a row we climb from `textPre` to its `.row` ancestor.
 * Used when a streamed assistant message ends empty (spurious turn from
 * the pi-voice-reply extension, or a model error) so the user doesn't see
 * a frozen empty bubble with a spinner.
 */
function removeLiveAssistantRow(dom: LiveAssistantDom): void {
	dom.textPre.closest(".row")?.remove();
}

/**
 * Streaming-token render coalescer.
 *
 * `message_update` fires for every token the model streams (often tens
 * per second). The markdown render it triggers — marked.parse +
 * DOMPurify.sanitize + a full innerHTML rebuild of the WHOLE growing
 * message — is O(n²) over message length: a long reply re-parses the
 * entire text on every token, burning main-thread time and janking the
 * UI.
 *
 * Coalesce the expensive DOM repaint to one pass per animation frame.
 * The text still accumulates on the model object (`lastAssistant.text`)
 * on every token, so the data is always current; only the paint is
 * batched. A final flush at message_end (see flushStreamDom) guarantees
 * the last tokens render before the row finalizes — message_end does
 * not otherwise re-render the text.
 */
let pendingStreamDom: { dom: LiveAssistantDom; text: string; thinking: string } | null = null;
let streamRafId: number | null = null;
let streamThrottleTimer: ReturnType<typeof setTimeout> | null = null;
let lastStreamPaintAt = 0;
const paintedStreamText = new WeakMap<HTMLElement, string>();
const STREAM_PAINT_INTERVAL_MS = 75; // ~13 updates/sec; final output still flushes immediately

function paintStreamDom(p: { dom: LiveAssistantDom; text: string; thinking: string }): void {
	lastStreamPaintAt = performance.now();
	// Capture pinning BEFORE the DOM mutation. The new tokens grow the
	// message — and thinking blocks grow fast: reasoning streams in
	// rapidly, and the very first thinking paint removes `hidden-thinking`
	// (`display: none`), adding the whole thinking container in one
	// frame. An after-mutation isAtBottom() check would then falsely
	// report "not at bottom" and silently kill autoscroll for the rest
	// of the turn (every later scrollToBottomIfPinned() would no-op).
	// Same capture-before/scroll-after pattern as appendNode and
	// finalizeToolCall in render.ts.
	const wasPinned = isAtBottom();
	if (paintedStreamText.get(p.dom.textPre) !== p.text) {
		setRichText(p.dom.textPre, p.text || " ");
		paintedStreamText.set(p.dom.textPre, p.text);
	}
	if (p.thinking) {
		p.dom.thinkingPre.textContent = p.thinking;
		p.dom.thinkingWrap.classList.remove("hidden-thinking");
	}
	p.dom.thinkingWrap.classList.toggle("display-hidden", !state.showThinking);
	p.dom.thinkingWrap.setAttribute("aria-hidden", String(!state.showThinking));
	const row = p.dom.textPre.closest<HTMLElement>(".row-assistant");
	if (row) {
		const hasText = Boolean(p.text.trim());
		const hasThinking = Boolean(state.showThinking && p.thinking.trim());
		const hidden = !hasText && !hasThinking;
		row.dataset.internalOnly = hasText ? "0" : "1";
		row.classList.toggle("display-hidden", hidden);
		row.setAttribute("aria-hidden", String(hidden));
	}
	if (wasPinned) scrollToBottom();
}

/** Schedule a streaming-token repaint, coalescing bursts and limiting the
 * expensive full Markdown parse/sanitize pass to roughly 13 times/sec. */
function scheduleStreamDom(dom: LiveAssistantDom, text: string, thinking: string): void {
	pendingStreamDom = { dom, text, thinking };
	if (streamRafId !== null || streamThrottleTimer !== null) return;
	const wait = Math.max(0, STREAM_PAINT_INTERVAL_MS - (performance.now() - lastStreamPaintAt));
	if (wait > 0) {
		streamThrottleTimer = setTimeout(() => {
			streamThrottleTimer = null;
			if (streamRafId !== null) return;
			streamRafId = requestAnimationFrame(() => {
				streamRafId = null;
				const p = pendingStreamDom;
				pendingStreamDom = null;
				if (p) paintStreamDom(p);
			});
		}, wait);
		return;
	}
	streamRafId = requestAnimationFrame(() => {
		streamRafId = null;
		const p = pendingStreamDom;
		pendingStreamDom = null;
		if (p) paintStreamDom(p);
	});
}

/** Flush any pending repaint synchronously. Called at message_end so the
 *  final tokens (which may have arrived after the last frame fired) are
 *  painted before the row is finalized or removed. */
function flushStreamDom(): void {
	if (streamThrottleTimer !== null) {
		clearTimeout(streamThrottleTimer);
		streamThrottleTimer = null;
	}
	if (streamRafId !== null) {
		cancelAnimationFrame(streamRafId);
		streamRafId = null;
	}
	const p = pendingStreamDom;
	pendingStreamDom = null;
	if (p) paintStreamDom(p);
}

/** Start measuring output throughput at the first visible model delta. */
function startTokenSpeed(): void {
	state.streamingTokenSpeed = {
		startedAt: null,
		estimatedCharacters: 0,
		reportedOutputTokens: null,
		finalTokensPerSecond: null,
		active: true,
	};
}

/** Record a text/thinking delta. Providers that expose incremental usage give
 * us an exact token numerator; otherwise the status bar deliberately labels
 * its character-based live value as an estimate. */
function recordTokenSpeed(delta: unknown, message: AssistantMessage | undefined): void {
	if (typeof delta !== "string" || delta.length === 0) return;
	const speed = state.streamingTokenSpeed;
	if (!speed) return;
	if (speed.startedAt === null) speed.startedAt = Date.now();
	speed.estimatedCharacters += delta.length;
	const output = message?.usage?.output;
	if (typeof output === "number" && Number.isFinite(output) && output > 0) {
		speed.reportedOutputTokens = output;
	}
}

/** Lock in the completed-message average using final provider usage where it
 * exists. Timing begins at the first streamed delta, so it measures decoding
 * speed rather than time-to-first-token. */
function finishTokenSpeed(message: AssistantMessage): void {
	const speed = state.streamingTokenSpeed;
	if (!speed) return;
	speed.active = false;
	const output = message.usage?.output;
	if (typeof output === "number" && Number.isFinite(output) && output > 0) {
		speed.reportedOutputTokens = output;
	}
	if (speed.startedAt === null) return;
	const tokens = speed.reportedOutputTokens ?? Math.ceil(speed.estimatedCharacters / 4);
	const elapsedSeconds = (Date.now() - speed.startedAt) / 1000;
	if (tokens > 0 && elapsedSeconds > 0) speed.finalTokensPerSecond = tokens / elapsedSeconds;
}

/** Keep provider failures in the transcript, not in a second composer popup. */
function appendModelError(errorMessage: string | undefined): void {
	const text = modelErrorNotice(errorMessage);
	const last = state.messages.at(-1);
	// Retry exhaustion can report the same failure again after message_end.
	if (last?.kind === "error" && last.text === text) return;
	const message = { kind: "error" as const, text };
	state.messages.push(message);
	appendNode(renderMessageNode(message));
}

function onEvent(event: Record<string, unknown>): void {
	// The server forwards raw `pi --mode rpc` events, which is a
	// superset of the bare `AgentEvent` union. Cast to a permissive
	// type for property access; the switch ignores unknown types.
	// biome-ignore lint/suspicious/noExplicitAny: pi RPC events are an undocumented superset of AgentEvent; permissive cast is intentional for property access, the switch ignores unknown types.
	const e = event as Record<string, any>;
	switch (e.type) {
		case "agent_start":
			// An overflow compaction can immediately retry the interrupted run.
			// The new agent run is the authoritative end of the cleanup state.
			state.compaction = null;
			state.streamingTokenSpeed = null;
			state.streamingStartedAt = Date.now();
			setStreaming(true);
			break;

		case "agent_end":
			// Flush any final pending repaint before tearing down streaming UI.
			flushStreamDom();
			// Pi may move straight from this low-level run into compaction. Keep
			// the Stop control and elapsed working state alive if that event has
			// already arrived, rather than briefly presenting the chat as idle.
			if (!state.compaction) {
				setStreaming(false);
				state.streamingStartedAt = null;
			}
			state.retry = null;
			// No local save — the server's `pi` child auto-persists
			// every event to its JSONL session file as it happens.
			// A steer stranded in pi's queue when the agent went idle
			// (it finished before draining the steer) can't be delivered
			// until the next run — recover now.
			recoverStrandedSteer();
			// The run just finished — refresh the context-window fill meter
			// so the user can see how close they are to needing a /compact.
			// Fired once per complete run (not per intermediate message_end),
			// which is the cadence that actually matters and avoids a request
			// storm in a tool-heavy multi-turn run.
			getSessionStatsHook();
			// Voice mode: ask pi-voice-reply for the Long spoken variant of the
			// reply that just finished; the voice-reply handler plays it on arrival.
			if (!state.isStreaming) autoVoiceReply(voiceableReplyStamp(e.messages));
			break;

		case "turn_start":
			// Flush any repaint still pending from the prior turn before we
			// drop the live-assistant references — otherwise the pending
			// rAF would later paint into a detached/old node.
			flushStreamDom();
			// Reset per-turn state. The assistant block for the next message
			// gets created on the first message_start.
			lastAssistant = null;
			lastAssistantDom = null;
			state.lastAssistantSeq = null;
			// Don't reset spoken here — spoken is per-message, not per-turn.
			break;

		case "turn_end":
			// Tools results come in here. We don't render toolResult messages
			// inline (they were already rendered as the tool call block);
			// the tool_execution_end below is what shows the result.
			break;

		case "message_start":
			// Every message_start corresponds to one JSONL `type:"message"`
			// line (user/assistant/toolResult). Bump the live ordinal so the
			// fork button on each block reports how many messages a fork
			// from here would copy.
			if (
				e.message.role === "user" ||
				e.message.role === "assistant" ||
				e.message.role === "toolResult"
			) {
				liveMessageSeq++;
			}
			if (e.message.role === "assistant") {
				// New assistant message — create a fresh block and start its
				// output-speed meter when its first text/thinking delta arrives.
				startTokenSpeed();
				// Fresh delta accumulators for this message (see message_update).
				streamText = "";
				streamThinking = "";
				lastAssistant = {
					kind: "assistant",
					text: "",
					thinking: "",
					seq: liveMessageSeq,
					ts: e.message.timestamp,
				};
				state.messages.push(lastAssistant);
				// Mirror the ordinal into state so the live fork button (rendered
				// via appendAssistantPlaceholder) can read it without a
				// back-reference into the messages array.
				state.lastAssistantSeq = liveMessageSeq;
				lastAssistantDom = appendAssistantPlaceholder(lastAssistant);
			} else if (e.message.role === "custom") {
				// Custom message from an extension. The pi-voice-reply
				// extension emits customType:"voice-reply" carrying ONE
				// spoken variant (long|medium|short) — generated on demand
				// by the matching LongTTS/MedTTS/ShortTTS button. The buttons
				// are always present on every assistant row, so here we only
				// need to: (1) MERGE the arriving variant onto the last
				// assistant message (without clearing the others), (2) refresh
				// its read-along box, and (3) auto-play the requested variant.
				// Its content grows the context, so count it (pi's estimator does too).
				noteContextMessage(e.message);
				refreshStatus();
				if (e.message.customType === "acb-relay") {
					showRelayContext(e.message);
				} else if (e.message.customType === "voice-reply") {
					const details =
						(
							e.message as {
								details?: { long?: string; medium?: string; short?: string; match?: string };
							}
						).details ?? {};
					// Which reply is this variant about? The extension voices the
					// message a --match hint names (the row whose button was pressed)
					// and echoes the hint back; without one (Voice mode, or an
					// older extension) it is the newest reply, as before.
					const hint = typeof details.match === "string" ? details.match : "";
					// Merge only the variant(s) this message carries, so
					// per-button /voice-last calls accumulate onto one
					// assistant message without wiping a previously-generated
					// variant. The already-rendered buttons read these lazily.
					let updated = false;
					let target: (typeof state.messages)[number] | null = null;
					for (let j = state.messages.length - 1; j >= 0; j--) {
						const prev = state.messages[j];
						if (prev.kind !== "assistant") continue;
						// Skip newer replies when a hint points at an older one; the
						// first match (or the first assistant without a hint) wins.
						if (hint && !matchesVoiceHint(prev.text, hint)) continue;
						if (details.long !== undefined) prev.voiceLong = details.long;
						if (details.medium !== undefined) prev.voiceMedium = details.medium;
						if (details.short !== undefined) prev.voiceShort = details.short;
						target = prev;
						updated = true;
						break;
					}
					if (target && updated) {
						// Refresh THAT message's read-along box. The registered box
						// wins: `lastAssistantDom` is only cleared by turn_start, and a
						// voice-reply arrives without one, so it can still point at a
						// NEWER row than the variant belongs to — preferring it would
						// put the text under the wrong reply (which is how this bug
						// looked). The hint lookup then covers a box rendered from a
						// different message object, and the last row is the last resort.
						const box =
							voiceBoxForMessage(target) ??
							(hint ? voiceBoxForHint(hint) : null) ??
							lastAssistantVoiceBox();
						if (box) updateVoiceTextBox(box, target);
					}
					// Auto-play only the reply that answers the outstanding request (a
					// pressed button, or voice mode's automatic Long): one press, one
					// play. A request the user cancelled, a stale reply, or voice mode
					// turned off meanwhile finds nothing pending, so it is kept above
					// but stays silent.
					const text = pendingReplyText(
						{ variant: state.pendingVoiceVariant, hint: state.pendingVoiceHint },
						details,
					);
					if (text && updated) {
						const btn = state.pendingVoiceBtn;
						state.pendingVoiceVariant = null;
						state.pendingVoiceHint = null;
						state.pendingVoiceBtn = null;
						// toggleSpeak drives the pressing button's label (spin → ⏹) so it
						// stays stoppable; voice mode has no button.
						if (!isVoiceTestOpen()) {
							if (btn) toggleSpeak(text, btn);
							else speakText(text);
						}
					} else if (text) {
						resetPendingVoice();
					}
				} else if (e.message.customType === "claude-prompt") {
					// A prompt the claude-delegate extension routed to Claude Code.
					// In sticky mode the composer already painted it optimistically
					// (pi never echoes a user message for it), so tag that bubble;
					// a /cc command painted nothing, so add the bubble now.
					const promptMsg = e.message as {
						content?: unknown;
						timestamp?: number;
						details?: { target?: string };
					};
					const content = typeof promptMsg.content === "string" ? promptMsg.content : "";
					const via = promptMsg.details?.target ?? "Claude Code";
					const last = state.messages[state.messages.length - 1];
					if (
						last?.kind === "user" &&
						last.seq === undefined &&
						last.via === undefined &&
						last.text === content
					) {
						last.via = via;
						const rows = $("#messages").querySelectorAll(".row-user");
						rows[rows.length - 1]?.replaceWith(renderMessageNode(last));
					} else {
						const prompt = { kind: "user" as const, text: content, ts: promptMsg.timestamp, via };
						state.messages.push(prompt);
						appendNode(renderMessageNode(prompt));
					}
				} else if (e.message.customType === "acb-voice-test") {
					const voice = e.message as { content?: unknown; timestamp?: number };
					if (typeof voice.content === "string" && voice.content) {
						const note = { kind: "note" as const, text: voice.content, ts: voice.timestamp };
						state.messages.push(note);
						appendNode(renderMessageNode(note));
					}
				} else if (e.message.customType === "note") {
					// Extension-emitted display note (e.g. /imggen's model-free
					// image result). Pure render — markdown content shown as its
					// own row. No LLM turn is involved (the command emitted this
					// with display:true and no triggerTurn).
					const content =
						typeof (e.message as { content?: unknown }).content === "string"
							? ((e.message as { content?: string }).content ?? "")
							: "";
					const noteMsg = e.message as { timestamp?: number; details?: { source?: string } };
					if (noteMsg.details?.source === "claude-delegate") {
						// A /cc reply. The extension saves it to the session as an
						// assistant message (one ordinal) without a message event, so
						// paint it as one: the same voice and answer action bars as
						// a pi reply, and a fork ordinal that matches the transcript.
						liveMessageSeq++;
						const reply: PersistedMessage = {
							kind: "assistant",
							text: content,
							thinking: "",
							seq: liveMessageSeq,
							ts: noteMsg.timestamp,
						};
						state.messages.push(reply);
						state.lastAssistantSeq = liveMessageSeq;
						appendNode(renderMessageNode(reply), { pin: true });
						// A /cc run bypasses pi, so no agent_end follows: voice the
						// reply here, but not the "Stopped" notices.
						if (!/^[⏹⏱⚠]/.test(content)) autoVoiceReply(noteMsg.timestamp ?? liveMessageSeq);
					} else {
						const note = projectDisplayNote({ ...noteMsg, content }, liveMessageSeq);
						state.messages.push(note);
						if (note.kind === "assistant") {
							state.lastAssistantSeq = note.seq ?? null;
						}
						appendNode(renderMessageNode(note));
					}
				}
			} else if (e.message.role === "user") {
				// User message echoed by the server (we already showed it
				// optimistically at send time). Stamp the matching block now
				// that we know its JSONL ordinal.
				const userText = extractText(e.message.content);
				if (state.sessionId && relaySessions.has(state.sessionId))
					paintRelayDisplay(
						userMessageDisplay(state.messages, userText, liveMessageSeq, e.message.timestamp),
					);
				else stampLastUserBlock(liveMessageSeq);
				if (state.title === "New chat" || !state.title) {
					const fallback = userText
						.trim()
						.split(/[.\n!?]/)[0]
						.slice(0, 50);
					if (fallback) {
						state.title = fallback;
						$<HTMLSpanElement>("#title").textContent = state.title;
					}
				}
				noteContextMessage(e.message);
				refreshStatus();
			} else if (e.message.role === "toolResult") {
				// Tool result from a tool the model called. Render as a tool
				// block in our transcript.
				const tr = e.message as ToolResultMessage;
				// Tick the context-fill estimate: tool results are what grow
				// the context between assistant turns in an agentic run.
				noteContextMessage(tr);
				refreshStatus();
				const text = tr.content
					.filter((c) => c.type === "text")
					.map((c) => (c as TextContent).text)
					.join("");
				// Tool failures belong inline, not in the composer's notices.
				finishTool(tr.toolCallId, tr.toolName, text, tr.isError);
			}
			break;

		case "message_update": {
			const m = e.message as AssistantMessage | undefined;
			const update = e.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
			if (update?.type === "text_delta" || update?.type === "thinking_delta") {
				recordTokenSpeed(update.delta, m);
			}
			// pi 0.85+ emits `message_update` as deltas ONLY: the cumulative
			// `message.content` is empty until message_end. Accumulate the
			// streamed deltas ourselves so thinking/text paint live. When a
			// cumulative message IS populated (older providers), it wins and
			// resyncs the accumulators.
			if (update?.type === "text_delta" && typeof update.delta === "string") {
				streamText += update.delta;
			} else if (update?.type === "thinking_delta" && typeof update.delta === "string") {
				streamThinking += update.delta;
			}
			// Reconstruct the assistant text from content blocks (when present).
			let text = "";
			let thinking = "";
			for (const block of m?.content ?? []) {
				if (block.type === "text") text += (block as TextContent).text;
				else if (block.type === "thinking") thinking += (block as ThinkingContent).thinking;
			}
			if (text) streamText = text;
			else text = streamText;
			if (thinking) streamThinking = thinking;
			else thinking = streamThinking;
			if (lastAssistant && lastAssistant.kind === "assistant") {
				lastAssistant.text = text;
				lastAssistant.thinking = thinking;
			}
			if (lastAssistantDom) {
				// Coalesce the expensive markdown repaint to one per frame
				// (see scheduleStreamDom). The model object above is always
				// current regardless of when the paint lands.
				scheduleStreamDom(lastAssistantDom, text, thinking);
			}
			// Cost is added once, at message_end: usage while streaming may be
			// cumulative, so adding it here would double count.
			// Don't repaint the status bar for every token. The model, thinking
			// level and context fill are unchanged during a message, while
			// replacing the status DOM on each update needlessly forces Android
			// to reflow the focused composer/status area. The streaming timer is
			// updated by the dedicated one-second tick, and the final usage/cost
			// is refreshed at message_end.
			// Don't yank the user back to the bottom on every token — if they've
			// scrolled up to re-read, leave them there. The actual scroll is
			// performed in paintStreamDom (inside the rAF repaint) using the
			// captured pinning state, because the DOM mutation happens there —
			// scrolling here would be one frame behind the content and let a
			// fast-growing thinking block slip past the isAtBottom() slack,
			// silently disabling autoscroll for the rest of the turn.
			break;
		}

		case "queue_update": {
			// pi reports the current steering/follow-up queue. We use the
			// steering array to flip our queued steer bubbles to
			// "delivered" as the agent consumes them.
			const steering = Array.isArray(e.steering) ? (e.steering as unknown[]) : [];
			// Pi emits this snapshot before acknowledging a steer. Wait until
			// its optimistic bubble is committed, otherwise it is painted twice.
			if (pendingSend) {
				deferredSteering = steering;
				break;
			}
			reconcileSteerQueue(steering);
			// If a steer lands while the agent is already idle (the race:
			// isStreaming was true when we sent, but the agent finished
			// before the steer reached pi), pi will never drain it on its
			// own — recover.
			if (!state.isStreaming && steering.length > 0) recoverStrandedSteer();
			break;
		}

		case "message_end": {
			if (e.message?.customType === "acb-relay") showRelayContext(e.message);
			// Flush any streaming repaint still pending from the last tokens
			// (message_update coalesces to rAF) so the final text is painted
			// before this case finalizes or removes the row.
			flushStreamDom();
			const m = e.message as AssistantMessage;
			if (m.role === "assistant") finishTokenSpeed(m);
			// Suppress the blank spurious assistant message that the
			// pi-voice-reply extension's sendMessage triggers (see the
			// extension's spurious-turn handling). The extension blanks
			// the content; we drop the empty block so the user never
			// sees a stray empty bubble after the voice-reply buttons.
			//
			// ALSO suppress empty assistant messages whose stopReason is
			// "error" — these happen when the provider returns an error
			// (overloaded, context too long, rate limit), whether or not
			// pi then retries. Without this, each failed attempt renders as
			// a frozen "streaming" row with a spinner and no text, which
			// looks like the agent is stuck. Surface a visible error
			// instead so it's clear what happened.
			// Authoritative final text from the message_end payload. An
			// extension suppressing a spurious turn (pi-voice-reply) can blank
			// the final content to "" AFTER tokens have streamed to the client,
			// so a row may be "empty" even when lastAssistant.text (accumulated
			// from message_update) is non-empty. Treat either as removable so
			// no frozen bubble lingers.
			//
			// A turn that has no visible text can still contain thinking or
			// tool-call context. The renderer hides the assistant shell when
			// all of that internal detail is hidden, but we retain the raw
			// message in state so changing the preference can reveal it
			// immediately. Only genuinely empty assistant messages are
			// removed here (spurious extension turns / provider errors).
			let finalText = "";
			let finalThinking = "";
			let hasToolCall = false;
			if (m.role === "assistant") {
				for (const block of m.content) {
					if (block.type === "text") finalText += (block as TextContent).text;
					else if (block.type === "thinking") finalThinking += (block as ThinkingContent).thinking;
					else if (block.type === "toolCall") hasToolCall = true;
				}
			}
			if (
				m.role === "assistant" &&
				(finalText || finalThinking) &&
				lastAssistant?.kind === "assistant" &&
				lastAssistantDom
			) {
				lastAssistant.text = finalText;
				lastAssistant.thinking = finalThinking;
				paintStreamDom({ dom: lastAssistantDom, text: finalText, thinking: finalThinking });
			}
			const isModelError =
				m.role === "assistant" && (m as { stopReason?: string }).stopReason === "error";
			const hasRawText =
				(lastAssistant?.kind === "assistant" && lastAssistant.text.trim().length > 0) ||
				finalText.trim().length > 0;
			const hasRawThinking =
				(lastAssistant?.kind === "assistant" && lastAssistant.thinking.trim().length > 0) ||
				finalThinking.trim().length > 0;
			if (
				m.role === "assistant" &&
				lastAssistant &&
				lastAssistant.kind === "assistant" &&
				!hasRawText &&
				!hasRawThinking &&
				!hasToolCall &&
				lastAssistantDom
			) {
				if (isModelError) {
					// Replace the frozen empty row with an inline error.
					removeLiveAssistantRow(lastAssistantDom);
					state.messages.pop();
					appendModelError((m as { errorMessage?: string }).errorMessage);
				} else {
					removeLiveAssistantRow(lastAssistantDom);
					state.messages.pop();
				}
				lastAssistant = null;
				lastAssistantDom = null;
				refreshStatus();
				break;
			}
			if (m.usage) {
				state.costTotal.input += m.usage.input;
				state.costTotal.output += m.usage.output;
				state.costTotal.cacheRead += m.usage.cacheRead;
				state.costTotal.cacheWrite += m.usage.cacheWrite;
				state.costTotal.cost += m.usage.cost?.total ?? 0;
			}
			// Tick the context-fill estimate from this message's usage (the
			// refreshStatus() at the end of this case repaints it). pi's
			// ground truth from getSessionStats overwrites it at agent_end.
			if (m.role === "assistant") noteAssistantMessageEnd(m);
			if (lastAssistantDom) {
				lastAssistantDom.textPre.classList.remove("streaming");
				// If the model never emitted any thinking content, remove
				// the stray toggle so the message doesn't show a useless
				// "▸ thinking" header.
				if (!lastAssistantDom.thinkingPre.textContent?.trim()) {
					lastAssistantDom.thinkingWrap.remove();
				}
			}
			// A failed response may contain partial text or thinking. Keep it,
			// but still show why the response ended.
			if (isModelError) appendModelError((m as { errorMessage?: string }).errorMessage);
			refreshStatus();
			break;
		}

		case "tool_execution_start":
			startTool(e.toolCallId, e.toolName, e.args);
			break;

		case "tool_execution_update":
			// We don't render partial tool results; just keep the pending state.
			break;

		case "tool_execution_end":
			// The actual result text comes in via the subsequent message_start
			// for the toolResult. Nothing to do here; finalizeToolCall is
			// called from there.
			break;

		case "compaction_start": {
			// Raw pi transport event: compaction is agent-owned, while the
			// browser only makes the otherwise-silent cleanup visibly active.
			const reason =
				e.reason === "manual" || e.reason === "overflow" || e.reason === "threshold"
					? e.reason
					: "threshold";
			state.compaction = { reason, startedAt: Date.now() };
			state.streamingStartedAt = state.compaction.startedAt;
			setStreaming(true);
			break;
		}

		case "compaction_end": {
			const failed = typeof e.errorMessage === "string" ? e.errorMessage : null;
			const result = (e.result ?? null) as {
				tokensBefore?: number;
				estimatedTokensAfter?: number;
			} | null;
			state.compaction = null;
			// The local per-message estimate's base is now pre-compaction —
			// drop it so pi's seed below holds until the next valid assistant
			// usage re-bases it (mirrors pi's own post-compaction distrust).
			resetContextEstimate();
			if (!e.willRetry) {
				setStreaming(false);
				state.streamingStartedAt = null;
			} else {
				refreshStatus();
			}
			if (failed) {
				showToast(failed, "warning");
			} else if (result) {
				// Durable scrollback trace of the compaction (status bar only
				// shows it while running): reason + before→after size.
				appendCompactionChip(
					String(e.reason ?? "threshold"),
					typeof result.tokensBefore === "number" ? result.tokensBefore : null,
					typeof result.estimatedTokensAfter === "number" ? result.estimatedTokensAfter : null,
					e.willRetry === true,
				);
				// Seed the meter from pi's own estimate so the pill doesn't sit
				// at "? tok" until the next reply settles exact usage.
				const est = result.estimatedTokensAfter;
				if (typeof est === "number") {
					const seeded = seedPostCompactionEstimate(est, state.contextUsage?.contextWindow);
					if (seeded) {
						state.contextUsage = seeded;
						refreshStatus();
					}
				}
			}
			// A completed compaction invalidates pi's last usage snapshot. Ask
			// for the fresh post-cleanup meter as soon as it is available.
			getSessionStatsHook();
			break;
		}

		case "auto_retry_start": {
			// pi hit a recoverable error (transient model/transport fault)
			// and is backing off before the next attempt — the SAME event
			// the CLI renders as "Retrying (1/3) in 8s… (interrupt to
			// cancel)". Surface it so a retrying agent is visibly working,
			// not frozen, and so the reason (errorMessage) is shown —
			// previously these events arrived and were silently dropped,
			// which is why a mid-retry agent looked indistinguishable from
			// a hang.
			state.retry = {
				attempt: Number(e.attempt) || 0,
				maxAttempts: Number(e.maxAttempts) || 0,
				remainingMs: Number(e.delayMs) || 0,
				errorMessage: String(e.errorMessage ?? "Unknown error"),
			};
			refreshStatus();
			break;
		}

		case "auto_retry_end":
			if (e.success === false && typeof e.finalError === "string") {
				appendModelError(e.finalError);
			}
			// Retry resolved (either the next attempt succeeded, failed out,
			// or the user cancelled via abortRetry). Clear the banner.
			state.retry = null;
			refreshStatus();
			break;

		case "extension_ui_request": {
			// Extension UI relay: pi extensions ask the user questions via
			// ctx.ui.select()/confirm()/input(). The event is forwarded by
			// the server verbatim; we render the dialog in the browser and
			// send the answer back via extensionUiResponse.
			//
			// `notify` is fire-and-forget (no response expected) — handled
			// inline here. Dialog methods (select/confirm/input) are handled
			// by the extension-ui module, which calls the responder.
			if (e.method === "setStatus" && e.statusKey === "claude-activity") {
				// Live step from a /cc run (claude-delegate extension): painted
				// with the same thinking block and tool cards as any other model.
				// Ephemeral, so it never joins the status labels; the extension
				// also saves each step to the session for reloads.
				if (typeof e.statusText === "string") handleClaudeActivity(e.statusText);
			} else if (e.method === "setStatus" && typeof e.statusKey === "string") {
				if (typeof e.statusText === "string") {
					state.extensionStatusLabels[e.statusKey] = e.statusText;
				} else {
					delete state.extensionStatusLabels[e.statusKey];
				}
				refreshStatus();
				if (e.statusKey === "claude-progress") syncStopButton();
			} else if (e.method === "notify" && typeof e.message === "string") {
				const notifyType =
					e.notifyType === "error" ? "error" : e.notifyType === "warning" ? "warning" : "info";
				// pi-voice-reply reports a failed /voice-last only through notify.
				if (state.pendingVoiceVariant && isVoiceFailureNotice(e.message)) resetPendingVoice();
				showToast(e.message, notifyType);
				// Capture the image-model label from the pi-venice-image extension's
				// notify so the Settings row reflects the current model. The
				// extension owns the state; this is a display-only mirror.
				// (\S+) = stop at first whitespace, so we capture just the model id
				// even when the notify appends extra context (e.g. pi-local-image's
				// "... — CLI prepared, GPU prepared").
				const imgMatch = e.message.match(/image model set to (\S+)/i);
				const vidMatch = e.message.match(/video model set to (\S+)/i);
				if (imgMatch) {
					state.currentImageModelLabel = imgMatch[1];
					refreshStatus();
				} else if (vidMatch) {
					state.currentVideoModelLabel = vidMatch[1];
					refreshStatus();
				} else if (/video model reset to default/i.test(e.message)) {
					state.currentVideoModelLabel = null;
					refreshStatus();
				} else if (/reset to default/i.test(e.message)) {
					state.currentImageModelLabel = null;
					refreshStatus();
				}
			} else if (extensionUiResponder) {
				handleExtensionUiRequest(
					{
						id: String(e.id),
						method: String(e.method),
						title: e.title as string | undefined,
						options: e.options as string[] | undefined,
						message: e.message as string | undefined,
						placeholder: e.placeholder as string | undefined,
					},
					extensionUiResponder,
				);
			}
			break;
		}

		case "modelState": {
			// Server confirms a setModel/setThinking round-trip. Adopt
			// the server's view of the current model+thinking (which is
			// whatever pi is actually using — NOT the user's last click
			// if that click was rejected by pi). This is the only path
			// the client has to learn the truth without a page refresh;
			// `ready` only fires on attach/reattach.
			if (typeof e.provider === "string") state.currentProvider = e.provider;
			if (typeof e.modelId === "string") state.currentModelId = e.modelId;
			refreshCurrentModelLabel();
			// Narrow at runtime — ThinkingLevel is a string union, and the
			// wire format is just a string. Avoid an unsafe cast.
			if (
				typeof e.thinkingLevel === "string" &&
				(THINKING_LEVELS as readonly string[]).includes(e.thinkingLevel)
			) {
				state.currentThinking = e.thinkingLevel as typeof state.currentThinking;
			}
			// Clear the pending marker — the server has answered.
			state.pendingModelSet = null;
			refreshStatus();
			// Different models have different context windows — re-fetch the
			// context usage so the percent (and the meter) reflects the NEW
			// model's limit rather than the old one's. Without this, switching
			// e.g. from a 1M-token model to a 256k one would leave the meter
			// showing a stale, far-too-low fill.
			getSessionStatsHook();
			break;
		}
	}
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/**
 * A display-only snapshot makes a hard refresh paint the sidebar immediately.
 * The server remains authoritative and refreshes this in the background; no
 * transcript or editable state is kept in the browser.
 */
const SIDEBAR_CACHE_KEY = "acb-sidebar-summaries-v1";
type SidebarCache = { sessions: SessionSummary[]; projects: ProjectSummary[] };
let sidebarSessionsForCache: SessionSummary[] = [];

/** Keep the header title aligned with the server-owned session summary.
 * Resumed/direct-link sessions do not pass through the optimistic first-send
 * title path, so without this they remain labelled "New chat" forever. */
function syncCurrentSessionTitle(sessions: SessionSummary[]): void {
	if (!state.sessionId) return;
	const current = sessions.find((session) => session.id === state.sessionId);
	if (!current) return;
	state.title = current.title.trim() || "New chat";
	state.sessionCwd = current.cwd;
	const title = document.querySelector<HTMLSpanElement>("#title");
	if (title) title.textContent = state.title;
}

function readSidebarCache(): SidebarCache | null {
	try {
		const value = JSON.parse(
			localStorage.getItem(SIDEBAR_CACHE_KEY) ?? "null",
		) as Partial<SidebarCache> | null;
		if (!value || !Array.isArray(value.sessions) || !Array.isArray(value.projects)) return null;
		if (
			!value.sessions.every(
				(s) =>
					typeof s?.id === "string" &&
					typeof s.cwd === "string" &&
					typeof s.createdAt === "string" &&
					typeof s.modifiedAt === "string" &&
					typeof s.title === "string" &&
					typeof s.messageCount === "number",
			) ||
			!value.projects.every(
				(p) =>
					typeof p?.id === "string" &&
					typeof p.name === "string" &&
					typeof p.icon === "string" &&
					typeof p.cwd === "string",
			)
		) {
			return null;
		}
		return { sessions: value.sessions, projects: value.projects };
	} catch {
		return null;
	}
}

function saveSidebarCache(): void {
	if (state.projects.length === 0) return;
	try {
		localStorage.setItem(
			SIDEBAR_CACHE_KEY,
			JSON.stringify({ sessions: sidebarSessionsForCache, projects: state.projects }),
		);
	} catch {
		// Storage can be disabled/full; the live server response still renders.
	}
}

async function boot(): Promise<void> {
	applyDeviceDisplayPrefs();
	applyTheme(state.theme);
	watchSystemTheme(() => state.theme);
	const cachedSidebar = readSidebarCache();
	// These display-only requests must never delay the chat handshake. On a
	// cold server /api/models may be waiting for its one-shot pi probe, while
	// the actual session child can already be starting in parallel.
	const metadataPromise = Promise.all([getHealth(), getModels()]);

	// A cached Global project tells us the model a brand-new tab will use.
	// Paint it immediately rather than showing "(no model)" until pi's
	// get_state reply arrives. The server remains authoritative and corrects
	// this provisional value in the first ready frame.
	if (cachedSidebar) state.projects = cachedSidebar.projects;
	const cachedDefault = defaultModelForNewChats();
	if (cachedDefault) {
		state.currentModelId = cachedDefault.id;
		state.currentProvider = cachedDefault.provider;
		if (cachedDefault.thinking) state.currentThinking = cachedDefault.thinking;
	} else {
		// This is the same new-chat fallback sent in the init handshake below.
		state.currentModelId = "glm-5.2";
		state.currentProvider = "zai";
	}
	refreshCurrentModelLabel();

	// Shareable-session links: if the URL names a session (`/s/<id>`),
	// resolve it BEFORE opening the WS so the first `init` resumes it.
	// Validate existence first — a stale link (session deleted, or shared
	// from another machine/project) starts a fresh chat instead of handing
	// `pi` a missing session id. This is pure client-side routing: the
	// server already resumes by id; we're only choosing what to ask for.
	// A `/fork/<id>/<n>` URL (a fork button opened in a new window) boots a
	// fresh chat and forks into it on the first `ready`, below.
	let pendingFork = readForkFromUrl();
	const urlSessionId = readSessionIdFromUrl();
	// A `/?ask=` link becomes the new chat's draft; onReady's draft restore
	// moves it into the composer and the session URL replaces the query.
	const ask = readAskFromUrl();
	if (ask) persistDraft(ask);
	if (urlSessionId) {
		const exists = await sessionExists(urlSessionId);
		if (exists) {
			state.sessionId = urlSessionId;
			setNoticeSession(urlSessionId);
			applySessionPrefs();
			syncDisplayPreferences();
		} else {
			writeSessionIdToUrl(null); // stale link — drop it, start fresh
		}
	}

	// Build the WS client FIRST so the shell-handler closures below
	// capture a real `ChatClient` instead of a module-level `let` that
	// happens to be `undefined` at registration time. (Old code
	// declared `let chatClient` at module scope and registered the
	// shell handlers before `createChatClient()` ran — the closures
	// would have crashed if any handler fired during boot.)
	const chatClient = createChatClient();
	let mainReady = false;
	const viewingRelay = () => Boolean(state.sessionId && relaySessions.has(state.sessionId));
	const beginSessionSwitch = (target: string | null, deleteAfter?: string): boolean => {
		if (sessionSwitch || pendingSend || sessionMoving) return false;
		if (!mainReady || state.connectionStatus !== "open") {
			showNotice(
				"Chat is still connecting. Wait for it to reconnect before switching.",
				"warning",
				{
					key: "switch-connection",
				},
			);
			return false;
		}
		if (isUploadInProgress()) {
			showNotice("Wait for the upload to finish before switching chats.", "warning", {
				key: "upload-pending",
				resolved: () => !isUploadInProgress(),
			});
			return false;
		}
		if (isVoiceInputBusy()) {
			showNotice("Finish the recording or transcription before switching chats.", "warning", {
				key: "switch-voice",
				resolved: () => !isVoiceInputBusy(),
			});
			return false;
		}
		clearNotice("switch-connection");
		persistDraft($<HTMLTextAreaElement>("#input").value);
		setSessionSwitch({ target, deleteAfter });
		return true;
	};
	const requestNewSession = (projectId?: string, preservePrevious = false) => {
		const relay = viewingRelay();
		if (relay) endRelayVoice();
		chatClient.newSession(projectId, preservePrevious || relay);
	};
	const newChatView = (projectId?: string) => {
		if (beginSessionSwitch(null)) requestNewSession(projectId);
	};
	const resumeChatView = (sessionId: string) => {
		if (sessionId === state.sessionId || !beginSessionSwitch(sessionId)) return;
		const preserve = viewingRelay();
		if (preserve) endRelayVoice();
		chatClient.resumeSession(sessionId, preserve);
	};

	const openQuickSwitcherHandler = (initialQuery = "") => {
		openQuickSwitcher(
			{
				sessions: sidebarSessionsForCache,
				commands: getCommandPaletteEntries(),
				onResumeSession: (sessionId) => resumeChatView(sessionId),
				onNewChat: () => newChatView(),
				onToggleSidebar: () => toggleSidebar(),
				onOpenSettings: openOverflowMenu,
				onFindInChat: () => openChatFind(),
				onOpenThemePicker: openThemePicker,
				onOpenCompact: openCompactDialog,
				onOpenPinnedModels: openPinnedModelPicker,
				onOpenAllModels: openModelPicker,
				onSelectModel: (id, provider) => selectModel({ id, provider }),
				onRunSlash: (commandName, needsArgument) => {
					const input = $<HTMLTextAreaElement>("#input");
					if (needsArgument) {
						input.value = `/${commandName} `;
						syncInputWritingAttrs(input);
						autoSize();
						input.focus();
						input.setSelectionRange(input.value.length, input.value.length);
						return;
					}
					if (isKnownSlash(`/${commandName}`)) {
						handleSlash(commandName);
					} else {
						services.sendSlashCommand?.(`/${commandName}`);
					}
				},
			},
			initialQuery,
		);
	};

	// Register cross-module handlers BEFORE renderShell so the UI
	// buttons can find them. Once renderShell runs, the handlers
	// can't be re-registered without throwing.
	const shellHandlers: ShellHandlers = {
		handleSend,
		persistDraft,
		historyBack,
		historyForward,
		showSlashMenu,
		handleSlashMenuKeydown,
		handleSlash,
		openModelPicker,
		openPinnedModelPicker,
		openThinkPicker,
		openOverflowMenu,
		openCompactDialog,
		handleVoiceRecord,
		cancelVoiceRecord,
		toggleVoiceAutoStop,
		stopAllVoice,
		pauseVoice,
		resumeVoice,
		handleFileAttach,
		handlePaste,
		handleDrop,
		abort: () => {
			// Mirror the CLI: while a retry backoff is counting down,
			// Stop cancels the retry (the CLI binds the same key to
			// "interrupt to cancel" during a retry). Otherwise Stop
			// aborts the whole run.
			if (state.retry) chatClient.abortRetry();
			else stopRun();
		},
		abortRetry: () => chatClient.abortRetry(),
		setSessionPinned: (sessionId, pinned) => chatClient.setSessionPinned(sessionId, pinned),
		renameSessionById: (sessionId, name) => chatClient.renameSessionById(sessionId, name),
		deleteSession: (sessionId) => {
			// Tell the server to unlink the JSONL. If the deleted session is
			// the one we're currently viewing, swap to a brand-new chat so
			// the message area doesn't linger on a now-deleted conversation
			// and so the live pi child doesn't re-create the file by writing
			// its next event. The server's broadcastSessions refresh will
			// drop the row from every sidebar.
			const wasActive = sessionId === state.sessionId;
			if (wasActive) {
				// Keep the original child and transcript until the replacement is
				// ready; a failed switch must not delete the current chat.
				if (beginSessionSwitch(null, sessionId)) requestNewSession(undefined, true);
			} else chatClient.deleteSession(sessionId);
		},
		moveSession: (sessionId, projectId) => chatClient.moveSession(sessionId, projectId),
		newGlobalSession: () => newChatView(),
		toggleVoiceMode: () => {
			state.voiceMode = nextVoiceMode(state.voiceMode);
			saveSessionPrefs();
			syncDisplayPreferences();
			showToast(VOICE_MODE_DESCRIPTIONS[state.voiceMode]);
		},
		newSessionInProject: (projectId) => {
			if (confirm("Start a new chat in this project?")) newChatView(projectId);
		},
		createProject: (input) => chatClient.createProject(input),
		updateProject: (input) => chatClient.updateProject(input),
		deleteProject: (id) => chatClient.deleteProject(id),
		reorderProjects: (order) => chatClient.reorderProjects(order),
	};
	registerShellHandlers(shellHandlers);

	renderShell();
	restoreSavedDraft();

	// Voice mode, theme, and Enter-to-send are device-wide, so another tab can
	// flip them while this one sits open. `storage` fires only in OTHER tabs.
	window.addEventListener("storage", (e) => {
		if (e.key !== DISPLAY_DEFAULTS_KEY) return;
		reloadDisplayPrefs();
		syncDisplayPreferences();
	});
	// Paint the previous display-only sidebar snapshot before pi finishes
	// starting. The authoritative WS response below replaces it shortly after.
	if (cachedSidebar) {
		sidebarSessionsForCache = cachedSidebar.sessions;
		syncCurrentSessionTitle(cachedSidebar.sessions);
		renderSidebarSessions(cachedSidebar.sessions);
	}

	// Global keyboard shortcuts:
	//   Ctrl/⌘+K  — quick switcher (chats, models, actions, /commands)
	//   Ctrl/⌘+F  — find in current chat
	//   Ctrl/⌘+B  — toggle sidebar
	//   Alt+↑     — jump to previous user message
	//   Esc       — close find bar, or stop streaming when no modal/palette is open
	document.addEventListener("keydown", (e) => {
		if ((e.ctrlKey || e.metaKey) && !e.altKey) {
			const lower = e.key.toLowerCase();
			if (lower === "k") {
				e.preventDefault();
				openQuickSwitcherHandler();
				return;
			}
			if (lower === "f" && !document.querySelector(".modal-overlay")) {
				e.preventDefault();
				openChatFind();
				return;
			}
			if (lower === "b") {
				e.preventDefault();
				toggleSidebar();
				return;
			}
		}
		if (e.altKey && (e.key === "ArrowUp" || e.key === "Up")) {
			e.preventDefault();
			jumpToPrevUserMessage();
			return;
		}
		if (
			e.key === "Escape" &&
			!e.defaultPrevented &&
			!document.querySelector(".modal-overlay") &&
			!document.getElementById("command-palette")
		) {
			if (closeChatFind(true)) {
				e.preventDefault();
				return;
			}
			if (state.isStreaming || state.retry || claudeRunActive()) {
				e.preventDefault();
				shellHandlers.abort();
			}
		}
	});

	setChatControls({
		setModel: (modelId, provider) => chatClient.setModel(modelId, provider),
		switchClaudeRoute: (command) => {
			if (sessionSwitch || pendingSend || sessionMoving) return false;
			if (state.isStreaming || claudeRunActive()) {
				showToast("Wait for the current reply to finish before switching models.", "warning");
				return false;
			}
			const id = uuid();
			if (!mainReady || !chatClient.prompt(command, undefined, id)) {
				showToast("Reconnect the chat before switching models.", "warning");
				return false;
			}
			// Wait until the extension confirms the switch before sending the draft.
			pendingSend = { id, commit: () => {} };
			updateComposerLock();
			return true;
		},
		setThinking: (level) => chatClient.setThinking(level),
		abort: () => stopRun(),
		compact: (customInstructions) => chatClient.compact(customInstructions),
		newSession: newChatView,
		resumeSession: resumeChatView,
		listSessions: () => chatClient.listSessions(),
		renameSession: (name) => chatClient.renameSession(name),
		updateProject: (input) => chatClient.updateProject(input),
	});
	chatClient.onStatus((s) => {
		if (s !== "open") {
			mainReady = false;
			if (sessionMoving) {
				sessionMoving = false;
				updateComposerLock();
				clearNotice("session-moving");
			}
			if (pendingSend) {
				pendingSend = null;
				if (deferredSteering) reconcileSteerQueue(deferredSteering);
				deferredSteering = null;
				updateComposerLock();
				showNotice(
					"Send was not confirmed. Your draft was kept; check the chat before retrying.",
					"warning",
					{ key: "send-uncertain" },
				);
			}
			if (sessionSwitch) {
				setSessionSwitch(null);
				showNotice("Chat switch interrupted. The previous chat will reconnect.", "warning", {
					key: "switch-connection",
				});
			}
		}
		state.connectionStatus = s;
		refreshStatus();
	});
	reconnectHook = () => chatClient.reconnect();
	chatClient.onReady((info) => {
		mainReady = true;
		if (sessionMoving && info.sessionId === state.sessionId) {
			sessionMoving = false;
			updateComposerLock();
			clearNotice("session-moving");
		}
		clearNotice("send-connection");
		const switching = sessionSwitch;
		const switched = Boolean(
			switching &&
				info.sessionId &&
				info.sessionId !== state.sessionId &&
				(!switching.target || switching.target === info.sessionId),
		);
		if (switching) {
			setSessionSwitch(null);
			clearNotice("relay-opening");
			if (switched) {
				flushStreamDom();
				lastAssistant = null;
				lastAssistantDom = null;
				state.isStreaming = false;
				state.compaction = null;
				pendingTools.clear();
				resetChatState();
			} else {
				showNotice("The requested chat did not open; the current chat was kept.", "warning");
				if (!info.sessionId || info.sessionId !== state.sessionId) {
					mainReady = false;
					chatClient.reconnect();
				}
				return;
			}
		}
		if (pendingFork) {
			const { sessionId, messageCount } = pendingFork;
			pendingFork = null;
			chatClient.forkSession(sessionId, messageCount);
		}
		// A fresh `pi` child is up (new session, resume, or reconnect).
		// Reset the live message ordinal — it gets re-seeded to the
		// transcript length below if this is a resume with history.
		liveMessageSeq = 0;
		// Extension status labels belong to the bound session; the server
		// replays the current ones right after `ready`, so drop any left
		// over from a previously open chat (e.g. its /cc toggle).
		state.extensionStatusLabels = {};
		// Track the session id for export/display. Keep attachments on a
		// same-session reconnect, but never carry them into a different chat.
		if (info.sessionId) {
			const wasUnbound = state.sessionId === null;
			if (state.sessionId && state.sessionId !== info.sessionId) {
				state.uploadedImages.clear();
				state.uploadedFiles.clear();
				clearAttachmentPreviews();
			}
			state.sessionId = info.sessionId;
			const newChat = wasUnbound || (switched && switching?.target === null);
			if (newChat) bindInitialDraft();
			setNoticeSession(info.sessionId);
			if (newChat) offerLegacyDraft();
			applySessionPrefs();
			syncDisplayPreferences();
			// A cached/server sidebar snapshot can name a resumed session before
			// its transcript arrives. Fresh sessions simply have no match yet.
			syncCurrentSessionTitle(sidebarSessionsForCache);
			// Mirror the session into the URL so the chat is a bookmarkable,
			// shareable link. Covers new sessions, resumes, and reconnects
			// — every `ready` reflects the currently bound session.
			writeSessionIdToUrl(info.sessionId);
		}
		restoreSavedDraft();
		if (switched && switching?.deleteAfter) chatClient.deleteSession(switching.deleteAfter);
		// Adopt pi's authoritative model unless the user picked another model
		// while this child was still starting. In that race, the first ready
		// frame describes the original spawn model; keep the optimistic pick
		// and its pending marker until the later modelState frame confirms or
		// rejects the set_model request. This is the targeted rollback of the
		// old `awaitingInitialReady` behaviour, which snapped quick picks back
		// to the default model.
		const hasPendingPick = state.pendingModelSet !== null;
		const readyConfirmsPending = state.pendingModelSet === info.modelId;
		if (!hasPendingPick || readyConfirmsPending) {
			state.currentModelId = info.modelId;
			state.currentProvider = info.provider;
			refreshCurrentModelLabel();
			if (readyConfirmsPending) state.pendingModelSet = null;
		}
		state.currentThinking = info.thinkingLevel;
		// Recover isStreaming from the server's ground truth. A hard refresh
		// wipes the browser's local isStreaming (and the Stop button with
		// it); the server tracks this from the agent_start/agent_end events
		// it already forwards as a transport pipe, so its value survives
		// the refresh. Without this, the Stop button vanishes mid-run after
		// a refresh — leaving the user with no way to abort. Trust the
		// server unconditionally (it sees pi; the browser only sees events
		// since it connected).
		if (typeof info.isStreaming === "boolean") setStreaming(info.isStreaming);
		refreshStatus();
		// A new chat rebuilds the shell before the replacement pi child is
		// ready, which resets the sidebar to its loading placeholder. Refresh
		// the session metadata after every ready event so new-chat and resume
		// switches always repaint the sidebar. This also includes the live
		// synthetic entry for an empty new chat before its first message.
		chatClient.listSessions();
		// Refresh the loaded-commands badge for this session's project. A
		// different project loads a different extension set, so every ready
		// (new session, resume, fork, reconnect) re-asks pi — the server
		// just forwards to pi, this is where the browser decides it wants
		// the data for display.
		chatClient.getCapabilities();
		// Fetch the context-window fill so the meter reflects where this
		// session stands on resume/reconnect (a long resumed chat may already
		// be near its limit). Different models have different windows, so
		// we re-fetch on every model change too (see modelState below).
		// Drop the local per-message estimate first: it belongs to whatever
		// context this page was showing before, and the stats that arrive
		// hold the meter until the next valid assistant usage re-bases it.
		resetContextEstimate();
		chatClient.getSessionStats();
	});
	chatClient.onEvent(onEvent);
	chatClient.onWire((wire) => {
		if (wire.type === "sessionMoving" && wire.sessionId === state.sessionId) {
			sessionMoving = true;
			updateComposerLock();
			showNotice("Moving this chat — your draft is safe. Please wait.", "warning", {
				key: "session-moving",
			});
			return;
		}
		if (wire.type !== "sendResult" || !pendingSend || wire.requestId !== pendingSend.id) return;
		const pending = pendingSend;
		pendingSend = null;
		updateComposerLock();
		if (wire.accepted === true) {
			clearNotice("send-uncertain");
			pending.commit();
		} else {
			showNotice(
				`${String(wire.message ?? "Send was rejected")}. Your draft was kept.`,
				"warning",
				{ key: "send-uncertain" },
			);
		}
		if (deferredSteering) {
			const steering = deferredSteering;
			deferredSteering = null;
			reconcileSteerQueue(steering);
			if (!state.isStreaming && steering.length > 0) recoverStrandedSteer();
		}
	});
	chatClient.onError((msg) => {
		if (
			sessionSwitch &&
			(msg.startsWith("could not switch session;") || msg === "not connected to server")
		) {
			setSessionSwitch(null);
			clearNotice("relay-opening");
			if (msg.startsWith("could not switch session;")) recoverStrandedSteer();
		}
		if (msg === "not connected to server") showSendConnectionNotice();
		else appendError(msg);
	});
	// /sessions picker: when the server replies with the list, fill the
	// open modal. The listener is a no-op if no picker is open.
	// Also refresh the sidebar session list.
	chatClient.onSessionsUpdated((sessions) => {
		sidebarSessionsForCache = sessions;
		syncCurrentSessionTitle(sessions);
		saveSidebarCache();
		renderSessionsIntoPicker(sessions);
		renderSidebarSessions(sessions);
	});
	chatClient.onProjectsUpdated((projects) => {
		state.projects = projects;
		saveSidebarCache();
		renderSidebarProjects(projects);
	});
	// Loaded commands/skills/extensions for the live session, from pi's
	// get_commands RPC (pushed by the server after every ready). This is
	// per-project accurate — switching projects re-fires ready, which
	// re-fetches capabilities — so the header badge always matches what
	// pi actually has loaded for the current chat.
	chatClient.onCapabilities((commands) => {
		state.capabilities = commands;
		refreshWelcomeSuggestions();
		refreshStatus();
		// Status values stay extension-owned. Ask the Fast extension to publish
		// its current display label through the generic setStatus relay.
		if (commands.some((command) => command.name === "fast" && command.source !== "skill")) {
			services.sendSlashCommand?.("/fast report");
		}
		if (commands.some((command) => command.name === "localai" && command.source !== "skill")) {
			services.sendSlashCommand?.("/localai report");
		}
	});
	// Context-window fill from pi's get_session_stats RPC. Updates the
	// thin meter above the status bar. Fired after each run (agent_end),
	// on resume (ready), and after a model switch (modelState — the
	// context window size can change with the model, so the percent would
	// otherwise be stale).
	chatClient.onSessionStats((stats) => {
		// Pi deliberately reports an unknown count immediately after compaction.
		// Preserve the compaction result estimate through that one expected gap;
		// the first numeric snapshot replaces it.
		state.contextUsage = reconcileContextUsage(stats.contextUsage);
		// Proactive nudge (B): the meter alone is easy to miss in a long
		// session, and the failure mode — output truncation, agent idling
		// at 98%+ context — is exactly the kind of thing to warn about
		// BEFORE it happens. Warn once per fill-up; the flag resets when
		// the meter drops back under 70% (compaction's job), so each new
		// fill of the window earns at most one nudge.
		const pct = state.contextUsage?.percent;
		if (typeof pct === "number") {
			if (pct >= 85 && !state.contextWarned) {
				state.contextWarned = true;
				showNotice(
					`Context is ${pct}% full (${state.contextUsage?.tokens?.toLocaleString() ?? "?"} tok). /compact will summarize older turns before you run out.`,
					"warning",
					{ key: "context-full", resolved: () => (state.contextUsage?.percent ?? 100) < 70 },
				);
			} else if (pct < 70) {
				state.contextWarned = false;
			}
		}
		// Seed cumulative token + cost totals from pi's ground truth so a
		// fresh page load shows the session's REAL running totals instead
		// of resetting to 0. The client still accumulates live from
		// message_end during the session, but those deltas only capture
		// events seen since this page opened; seeding from the server makes
		// the numbers survive a refresh. We always adopt the server's value
		// (not max) because getSessionStats fires at turn boundaries and
		// reflects the complete session — there's no live-delta drift to
		// clobber.
		if (stats.tokens) {
			state.costTotal.input = stats.tokens.input;
			state.costTotal.output = stats.tokens.output;
			state.costTotal.cacheRead = stats.tokens.cacheRead;
			state.costTotal.cacheWrite = stats.tokens.cacheWrite;
		}
		if (typeof stats.cost === "number") state.costTotal.cost = stats.cost;
		refreshStatus();
	});
	// On resume: replace the renderer cache with the server's replay
	// transcript, then re-render the chat scrollback so the past
	// conversation is visible. On a silent reconnect (same session we
	// already have displayed), skip the re-render if the transcript
	// matches what's on screen — avoids a flicker + scroll jump every
	// time the mobile WS drops and reconnects.
	chatClient.onTranscript((sessionId, messages) => {
		// `ready` binds the view. A replay must never switch the selected
		// chat or change the session id sent on the next reconnect.
		if (!mainReady || state.sessionId !== sessionId) return;
		if (messages.some((message) => (message as { customType?: string }).customType === "acb-relay"))
			relaySessions.add(sessionId);
		const projected = projectTranscript(messages);
		const sameLength = state.messages.length === projected.length;
		const lastMatches =
			sameLength &&
			(state.messages.length === 0 ||
				JSON.stringify(state.messages[state.messages.length - 1]) ===
					JSON.stringify(projected[projected.length - 1]));
		pendingTools.clear();
		state.messages = projected;
		// Seed the live message ordinal from the replayed transcript so
		// subsequently streamed messages continue with correct JSONL
		// ordinals (used by the per-message fork button).
		liveMessageSeq = projected.reduce((n, m) => {
			const seq = "seq" in m ? (m.seq as number | undefined) : undefined;
			return seq !== undefined ? Math.max(n, seq) : n;
		}, 0);
		// Only nuke + rebuild the DOM if something actually changed.
		// On a background reconnect for the same session this is a no-op,
		// preserving scroll position and avoiding a flicker.
		if (lastMatches) return;
		// Update the chat surface in place so #sidebar (including its scroll
		// position and active search results), #header, and #composer focus
		// stay mounted across chat switches and transcript replays.
		refreshChatSurface();
		if (sessionSwitch) setSessionSwitch(sessionSwitch);
		else updateComposerLock();
		restoreSavedDraft();
		setStreaming(state.isStreaming);
	});
	// After resumeSession/newSession completes, the server reports
	// the new session's metadata. We adopt it (model/thinking) but
	// don't touch the message cache — that's already populated by
	// the transcript message for resume, or is empty for new.
	// Send the init handshake as soon as the WS opens. The server is
	// waiting for this before it spawns the `pi` child. If we have
	// no model picked yet, default to GLM-5.2 (if available in
	// the model list) or the first available model otherwise.
	const defaultModel = defaultModelForNewChats() ??
		state.availableModels.find((m) => m.id === "glm-5.2") ??
		state.availableModels[0] ?? { id: "glm-5.2", provider: "zai" };
	// Send the init handshake every time the WS (re)opens. On mobile
	// browsers (especially Android Firefox), backgrounding the tab kills
	// the WebSocket — the OS suspends JS, the TCP connection times out,
	// and when the user returns the WS auto-reconnects. Without this
	// handler firing on every "open", the reconnected WS never sends
	// `init`, the server sits waiting for it, and the user's next message
	// hits "prompt sent before init".
	const onWsOpen = (s: "connecting" | "open" | "closed" | "stalled") => {
		if (s !== "open") return;
		const modelId = state.currentModelId ?? defaultModel.id;
		const provider = state.currentProvider ?? defaultModel.provider;
		const thinkingLevel = state.currentThinking;
		// On reconnect (after a dropped/stalled connection), pass the
		// current session id so the server spawns `pi --session <id>`
		// and resumes the prior conversation — instead of starting a
		// fresh session with no context. On the very first connect,
		// state.sessionId is null, so this is omitted and a new session
		// is created as expected.
		chatClient.init({
			provider,
			modelId,
			thinkingLevel,
			...(state.sessionId ? { sessionId: state.sessionId } : {}),
		});
		// These are server-side filesystem reads, independent of pi's ready
		// response. Starting them now overlaps the cold session scan with pi
		// startup instead of making the sidebar wait for it serially.
		chatClient.listSessions();
		chatClient.listProjects();
	};
	chatClient.onStatus(onWsOpen);

	// Wire the prompt-send hook used by composer submissions. The hook is a
	// no-op until this runs; user gestures can only reach it after renderShell
	// has installed the handlers.
	sendPromptHook = (text, images, requestId) => chatClient.prompt(text, images, requestId);
	abortPiHook = () => chatClient.abort();
	steerHook = (text, images, requestId) => chatClient.steer(text, images, requestId);
	getSessionStatsHook = () => chatClient.getSessionStats();
	extensionUiResponder = (id, response) => chatClient.extensionUiResponse(id, response);
	// Wire the render→main/render→voice callbacks through the services
	// registry (a leaf module) so render.ts doesn't have to dynamic-import
	// this file or voice.ts — breaking the render↔{main,voice} cycle.
	setServices({
		openRelayChat: (options) => {
			if (!mainReady || sessionSwitch || isUploadInProgress() || isVoiceInputBusy()) {
				let closed = false;
				queueMicrotask(() => {
					if (!closed)
						options.onMessage({
							type: "error",
							message: isUploadInProgress()
								? "Wait for the upload to finish, then end voice and try R again."
								: isVoiceInputBusy()
									? "Finish the recording or transcription, then end voice and try R again."
									: "Chat is still connecting. End voice and try R again in a moment.",
						});
				});
				return {
					isOpen: () => false,
					send: () => false,
					close: () => {
						closed = true;
					},
				};
			}
			const sourceId = state.sessionId;
			let bound = options.sessionId !== null && options.sessionId === state.sessionId;
			let target = options.sessionId;
			let ownSwitch: SessionSwitch | null = null;
			let closed = false;
			let transportOpen = true;
			const unsubscribe = chatClient.onWire((wire) => {
				if (wire.type === "ready") {
					const id = String(wire.sessionId ?? "");
					if (bound && target !== id) {
						endRelayVoice();
						return;
					}
					if (!bound && ((target && target !== id) || (!target && sourceId === id))) {
						options.onMessage({
							type: "error",
							message:
								"Relay did not open the requested thread. End voice and try R again; no voice input was submitted.",
						});
						return;
					}
					target = id;
					bound = true;
					relaySessions.add(id);
				}
				if (!bound && wire.type === "error") {
					clearNotice("relay-opening");
					options.onMessage(wire);
				} else if (bound) options.onMessage(wire);
			});
			const unsubscribeStatus = chatClient.onStatus((status) => {
				const wasOpen = transportOpen;
				transportOpen = status === "open";
				if (wasOpen && !transportOpen) options.onDisconnect();
			});
			if (bound) {
				relaySessions.add(target!);
				queueMicrotask(() => {
					if (!closed) options.onMessage({ type: "ready", sessionId: target });
				});
			} else {
				persistDraft($<HTMLTextAreaElement>("#input").value);
				ownSwitch = { target };
				setSessionSwitch(ownSwitch);
				if (target) chatClient.resumeSession(target, true);
				else chatClient.newSession(undefined, true);
			}
			const isOpen = () =>
				!closed &&
				bound &&
				mainReady &&
				!sessionSwitch &&
				state.sessionId === target &&
				transportOpen;
			return {
				isOpen,
				send: (message) => {
					if (!isOpen()) return false;
					if (message.type === "prompt") return chatClient.prompt(message.text);
					if (message.type === "abort") chatClient.abort();
					else chatClient.getCapabilities();
					return true;
				},
				close: () => {
					closed = true;
					unsubscribe();
					unsubscribeStatus();
					// Abandon an unresolved Relay switch by reconnecting to the old
					// chat; simply unlocking could send into the old child mid-switch.
					if (!bound && ownSwitch && sessionSwitch === ownSwitch) chatClient.reconnect();
				},
			};
		},
		sendSlashCommand: (text) => {
			sendPromptHook(text);
		},
		submitComposer: handleSend,
		sendPrompt: (text) => sendAsUser(text),
		copyText,
		copyShareLink: () => {
			const link = shareableSessionUrl(state.sessionId);
			if (!link) {
				showNotice("No session link yet — send a message first.", "warning", {
					key: "no-session-link",
					resolved: () => Boolean(state.sessionId),
				});
				return;
			}
			void copyText(link).then((ok) => {
				showToast(ok ? "Chat link copied." : "Clipboard access denied.", ok ? "info" : "error");
			});
		},
		toggleSpeak,
	});
	// When a fork completes server-side, switch this view to the new
	// session. resumeSession kills the current `pi` child and spawns a
	// fresh one bound to the forked JSONL, which replays as the prior
	// transcript — so the chat seamlessly continues from the fork point.
	chatClient.onForked((newSessionId) => {
		resumeChatView(newSessionId);
	});

	// Fill the non-essential metadata once it arrives. This runs after the
	// WebSocket has been opened, so a slow model-cache probe cannot hold up a
	// new tab or leave it looking disconnected.
	void metadataPromise
		.then(([h, models]) => {
			state.searchEnabled = h.search ?? false;
			refreshSidebarSearchVisibility();
			state.ttsAvailable = h.tts ?? false;
			state.ttsEngine = h.ttsEngine ?? null;
			state.ttsDefaultVoice = h.ttsVoice ?? null;
			state.voiceRewriteModel = h.voiceRewriteModel ?? null;
			state.whisperModel = h.whisperModel ?? null;
			state.imageModel = h.imageModel ?? null;
			// Seed the Settings-row label from the server-known model (override/env),
			// so it shows the actual model on load instead of "default". The notify
			// path below keeps it fresh after in-session picks.
			if (state.imageModel && state.imageModel.source !== "default") {
				state.currentImageModelLabel = state.imageModel.model;
			}
			state.videoModel = h.videoModel ?? null;
			if (state.videoModel && state.videoModel.source !== "default") {
				state.currentVideoModelLabel = state.videoModel.model;
			}
			state.geminiKey = h.geminiKey ?? false;
			state.availableModels = models.map((m: ModelInfo) => ({
				id: m.id,
				provider: m.provider,
				name: m.name,
				reasoning: m.reasoning,
				thinkingLevels: m.thinkingLevels,
			}));
			refreshCurrentModelLabel();
			refreshStatus();
		})
		.catch((e) => {
			appendError(`server health check failed: ${e instanceof Error ? e.message : String(e)}`);
		});
}

boot();
