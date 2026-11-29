/**
 * In-memory app state and the typed cache of messages the renderer
 * paints. Owned by main.ts at boot, mutated by the server-event
 * dispatcher.
 *
 * Sessions are owned by the server (via `pi --mode rpc`'s on-disk
 * JSONL files). Session operations go through the WS protocol to the
 * server; the browser separately stores UI preferences and text drafts.
 * `state.messages` is a renderer cache: the server's transcript
 * replay on resume populates it once, and live `pi` events append
 * to it as the conversation continues.
 */

import type { ContextUsage, PiCommand, ProjectSummary, ThinkingLevel } from "../shared/protocol.js";
import type { ThemePreference } from "./theme.js";
import type { VoiceMode } from "./voice-mode.js";

/**
 * The builtin Global project id — the workspace every brand-new chat
 * starts in, and the project whose `defaultModelId`/`defaultProvider`/
 * `defaultThinkingLevel` fields hold the user's chosen default model
 * for new tabs (set via the model picker's star button). Kept in sync
 * with the server constant in projects.ts.
 */
export const GLOBAL_PROJECT_ID = "global";

// ---------------------------------------------------------------------------
// Renderer cache: messages the browser shows in the chat scrollback
// ---------------------------------------------------------------------------

/**
 * A flat, display-oriented view of a message — what the renderer
 * needs to paint a single block. The server's `transcript` message
 * delivers the SDK's `Message[]` shape; we project it into this
 * shape on the client so the renderer can stay simple.
 */
export type PersistedMessage =
	| {
			kind: "user";
			text: string /**
			 * 1-based ordinal of this message within the session's JSONL
			 * `type:"message"` entries — i.e. how many messages (including
			 * this one) a "fork from here" should copy. Stamped by
			 * projectTranscript (from the transcript array index) and by
			 * the live event dispatcher (from a monotonic counter seeded
			 * to the transcript length). Undefined only briefly, before
			 * the echo/stamp lands. Absent on kinds that can't be forked
			 * (tool/steer/error).
			 */;
			seq?: number;
			/**
			 * Epoch-ms when this message was created, sourced from the
			 * SDK `Message.timestamp` (authoritative — survives
			 * resume/fork). Live optimistic sends stamp `Date.now()`
			 * until the echo/replay lands the real value. Rendered as a
			 * relative label in Brisbane time; see src/client/time.ts.
			 * Absent on kinds that don't carry a moment in time
			 * (tool/steer/error).
			 */
			ts?: number;
			/**
			 * Set when the prompt was routed past pi to another agent (the
			 * claude-delegate extension's customType:"claude-prompt"). Such
			 * prompts are custom messages, so they carry no fork `seq`.
			 */
			via?: string;
			/** Display identity for recognised input awaiting its Pi echo. */
			relayVoiceId?: string;
	  }
	| {
			kind: "assistant";
			text: string;
			thinking: string;
			seq?: number;
			/** Epoch-ms when this assistant message was created (SDK
			 * `Message.timestamp`); always shown when present. See the
			 * `user` variant's `ts` for the full rationale. */
			ts?: number;
			/**
			 * Listenable spoken-rewrite variants produced by the
			 * pi-voice-reply extension, attached to this assistant message
			 * when a voice reply was requested (proactively via trigger
			 * phrase or retroactively via a Long/Med/Short button). long is
			 * TTS-only; medium and short are ALSO rendered as a readable
			 * box below the reply. Rendered as inline LongTTS/MedTTS/ShortTTS
			 * speak buttons on this message's button row. Each variant is
			 * generated on demand and merged in independently.
			 */
			voiceLong?: string;
			voiceMedium?: string;
			voiceShort?: string;
	  }
	| {
			kind: "tool";
			name: string;
			args: unknown;
			result?: string;
			isError?: boolean;
			/**
			 * Set when a replayed tool call never received a result — the
			 * session was interrupted mid-turn (e.g. the `pi` child died
			 * while a tool was running). Rendered as "interrupted" rather
			 * than the indefinite "running…" spinner, since nothing is
			 * actually executing the call anymore.
			 */
			interrupted?: boolean;
	  }
	| { kind: "error"; text: string }
	/**
	 * A steering message the user queued while the agent was running.
	 * Rendered like a user bubble but visually marked as queued until
	 * `delivered` flips true (when the agent consumes it for the next
	 * turn). Not persisted in session JSONL under this shape — pi
	 * re-inserts it as a normal user message once delivered, which is
	 * why resume transcripts never contain `kind: "steer"` rows.
	 */
	| { kind: "steer"; text: string; delivered: boolean }
	/**
	 * A display-only note injected by an extension via pi.sendMessage()
	 * (customType:"note", display:true, no triggerTurn). No LLM turn is
	 * involved — it's a way for a slash command to surface content
	 * (e.g. /imggen's generated image + path) directly into the chat.
	 * Rendered as its own markdown row. Carries no seq (custom messages
	 * aren't `type:"message"` JSONL entries, so they have no fork ordinal).
	 */
	| {
			kind: "note";
			text: string;
			ts?: number;
			relayVoiceId?: string;
			voicePlayback?: boolean;
			structural?: boolean;
	  };

