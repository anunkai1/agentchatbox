import { stripPiImageMeta } from "../shared/content.js";
import type { PersistedMessage } from "./state.js";

type User = Extract<PersistedMessage, { kind: "user" }>;
export interface DisplayChange {
	message: PersistedMessage;
	added: boolean;
}

/** Display metadata only: never submits, retries or authorises a request. */
export function relayVoiceDisplay(
	messages: PersistedMessage[],
	context: { id: string; user?: string; heard?: string },
	ts?: number,
): DisplayChange[] {
	const changes: DisplayChange[] = [];
	if (
		typeof context.user === "string" &&
		!messages.some((m) => m.kind === "user" && m.relayVoiceId === context.id)
	) {
		const message: User = {
			kind: "user",
			text: context.user,
			via: "Voice",
			relayVoiceId: context.id,
			ts,
		};
		messages.push(message);
		changes.push({ message, added: true });
	}
	if (typeof context.heard === "string" && context.heard.trim()) {
		const previous = messages.find((m) => m.kind === "note" && m.relayVoiceId === context.id);
		if (previous?.kind === "note") {
			if (previous.text !== context.heard) {
				previous.text = context.heard;
				changes.push({ message: previous, added: false });
			}
		} else {
			const message: PersistedMessage = {
				kind: "note",
				text: context.heard,
				ts,
				relayVoiceId: context.id,
				voicePlayback: true,
			};
			messages.push(message);
			changes.push({ message, added: true });
		}
	}
	return changes;
}

/**
 * Normalise server-rewritten attachment links (`/uploads/...`, `upload:...`,
 * or filesystem paths) and Pi's appended `[Image: ...]` coordinate notes so
 * an echoed user/steer message matches the browser's optimistic bubble.
 */
export function normalizeUserMessageText(text: string): string {
	return stripPiImageMeta(text)
		.replace(
			/!?\[(image|file):\s*([^\]]*)\]\((?:upload:|[^()\s]*[\\/])([A-Za-z0-9._-]+)\)/g,
			(_full, kind: string, label: string, filename: string) =>
				`[${kind}: ${label.trim()}](upload:${filename})`,
		)
		.replace(/(?:\r?\n)+\[Image:[^\n]*\]/g, "")
		.trim();
}

type Steer = Extract<PersistedMessage, { kind: "steer" }>;
export interface SteerQueueReconcile {
	pendingCount: number;
	added: Steer[];
	dequeued: string[];
}

/**
 * Reconcile optimistic steering bubbles against Pi's complete pending queue.
 * A transcript rebuild drops optimistic bubbles because undelivered
 * instructions are not on disk yet; restore them from this snapshot, matching
 * normalised occurrences so attachment URL rewrites (`/uploads/...` →
 * `upload:...` or a disk path) neither mark a queued bubble delivered early nor
 * paint a duplicate copy underneath it.
 */
export function reconcileSteerMessages(
	messages: PersistedMessage[],
	serverSteering: unknown[],
): SteerQueueReconcile {
	const pending = serverSteering
		.filter((text): text is string => typeof text === "string")
		.map((text) => ({ text, normalized: normalizeUserMessageText(text) }));
	const pendingCount = pending.length;
	const dequeued: string[] = [];
	// Pi removes equal instructions from the front of its queue. Match the
	// remaining occurrences from the end so the first equal row is delivered first.
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.kind !== "steer" || m.delivered) continue;
		const normalized = normalizeUserMessageText(m.text);
		let index = -1;
		for (let j = pending.length - 1; j >= 0; j--) {
			if (pending[j].normalized === normalized) {
				index = j;
				break;
			}
		}
		if (index >= 0) pending.splice(index, 1);
		else {
			m.delivered = true;
			dequeued.unshift(m.text);
		}
	}
	const added: Steer[] = [];
	for (const entry of pending) {
		const msg: Steer = { kind: "steer", text: entry.text, delivered: false };
		messages.push(msg);
		added.push(msg);
	}
	return { pendingCount, added, dequeued };
}

/** Join an authoritative Pi echo to its optimistic/recognised input once. */
export function userMessageDisplay(
	messages: PersistedMessage[],
	text: string,
	seq: number,
	ts?: number,
	dequeuedSteers: string[] = [],
): DisplayChange | null {
	const cleanText = stripPiImageMeta(text);
	const normalized = normalizeUserMessageText(cleanText);
	// Pi drains its steering queue immediately before the corresponding user
	// event. Only match that delivery, not arbitrary older steer bubbles.
	const steering = dequeuedSteers.findIndex(
		(queued) => normalizeUserMessageText(queued) === normalized,
	);
	if (steering >= 0) {
		dequeuedSteers.splice(steering, 1);
		return null;
	}
	const pending = messages.find(
		(m): m is User =>
			m.kind === "user" &&
			(!m.via || Boolean(m.relayVoiceId)) &&
			m.seq === undefined &&
			normalizeUserMessageText(m.text) === normalized,
	);
	if (pending) {
		pending.seq = seq;
		pending.ts = ts;
		return { message: pending, added: false };
	}
	const message: User = { kind: "user", text: cleanText, seq, ts };
	messages.push(message);
	return { message, added: true };
}
