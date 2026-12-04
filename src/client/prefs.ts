/**
 * Client preference persistence.
 *
 * Some UI settings are purely client-side — the server knows nothing
 * about them, so on a page refresh they would reset to their defaults.
 * TTS settings are keyed per pi session, while display settings are
 * device-local defaults. This means a new chat on this device keeps the
 * user's display choice, but another device starts with the defaults.
 *
 * What's persisted here (client-owned only):
 *   - ttsSpeed   (playback rate, per session)
 *   - showThinking / showToolCalls (device-local display defaults)
 *
 * What is NOT persisted here:
 *   - model + thinking level. Those are server-authoritative (the pi
 *     session owns them; setModel/setThinking change the running agent
 *     and the server reports them back on `ready`). They survive a
 *     refresh via the server as long as you reattach to the same
 *     session (/s/<id> in the URL). Persisting them client-side would
 *     risk fighting the server across devices (pick model A on phone,
 *     desktop's stale localStorage would override).
 *
 * Keys: `acb:prefs:<sessionId>` for session settings and
 * `acb:prefs:display-defaults` for device-local display settings.
 * Failures (private mode, quota, corrupt JSON) are swallowed — prefs
 * are a nicety, never a correctness requirement.
 */

import { parseThemePreference, type ThemePreference } from "./theme.js";
import { parseVoiceMode, type VoiceMode } from "./voice-mode.js";

const PREFIX = "acb:prefs:";
/** Device-wide (per browser) prefs. Exported so the `storage` listener in
 * main.ts can recognise a change made by another tab. */
export const DISPLAY_DEFAULTS_KEY = "acb:prefs:display-defaults";

export interface SessionPrefs {
	ttsSpeed?: number;
	/** Legacy fields retained so old per-session prefs can be migrated. */
	showThinking?: boolean;
	showToolCalls?: boolean;
}

interface DisplayPrefs {
	showThinking?: boolean;
	showToolCalls?: boolean;
	voiceMode?: VoiceMode | boolean;
	voiceAutoStop?: boolean;
	theme?: ThemePreference;
	enterToSend?: boolean | null;
}

function key(sessionId: string): string {
	return `${PREFIX}${sessionId}`;
}

