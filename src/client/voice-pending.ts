/**
 * Pure decisions behind a pending spoken-variant request (a Long/Med/Short press
 * or voice mode's automatic Long): which arriving voice-reply answers it, and
 * which finished reply voice mode should speak. DOM-free so it can be unit-tested.
 */

import type { PersistedMessage } from "./state.js";

export type VoiceVariant = "long" | "medium" | "short";
type Answer = Extract<PersistedMessage, { kind: "assistant" }>;

/** One or more spoken variants and the ID of their source Pi entry. */
export interface VoiceReplyDetails {
	long?: string;
	medium?: string;
	short?: string;
	entryId?: string;
	/** Read-only compatibility with older transcripts. */
	match?: string;
}

/** Use exactly the same merge for live and replay; never fall back on an explicit miss. */
export function mergeVoiceReply(
	messages: readonly PersistedMessage[],
	details: VoiceReplyDetails,
	inactive = false,
): Answer | undefined {
	let target: Answer | undefined;
	const legacyMatch = typeof details.match === "string" ? normalise(details.match) : "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const row = messages[i];
		if (row.kind !== "assistant") continue;
		if (details.entryId !== undefined) {
			if (!details.entryId || row.entryId !== details.entryId) continue;
		} else {
			if (Boolean(row.inactiveBranch) !== inactive || !row.text.trim()) continue;
			if (
				details.match !== undefined &&
				(!legacyMatch || !normalise(row.text).startsWith(legacyMatch))
			)
				continue;
			if (details.match === undefined) {
				target = row; // Old unaddressed records meant the latest reply.
				break;
			}
		}
		if (target) return undefined; // Ambiguous legacy hint or malformed duplicated entry ID.
		target = row;
	}
	if (target) {
		if (typeof details.long === "string") target.voiceLong = details.long;
		if (typeof details.medium === "string") target.voiceMedium = details.medium;
		if (typeof details.short === "string") target.voiceShort = details.short;
	}
	return target;
}

function normalise(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Text to speak when `details` answers the pending request, else null: nothing
 * pending (cancelled, or voice mode turned off), a different variant, or a reply
 * the extension tied to another row than the one pressed.
 */
export function pendingReplyText(
	pending: { variant: VoiceVariant | null; entryId: string | null },
	details: VoiceReplyDetails,
): string | null {
	if (!pending.variant || !pending.entryId || details.entryId !== pending.entryId) return null;
	const spoken = details[pending.variant];
	return typeof spoken === "string" ? spoken.trim() || null : null;
}

/**
 * Timestamp of the run's final assistant event if it finished with speakable
 * text; the live turn, not this timestamp, supplies the persisted entry ID.
 */
export function voiceableReplyStamp(messages: unknown): number | null {
	if (!Array.isArray(messages)) return null;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as {
			role?: string;
			stopReason?: string;
			timestamp?: number;
			content?: unknown;
		};
		if (m?.role !== "assistant") continue;
		if (m.stopReason === "error" || m.stopReason === "aborted") return null;
		const hasText =
			Array.isArray(m.content) &&
			m.content.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim());
		return hasText && typeof m.timestamp === "number" ? m.timestamp : null;
	}
	return null;
}