// ---------------------------------------------------------------------------
// In-memory app state
// ---------------------------------------------------------------------------

/**
 * Per-assistant-message output-speed meter. Exact token totals are only
 * available when the provider reports streaming/final usage; character count
 * keeps the live meter useful for providers that report usage at completion.
 */
export interface StreamingTokenSpeed {
	/** First visible text or thinking delta, excluding time-to-first-token. */
	startedAt: number | null;
	/** Characters received in text/thinking deltas for the live estimate. */
	estimatedCharacters: number;
	/** Latest provider-reported cumulative output-token count, when available. */
	reportedOutputTokens: number | null;
	/** Completed-message average, retained until the next assistant message. */
	finalTokensPerSecond: number | null;
	/** False once the assistant message has ended. */
	active: boolean;
}

export interface AppState {
	/** Title of the current chat. Set on first user message; updatable via /name. */
	title: string;
	/** Current pi session id, from the server's `ready`/`transcript` events. */
	sessionId: string | null;
	/** Renderer cache — the messages the browser has painted, in order. */
	messages: PersistedMessage[];
	historyIdx: number | null; // null = at the "now" position
	history: string[]; // user prompts typed in this session
	isStreaming: boolean;
	costTotal: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
	};
	availableModels: ModelOption[];
	currentModelId: string | null;
	/**
	 * Human-readable label for `currentModelId` (from /api/models' `name`),
	 * resolved once per model change instead of re-searching the model list
	 * on every status-bar tick (which fires each second while streaming).
	 * Falls back to the raw id when no friendly name is known.
	 */
	currentModelLabel: string;
	currentProvider: string | null;
	currentThinking: ThinkingLevel;
	/** Whether assistant thinking blocks are visible in the chat UI. */
	showThinking: boolean;
	/** Whether tool-call cards and results are visible in the chat UI. */
	showToolCalls: boolean;
	/** Device-wide: off, auto-submit only (V), or auto-submit and speak replies (V+). */
	voiceMode: VoiceMode;
	/** Device-wide: auto-stop voice recording after a 4s silence pause (false = manual stop, 60s silence limit). */
	voiceAutoStop: boolean;
	/** Device-wide colour theme: pure black, soft dark, light, or OS system. */
	theme: ThemePreference;
	/** Device-wide Enter key behaviour: true = Enter sends (Shift+Enter newline),
	 * false = Enter inserts newline (Ctrl/Cmd+Enter sends), null = auto (desktop sends, touch inserts newline). */
	enterToSend: boolean | null;
	/**
	 * Human-readable label for the current image-generation model, shown
	 * in the status overflow row. Updated by the pi-venice-image
	 * extension's notify events; defaults to "default". ACB no longer
	 * owns the image model list or persistence — that moved to the
	 * extension (selectable via `/imagemodel` → ctx.ui.select relay).
	 */
	currentImageModelLabel: string | null;
	/**
	 * Human-readable label for the current video-generation model, shown
	 * in Settings and Models & services. Updated by pi-venice-video's
	 * notify events (selectable via `/videomodel` → ctx.ui.select relay).
	 */
	currentVideoModelLabel: string | null;
	/** Display-only status labels reported by pi extensions via ctx.ui.setStatus(). */
	extensionStatusLabels: Record<string, string>;
	/**
	 * The model id the user just clicked in the picker. The server will
	 * confirm it on the next `ready` event. Set to the model id at click
	 * time, cleared when the matching `ready` arrives. Used to distinguish
	 * "user picked this" from "server just connected and is reporting its
	 * default" — we only adopt the server-reported model if either we
	 * have no model displayed yet, or the server is confirming our pick.
	 */
	pendingModelSet: string | null;
	/**
	 * Map of uploaded image URL → display metadata. Populated when the user
	 * attaches an image and consumed when a prompt references that URL. The
	 * URL is sent as a small transport reference; the server resolves the
	 * already-uploaded file into pi's image block.
	 */
	uploadedImages: Map<
		string,
		{ mimeType: string; filename: string; size: number; previewUrl?: string; order?: number }
	>;
	/** Non-image uploads attached to the composer, kept out of the typed draft. */
	uploadedFiles: Map<string, { filename: string; size: number; order?: number }>;
	/**
	 * Connection state reported by the WS client. "stalled" means the
	 * socket reports OPEN but no messages (including heartbeats) have
	 * arrived for a while — typically Android backgrounding the tab.
	 * The client will be actively reconnecting when this is set.
	 */
	connectionStatus: "connecting" | "open" | "closed" | "stalled";
	/** Whether the server's TTS service is reachable (/api/health). null until probed. */
	ttsAvailable: boolean | null;
	/** TTS engine id from /api/health (e.g. "zonos3").
	 * Surfaces the configured engine in the TTS banner. */
	ttsEngine: string | null;
	/** Server TTS voice label from /api/health. */
	ttsDefaultVoice: string | null;
	/** Configured spoken-rewrite model override ("provider/modelId") from
	 * /api/health — the model the pi-voice-reply extension actually uses for
	 * the text-rewrite phase. null = rewrite falls back to the session model. */
	voiceRewriteModel: string | null;
	/** Speech-to-text model id from /api/health. Display-only. */
	whisperModel: string | null;
	/** Resolved image-generation model + provenance from /api/health. null
	 * until the health probe lands. Display-only mirror of the extension's
	 * resolution chain. */
	imageModel: { model: string; source: "override" | "env" | "default" } | null;
	/** Resolved video-generation model + provenance from /api/health. null
	 * until the health probe lands. Display-only mirror of pi-venice-video. */
	videoModel: { model: string; source: "override" | "env" | "default" } | null;
	/** Whether the Gemini key is configured for pi-web-access. Display-only. */
	geminiKey: boolean;
	/** TTS speaking speed multiplier (1.0 = normal, 1.4 = fastest supported),
	 * applied by the TTS engine during synthesis. */
	ttsSpeed: number;
	/** Number of TTS requests in flight (for the status bar indicator). */
	ttsInFlight: number;
	/** Set true while audio is playing (for the play/pause indicator). */
	audioPlaying: boolean;
	/** True while playback is paused mid-chunk (audio loaded, position held).
	 * Set only by the explicit pause button — NOT by the <audio> 'pause'
	 * event, which also fires between chunks and on stop. */
	audioPaused: boolean;
	/** Opening words of the reply a pending /voice-last press targets, sent as
	 * --match so the extension voices THAT message; cleared when the variant
	 * arrives. null when nothing is pending (or the press had no target). */
	pendingVoiceHint: string | null;
	/**
	 * When a 🗣️ Long / 💬 Short button is pressed BEFORE its spoken variant
	 * has been generated, these record which variant to auto-play and the
	 * button element that initiated it, so the voice-reply handler can
	 * finish the press (spin → play that variant on that button) instead
	 * of leaving the user to press again. Voice mode's automatic Long request
	 * sets the variant with no button. Non-null means a /voice-last is
	 * outstanding; cleared when its voice-reply arrives, on a failure notice, or
	 * when the user cancels (second press, status-bar ⏹, starting a recording).
	 */
	pendingVoiceVariant: "long" | "medium" | "short" | null;
	pendingVoiceBtn: HTMLElement | null;
	/**
	 * Commands/skills/extensions loaded for the current session, reported
	 * by the server from pi's `get_commands` RPC (per-project accurate).
	 * Pushed after every `ready`, so it always matches the live child.
	 */
	capabilities: PiCommand[] | null;
	/** Context-window fill for the active model, from pi's
	 * `get_session_stats`. `tokens`/`percent` are null right after a
	 * compaction (pi can't size the context until the next reply). Drives
	 * the thin fill meter above the status bar. Null before the first
	 * reply or when the model has no known context window. */
	contextUsage: ContextUsage | null;
	/** Proactive "context nearly full" nudge — warned once per fill-up.
	 * Reset to false whenever the meter drops back under the warn threshold
	 * (which is exactly what compaction does), so a long session gets the
	 * nudge again after each refill but never twice for the same fill. */
	contextWarned: boolean;
	/** Whether the server has semantic session search enabled. */
	searchEnabled: boolean;
	/** Whether the sidebar is currently showing search results (vs the date list). */
	searchActive: boolean;
	/**
	 * JSONL ordinal of the currently-streaming (or just-finished) live
	 * assistant message, mirrored from the in-place `lastAssistant` block
	 * so the live fork button can read it without a back-reference into
	 * the messages array. Reset to null on turn boundaries.
	 */
	lastAssistantSeq: number | null;
	/**
	 * Number of steering messages queued but not yet consumed by the
	 * agent. Driven by `queue_update` events; shown in the status bar.
	 */
	pendingSteerCount: number;
	/**
	 * Active auto-retry state, or null when the agent isn't retrying.
	 * Driven by pi's `auto_retry_start`/`auto_retry_end` events — the
	 * same events the CLI uses to render its "Retrying (1/3) in 8s…"
	 * loader. Surfaced in the status bar so a retrying agent is
	 * visibly working (not frozen) and abortable, matching the CLI.
	 */
	retry: {
		attempt: number;
		maxAttempts: number;
		/** Remaining backoff ms at the moment of the last tick. */
		remainingMs: number;
		/** What went wrong (the model/transport error). */
		errorMessage: string;
	} | null;
	/** Epoch ms the current streaming run started (agent_start), or null
	 * when idle. Drives the elapsed-time working indicator next to
	 * "streaming" in the status bar — the CLI equivalent is the spinner
	 * + elapsed counter shown while a turn runs. Makes "working but
	 * slow" visually distinct from "frozen".
	 */
	streamingStartedAt: number | null;
	/** Live/final output rate for the current or most recent assistant message. */
	streamingTokenSpeed: StreamingTokenSpeed | null;
	/** Active pi context cleanup, surfaced from its raw compaction events.
	 * This is display-only transport state: pi remains the sole owner of the
	 * summary and its lifecycle. */
	compaction: { reason: "manual" | "threshold" | "overflow"; startedAt: number } | null;
	/** Absolute cwd of the active pi session; tool paths are relative to this. */
	sessionCwd: string | null;
	/** All known projects (folders with their own cwd + AGENTS.md). */
	projects: ProjectSummary[];
}

