/** Voice request and playback journalling belong in Pi, not the browser/ACB server. */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OmniAttachment, RelayEvent } from "../../src/shared/relay.js";
import type { OmniTool } from "./omni.js";

export const VOICE_CONTEXT = "acb-relay-voice-context";
export const VOICE_REQUEST = "acb-relay-voice-request";
export const VOICE_RESULT = "acb-relay-voice-result";
const ID = /^[a-zA-Z0-9-]{1,80}$/;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
interface Context {
	id: string;
	user?: string;
	heard?: string;
}
interface Request {
	id: string;
	text: string;
	tool?: OmniTool;
	attachments?: OmniAttachment[];
}
interface Result {
	id: string;
	text: string;
	error?: boolean;
	report?: boolean;
	uncertain?: boolean;
}

function textOf(message: { content?: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((p) => p?.type === "text")
		.map((p) => p.text ?? "")
		.join("");
}
function boundedHistory(values: unknown[], limit: number): string {
	const recent = values.slice(-12);
	while (recent.length && Buffer.byteLength(JSON.stringify(recent), "utf8") > limit) recent.shift();
	return JSON.stringify(recent);
}
function resultEvent(result: Result): Extract<RelayEvent, { kind: "voice_result" }> {
	return {
		kind: "voice_result",
		id: result.id,
		text: result.text,
		...(result.error ? { error: true } : {}),
		...(result.report ? { report: true } : {}),
	};
}

export class RelayVoiceJournal {
	private contexts = new Map<string, Context>();
	private requests = new Map<string, Result | undefined>();
	private queue: Request[] = [];
	private active?: Request;
	private reply = "";
	private replyFailed = false;
	private enabled = false;
	private uncertain = false;
	constructor(
		private pi: ExtensionAPI,
		private emit: (event: RelayEvent) => void,
		private flush: (ctx: ExtensionContext) => void,
	) {}

	enable(): void {
		this.enabled = true;
	}
	hasUncertain(): boolean {
		return this.uncertain;
	}
	activeTool(): OmniTool | undefined {
		return this.active?.tool;
	}
	restore(ctx: ExtensionContext): void {
		this.contexts.clear();
		this.requests.clear();
		this.queue = [];
		this.active = undefined;
		this.reply = "";
		this.replyFailed = false;
		this.enabled = false;
		this.uncertain = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			const data = entry.data as Context & Result;
			if (!data || !ID.test(data.id ?? "")) continue;
			if (entry.customType === VOICE_CONTEXT) this.remember(data);
			if (entry.customType === VOICE_REQUEST) this.requests.set(data.id, undefined);
			if (entry.customType === VOICE_RESULT) {
				this.requests.set(data.id, data);
				if (data.uncertain) this.uncertain = true;
			}
		}
		if (this.contexts.size > 0 || this.requests.size > 0) this.enabled = true;
		// Never replay a pending/uncertain owner request after restart or reattachment;
		// resolve it once as uncertain so MiniCPM and the UI see the truthful state.
		let resolvedUncertain = false;
		for (const [id, previous] of this.requests) {
			if (previous) continue;
			const result: Result = {
				id,
				text: "Previous voice request is uncertain after a restart and was not replayed. Check the saved chat and work before repeating it.",
				error: true,
				uncertain: true,
			};
			this.pi.appendEntry(VOICE_RESULT, result);
			this.requests.set(id, result);
			this.uncertain = true;
			resolvedUncertain = true;
			this.emit(resultEvent(result));
		}
		if (resolvedUncertain) this.flush(ctx);
	}
	private remember(value: Context): void {
		this.contexts.set(value.id, { ...this.contexts.get(value.id), ...value });
		while (this.contexts.size > 20) this.contexts.delete(this.contexts.keys().next().value!);
	}
	history(): string {
		return boundedHistory([...this.contexts.values()], 3500);
	}
	runStarted(): void {
		this.reply = "";
		this.replyFailed = false;
	}
	observe(message: { role: string; content?: unknown; stopReason?: string }): void {
		if (message.role !== "assistant") return;
		if (message.stopReason === "toolUse") {
			this.reply = "";
			this.replyFailed = true;
			return;
		}
		this.replyFailed = message.stopReason === "error" || message.stopReason === "aborted";
		const text = textOf(message);
		this.reply =
			Buffer.byteLength(text, "utf8") > 7000
				? "Pi produced a long response. Read the full saved chat before acting; it has not all been spoken."
				: text;
	}
	private materialise(ctx: ExtensionContext, text: string): void {
		const file = ctx.sessionManager.getSessionFile();
		if (!file) throw new Error("Voice history requires a saved Pi Relay session");
		if (existsSync(file)) return;
		// As in /voicetest, persist the first real utterance before dispatch so SessionManager flushes VOICE_REQUEST.
		const sink = ctx.sessionManager as unknown as { appendMessage?: (message: unknown) => unknown };
		if (!sink.appendMessage)
			throw new Error("Voice transcripts cannot be saved: Pi's session API changed");
		sink.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
		if (!existsSync(file)) throw new Error("Voice transcript could not be saved");
	}
	async handle(action: string, id: string, encoded: string, ctx: ExtensionContext): Promise<void> {
		this.enabled = true;
		if (!ID.test(id ?? "") || !/^[A-Za-z0-9_-]{1,24000}$/.test(encoded))
			throw new Error("Invalid voice bridge message");
		const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
		if (!payload || typeof payload !== "object" || Array.isArray(payload))
			throw new Error("Invalid voice bridge payload");
		if (action === "voice-context" || action === "voice-heard") {
			const max = action === "voice-context" ? 4000 : 16000;
			if (
				Object.keys(payload).join() !== "text" ||
				typeof payload.text !== "string" ||
				payload.text.length > max
			)
				throw new Error("Invalid voice transcript");
			if (action === "voice-context" && this.contexts.get(id)?.user === undefined) {
				this.materialise(ctx, payload.text);
			}
			const value = { id, [action === "voice-context" ? "user" : "heard"]: payload.text };
			this.pi.appendEntry(VOICE_CONTEXT, value);
			this.remember(value);
			const saved = ctx.sessionManager.getSessionFile();
			if (saved && existsSync(saved))
				this.emit({ kind: "voice_context", ...this.contexts.get(id)! });
			return; // Context is historical evidence; never an owner run/approval.
		}
		if (action !== "voice-request" || Object.keys(payload).length)
			throw new Error("Invalid voice hand-off");
		this.submit(ctx, id, this.contexts.get(id)?.user);
	}
	/** Omni sends only routed turns. Never journal ambient conversation or tool arguments. */
	submit(
		ctx: ExtensionContext,
		id: string,
		input?: string,
		tool?: OmniTool,
		attachments?: OmniAttachment[],
	): void {
		this.enabled = true;
		if (!ID.test(id ?? "")) throw new Error("Invalid voice request ID");
		if (this.requests.has(id)) {
			const previous = this.requests.get(id);
			if (previous) this.emit(resultEvent(previous));
			else if (this.active?.id === id || this.queue.some((r) => r.id === id))
				this.emit({ kind: "voice_pending", id });
			else
				this.emit({
					kind: "voice_result",
					id,
					error: true,
					text: "Previous voice submission is uncertain. Inspect the saved chat and work before repeating it.",
				});
			return;
		}
		const text = input?.trim();
		if (!text || text.length > 4000)
			throw new Error("No owner utterance or input too long; nothing submitted to Pi");
		this.materialise(ctx, text);
		if (this.queue.length >= 8) throw new Error("Request queue is full; nothing submitted");
		const request: Request = {
			id,
			text,
			...(tool ? { tool } : {}),
			...(attachments?.length ? { attachments } : {}),
		};
		this.pi.appendEntry(VOICE_REQUEST, request);
		this.flush(ctx);
		this.requests.set(id, undefined);
		this.queue.push(request);
		this.emit({ kind: "voice_pending", id });
		this.pump(ctx);
	}
	private buildUserContent(request: Request) {
		if (!request.attachments?.length) return request.text;
		const uploadsDir =
			process.env.ACB_UPLOADS_DIR?.trim() ||
			resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "uploads");
		const lines = [request.text];
		const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
		for (const att of request.attachments) {
			const basename = att.url.slice("/uploads/".length);
			const absPath = join(uploadsDir, basename);
			const exists = existsSync(absPath);
			if (att.kind === "photo") {
				lines.push(
					`Attached photo: ![image: ${att.filename}](${att.url}) (file: ${absPath}${exists ? "" : " — missing on disk"})`,
				);
				if (exists) {
					try {
						if (statSync(absPath).size <= MAX_INLINE_IMAGE_BYTES) {
							images.push({
								type: "image",
								data: readFileSync(absPath).toString("base64"),
								mimeType: att.mimeType,
							});
						}
					} catch {
						// Fall back to path reference only if the file cannot be read.
					}
				}
			} else {
				lines.push(
					`Attached video clip: [file: ${att.filename}](${att.url}) (file: ${absPath}${exists ? "" : " — missing on disk"})`,
				);
			}
		}
		const fullText = lines.join("\n");
		return images.length ? [{ type: "text" as const, text: fullText }, ...images] : fullText;
	}
	private pump(ctx: ExtensionContext): void {
		if (this.active || !ctx.isIdle()) return;
		const next = this.queue.shift();
		if (!next) return;
		this.active = next;
		this.runStarted();
		// Only the captured owner utterance (plus explicit owner attachments) becomes input, never playback evidence.
		this.pi.sendUserMessage(this.buildUserContent(next));
	}
	settled(ctx: ExtensionContext): void {
		if (!this.enabled) return;
		const request = this.active;
		if (request || this.reply || this.replyFailed) {
			const error = this.replyFailed || !this.reply;
			const result: Result = {
				id: request?.id ?? `report-${randomUUID()}`,
				text: error
					? "Pi did not finish normally. Inspect the saved chat and work before retrying; completed effects may remain."
					: this.reply,
				...(error ? { error: true } : {}),
				...(!request ? { report: true } : {}),
			};
			this.pi.appendEntry(VOICE_RESULT, result);
			this.flush(ctx);
			if (request) this.requests.set(request.id, result);
			this.emit(resultEvent(result));
		}
		this.active = undefined;
		this.runStarted();
		this.pump(ctx);
	}
}