/** Load the stored prefs for a session. Returns {} if none/corrupt. */
export function loadPrefs(sessionId: string): SessionPrefs {
	if (!sessionId) return {};
	try {
		const raw = localStorage.getItem(key(sessionId));
		if (!raw) return {};
		const parsed = JSON.parse(raw) as SessionPrefs;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

/** Merge-update the stored prefs for a session (only non-null fields stick). */
export function savePrefs(sessionId: string, prefs: SessionPrefs): void {
	if (!sessionId) return;
	try {
		const merged = { ...loadPrefs(sessionId), ...prefs };
		localStorage.setItem(key(sessionId), JSON.stringify(merged));
	} catch {
		/* localStorage unavailable or full — ignore */
	}
}

function loadDisplayDefaults(): DisplayPrefs {
	try {
		const raw = localStorage.getItem(DISPLAY_DEFAULTS_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as DisplayPrefs;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function saveDisplayDefaults(prefs: DisplayPrefs): void {
	try {
		const merged = { ...loadDisplayDefaults(), ...prefs };
		localStorage.setItem(DISPLAY_DEFAULTS_KEY, JSON.stringify(merged));
	} catch {
		/* localStorage unavailable or full — ignore */
	}
}

// ── state glue ─────────────────────────────────────────────────────
// These bridge the raw load/save above to the app's singleton state.
// Kept here so the persistence concern lives in one module; main.ts and
// the pickers just call applySessionPrefs() / saveSessionPrefs().

import { DEFAULT_TTS_SPEED, state } from "./state.js";

/** True on touch-primary devices (phones/tablets) where Enter should stay a newline by default. */
export function isCoarsePointerDevice(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia("(pointer: coarse)").matches;
}

/** Whether plain Enter should submit the composer (Shift+Enter inserts a newline). */
export function effectiveEnterToSend(): boolean {
	if (typeof state.enterToSend === "boolean") return state.enterToSend;
	return !isCoarsePointerDevice();
}

/** Load device-wide display defaults before a session id is known (e.g. at boot). */
export function applyDeviceDisplayPrefs(): void {
	const display = loadDisplayDefaults();
	state.voiceMode = parseVoiceMode(display.voiceMode);
	state.voiceAutoStop = typeof display.voiceAutoStop === "boolean" ? display.voiceAutoStop : true;
	state.theme = parseThemePreference(display.theme);
	state.enterToSend = typeof display.enterToSend === "boolean" ? display.enterToSend : null;
	if (typeof display.showThinking === "boolean") state.showThinking = display.showThinking;
	if (typeof display.showToolCalls === "boolean") state.showToolCalls = display.showToolCalls;
}

/**
 * Load the current session's stored prefs into `state`. Call whenever
 * state.sessionId changes (boot URL-read, ready, transcript). TTS prefs
 * are session-specific; display prefs come from this device's defaults.
 * A legacy per-session display preference is used once as a migration
 * fallback, preserving the user's existing choice on first load.
 */
export function applySessionPrefs(): void {
	const id = state.sessionId;
	const prefs = id ? loadPrefs(id) : {};
	state.ttsSpeed =
		typeof prefs.ttsSpeed === "number" && Number.isFinite(prefs.ttsSpeed)
			? Math.min(1.4, Math.max(0.5, prefs.ttsSpeed))
			: DEFAULT_TTS_SPEED;
	if (!id) return;

	// Defaults are deliberately hidden. Reset before loading so switching to
	// a session cannot inherit transient choices from the previous session.
	state.showThinking = false;
	state.showToolCalls = false;
	const display = loadDisplayDefaults();
	state.voiceMode = parseVoiceMode(display.voiceMode);
	state.voiceAutoStop = typeof display.voiceAutoStop === "boolean" ? display.voiceAutoStop : true;
	state.theme = parseThemePreference(display.theme);
	state.enterToSend = typeof display.enterToSend === "boolean" ? display.enterToSend : null;
	const hasLegacyDisplay =
		typeof prefs.showThinking === "boolean" || typeof prefs.showToolCalls === "boolean";
	if (typeof display.showThinking === "boolean") state.showThinking = display.showThinking;
	else if (typeof prefs.showThinking === "boolean") state.showThinking = prefs.showThinking;
	if (typeof display.showToolCalls === "boolean") state.showToolCalls = display.showToolCalls;
	else if (typeof prefs.showToolCalls === "boolean") state.showToolCalls = prefs.showToolCalls;

	// Migrate the first legacy session preference encountered to the device
	// defaults, so the setting is not lost when upgrading this client.
	if (!Object.keys(display).length && hasLegacyDisplay) {
		saveDisplayDefaults({
			showThinking: state.showThinking,
			showToolCalls: state.showToolCalls,
		});
	}
}

/** Persist the current client-owned prefs. Display settings are device-wide,
 * so this remains useful even before a new session has received its id. */
export function saveSessionPrefs(): void {
	saveDisplayDefaults({
		showThinking: state.showThinking,
		showToolCalls: state.showToolCalls,
		voiceMode: state.voiceMode,
		voiceAutoStop: state.voiceAutoStop,
		theme: state.theme,
		enterToSend: state.enterToSend,
	});
}

export function savePlaybackSpeed(): void {
	const id = state.sessionId;
	if (id) savePrefs(id, { ttsSpeed: state.ttsSpeed });
}

/** Re-read the device-wide voice mode. Voice mode is stored once per
 * browser, so another tab can flip it while this one is open; the `storage`
 * listener in main.ts calls this before repainting. */
export function reloadVoiceMode(): void {
	state.voiceMode = parseVoiceMode(loadDisplayDefaults().voiceMode);
}

/** Re-read all device-wide display prefs when another tab updates localStorage. */
export function reloadDisplayPrefs(): void {
	const display = loadDisplayDefaults();
	state.voiceMode = parseVoiceMode(display.voiceMode);
	state.voiceAutoStop = typeof display.voiceAutoStop === "boolean" ? display.voiceAutoStop : true;
	state.theme = parseThemePreference(display.theme);
	state.enterToSend = typeof display.enterToSend === "boolean" ? display.enterToSend : null;
	if (typeof display.showThinking === "boolean") state.showThinking = display.showThinking;
	if (typeof display.showToolCalls === "boolean") state.showToolCalls = display.showToolCalls;
}