export interface ModelOption {
	id: string;
	provider: string;
	/** Human-readable label from the server (e.g. "DeepSeek V4 Pro"). */
	name?: string;
	/** Whether this model supports extended thinking. */
	reasoning?: boolean;
	/** Exact thinking levels advertised by pi for this model. */
	thinkingLevels?: import("../shared/thinking.js").ThinkingLevel[];
}

export const state: AppState = {
	title: "New chat",
	sessionId: null,
	messages: [],
	historyIdx: null,
	history: [],
	isStreaming: false,
	costTotal: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
	availableModels: [],
	currentModelId: null,
	currentModelLabel: "(no model)",
	currentProvider: null,
	currentImageModelLabel: null,
	currentVideoModelLabel: null,
	extensionStatusLabels: {},
	currentThinking: "high",
	showThinking: false,
	showToolCalls: false,
	voiceMode: "off",
	voiceAutoStop: true,
	theme: "black",
	enterToSend: null,
	pendingModelSet: null,
	uploadedImages: new Map(),
	uploadedFiles: new Map(),
	connectionStatus: "connecting",
	ttsAvailable: null,
	ttsEngine: null,
	ttsDefaultVoice: null,
	voiceRewriteModel: null,
	whisperModel: null,
	imageModel: null,
	videoModel: null,
	geminiKey: false,
	ttsSpeed: 1.25,
	ttsInFlight: 0,
	audioPlaying: false,
	audioPaused: false,
	pendingVoiceVariant: null,
	pendingVoiceHint: null,
	pendingVoiceBtn: null,
	lastAssistantSeq: null,
	pendingSteerCount: 0,
	retry: null,
	streamingStartedAt: null,
	streamingTokenSpeed: null,
	compaction: null,
	sessionCwd: null,
	projects: [],
	capabilities: null,
	contextUsage: null,
	contextWarned: false,
	searchEnabled: false,
	searchActive: false,
};

/**
 * Resolve `state.currentModelLabel` from the model list for the current
 * model id. Cheap to call whenever the model changes or the available
 * list (re)loads. Lets the status bar read a precomputed label instead
 * of searching the list on every 1s tick.
 */
export function refreshCurrentModelLabel(): void {
	const id = state.currentModelId;
	if (!id) {
		state.currentModelLabel = "(no model)";
		return;
	}
	const opt = state.availableModels.find(
		(m) => m.id === id && m.provider === state.currentProvider,
	);
	state.currentModelLabel = opt?.name ?? id;
}

export function activeChatModelLabel(): string {
	const claude = state.extensionStatusLabels["claude-sticky"];
	return claude ? `Claude Code · ${claude}` : state.currentModelLabel;
}

export function isActivePiModel(m: ModelOption): boolean {
	return (
		!state.extensionStatusLabels["claude-sticky"] &&
		m.id === state.currentModelId &&
		m.provider === state.currentProvider
	);
}

/**
 * The user's chosen default model for brand-new chats/tabs, read from
 * the Global project's `defaultModelId`/`defaultProvider`/
 * `defaultThinkingLevel` (the single server-authoritative store — set
 * via the model picker's star button, persisted in data/projects.json).
 * Returns null when no default is configured (new chats then fall back
 * to the first available model on the server). `thinking` is optional
 * because the user can set a default model without it being persisted.
 */
export function defaultModelForNewChats(): {
	id: string;
	provider: string;
	thinking?: ThinkingLevel;
} | null {
	const g = state.projects.find((p) => p.id === GLOBAL_PROJECT_ID);
	if (!g?.defaultModelId || !g.defaultProvider) return null;
	return {
		id: g.defaultModelId,
		provider: g.defaultProvider,
		...(g.defaultThinkingLevel ? { thinking: g.defaultThinkingLevel } : {}),
	};
}

/**
 * Friendly label for the model that actually generates spoken text in a
 * voice reply: the configured `VOICE_REWRITE_MODEL` override if set,
 * else the session model. The override arrives as a raw "provider/modelId"
 * string from /api/health; we resolve it to the model list's display name
 * when possible, falling back to the raw string. Used by the TTS banner so
 * it names the rewrite model (e.g. "Gemini 3 Flash") rather than the
 * session model (e.g. "GLM-5.2") that isn't doing the work.
 */
export function voiceRewriteLabel(): string {
	const override = state.voiceRewriteModel;
	if (!override) return state.currentModelLabel;
	const slash = override.indexOf("/");
	const provider = slash > 0 ? override.slice(0, slash) : "";
	const modelId = slash > 0 && slash < override.length - 1 ? override.slice(slash + 1) : override;
	const opt = state.availableModels.find((m) => m.provider === provider && m.id === modelId);
	return opt?.name ?? override;
}
