/**
 * Tests for the transcript → PersistedMessage projection.
 *
 * The headline case: a session interrupted mid-turn (assistant message
 * ending in `toolUse` with no `toolResult` ever written) must render
 * those tool calls as `interrupted`, NOT as the indefinite "running…"
 * spinner. Before the fix, the 1:1 projection dropped the assistant's
 * toolCall blocks entirely and emitted a row per toolResult — so
 * dangling calls silently vanished, and if pi re-emitted them live on
 * resume they spun forever.
 */
import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { projectDisplayNote, projectTranscript } from "../src/client/project.js";

/** Helper: build a user message. */
function user(text: string): Message {
	return {
		role: "user",
		content: [{ type: "text", text }],
	} as unknown as Message;
}

/** Helper: build an assistant message with arbitrary content blocks. */
function assistant(blocks: unknown[]): Message {
	return {
		role: "assistant",
		content: blocks,
	} as unknown as Message;
}

/** Helper: build a toolResult message. */
function toolResult(toolCallId: string, toolName: string, text: string, isError = false): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
	} as unknown as Message;
}

describe("projectTranscript", () => {
	it("restores rewrites on the exact entry, even when two answers start identically", () => {
		const answer = (id: string) => ({
			...assistant([{ type: "text", text: '"Done" is what it printed.' }]),
			_acbEntryId: id,
		});
		const reply = (details: unknown) =>
			({ role: "custom", customType: "voice-reply", details }) as unknown as Message;
		const out = projectTranscript([
			answer("older"),
			answer("newer"),
			reply({ entryId: "older", short: "short first" }),
			reply({ entryId: "older", medium: "medium first" }),
			reply({ entryId: "lost", short: "must not appear" }),
		]);
		expect(out[0]).toMatchObject({
			entryId: "older",
			voiceShort: "short first",
			voiceMedium: "medium first",
		});
		expect(out[1]).not.toHaveProperty("voiceShort");
	});

	it("restores legacy hinted rewrites only on an unambiguous match", () => {
		const reply = (details: unknown) =>
			({ role: "custom", customType: "voice-reply", details }) as unknown as Message;
		const out = projectTranscript([
			assistant([{ type: "text", text: "Earlier answer" }]),
			assistant([{ type: "text", text: "Earlier alternative" }]),
			assistant([{ type: "text", text: "Newest" }]),
			reply({ match: "earlier answer", short: "correct earlier" }),
			reply({ match: "Earlier", short: "ambiguous" }),
			reply({ match: "Missing", short: "must not appear" }),
			reply({ medium: "legacy latest" }),
		]);
		expect(out[0]).toHaveProperty("voiceShort", "correct earlier");
		expect(out[1]).not.toHaveProperty("voiceShort");
		expect(out[2]).toHaveProperty("voiceMedium", "legacy latest");
		expect(out[2]).not.toHaveProperty("voiceShort");
	});

	it("projects user and assistant text/thinking", () => {
		const out = projectTranscript([
			user("hello"),
			assistant([
				{ type: "thinking", thinking: "pondering" },
				{ type: "text", text: "hi there" },
			]),
		]);
		expect(out).toEqual([
			{ kind: "user", text: "hello", seq: 1 },
			{ kind: "assistant", text: "hi there", thinking: "pondering", seq: 2 },
		]);
	});

	it("does not count custom messages in the fork ordinal", () => {
		const custom = { role: "custom", customType: "voice-reply", details: { short: "s" } };
		const out = projectTranscript([
			user("q1"),
			assistant([{ type: "text", text: "a1" }]),
			custom as unknown as Message,
			custom as unknown as Message,
			user("q2"),
			assistant([{ type: "text", text: "a2" }]),
		]);
		expect(out.map((r) => (r.kind === "user" || r.kind === "assistant" ? r.seq : null))).toEqual([
			1, 2, 3, 4,
		]);
	});

	it("correlates a toolCall with its toolResult by id and keeps real args", () => {
		const out = projectTranscript([
			user("list files"),
			assistant([
				{ type: "text", text: "running ls" },
				{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
			]),
			toolResult("call_1", "bash", "file_a\nfile_b"),
		]);
		expect(out).toEqual([
			{ kind: "user", text: "list files", seq: 1 },
			{ kind: "assistant", text: "running ls", thinking: "", seq: 2 },
			{
				kind: "tool",
				name: "bash",
				args: { command: "ls" },
				result: "file_a\nfile_b",
				isError: false,
			},
		]);
	});

	it("does NOT duplicate tool rows — one row per toolCall, not per toolResult", () => {
		const out = projectTranscript([
			assistant([{ type: "toolCall", id: "x", name: "bash", arguments: {} }]),
			toolResult("x", "bash", "done"),
		]);
		const toolRows = out.filter((m) => m.kind === "tool");
		expect(toolRows).toHaveLength(1);
	});

	it("marks dangling tool calls (no result) as interrupted, not running", () => {
		// This is the interrupted-session bug: the assistant turn ended in
		// toolUse but the session died before any toolResult was written.
		const out = projectTranscript([
			user("search the web"),
			assistant([
				{ type: "text", text: "let me search" },
				{ type: "toolCall", id: "dangling", name: "web_search", arguments: { query: "x" } },
			]),
			// NOTE: no toolResult for "dangling"
		]);
		expect(out).toEqual([
			{ kind: "user", text: "search the web", seq: 1 },
			{ kind: "assistant", text: "let me search", thinking: "", seq: 2 },
			{
				kind: "tool",
				name: "web_search",
				args: { query: "x" },
				interrupted: true,
			},
		]);
		// Critical: the dangling row must NOT carry a result and must NOT
		// be left as a bare {kind:"tool"} (which the renderer would paint
		// as the indefinite "running…" spinner).
		const tool = out[2];
		if (tool.kind !== "tool") throw new Error("expected tool row");
		expect(tool.result).toBeUndefined();
		expect(tool.interrupted).toBe(true);
	});

	it("handles multiple toolCalls where some completed and some dangled", () => {
		const out = projectTranscript([
			assistant([
				{ type: "toolCall", id: "ok", name: "bash", arguments: { command: "pwd" } },
				{ type: "toolCall", id: "hung", name: "web_search", arguments: { query: "q" } },
			]),
			toolResult("ok", "bash", "/home"),
		]);
		const tools = out.filter((m) => m.kind === "tool");
		expect(tools).toHaveLength(2);
		const [a, b] = tools as Extract<
			{ kind: "tool"; interrupted?: boolean; result?: string },
			{ kind: "tool" }
		>[];
		expect(a.result).toBe("/home");
		expect(a.interrupted).toBeUndefined();
		expect(b.result).toBeUndefined();
		expect(b.interrupted).toBe(true);
	});

	it("preserves isError from the toolResult", () => {
		const out = projectTranscript([
			assistant([{ type: "toolCall", id: "e", name: "bash", arguments: {} }]),
			toolResult("e", "bash", "boom", true),
		]);
		const tool = out[1];
		if (tool.kind !== "tool") throw new Error("expected tool");
		expect(tool.isError).toBe(true);
	});

	it("rebuilds a Claude Code prompt as a tagged user bubble", () => {
		const out = projectTranscript([
			{
				role: "custom",
				customType: "claude-prompt",
				content: "book the dentist",
				details: { target: "Claude Code" },
				timestamp: 42,
			} as unknown as Message,
			{ role: "custom", customType: "note", content: "booked" } as unknown as Message,
		]);
		expect(out[0]).toEqual({
			kind: "user",
			text: "book the dentist",
			ts: 42,
			via: "Claude Code",
		});
		expect(out[1]).toMatchObject({ kind: "note", text: "booked" });
	});

	it("shows a Claude Code reply once when its assistant mirror is saved", () => {
		const note = { role: "custom", customType: "note", content: "booked" } as unknown as Message;
		const mirror = {
			role: "assistant",
			provider: "claude-code",
			content: [{ type: "text", text: "booked" }],
		} as unknown as Message;
		for (const order of [
			[note, mirror],
			[mirror, note],
		]) {
			const out = projectTranscript(order);
			expect(out.map((row) => row.kind)).toEqual(["assistant"]);
		}
		// Without a mirror (live session, pi not yet saved) the note stays.
		expect(projectTranscript([note]).map((row) => row.kind)).toEqual(["note"]);
	});

	it("renders worker reports as answers even beside a Claude Code assistant mirror", () => {
		const mirror = {
			role: "assistant",
			provider: "claude-code",
			content: [{ type: "text", text: "booked" }],
		} as unknown as Message;
		const telly = {
			role: "custom",
			customType: "note",
			content: "✅ Worker done: Book dentist\n\nbooked",
			details: { source: "delegate-telegram", worker: "w-1", seq: 1 },
		} as unknown as Message;
		const out = projectTranscript([mirror, telly]);
		expect(out.map((row) => row.kind)).toEqual(["assistant", "assistant"]);
		expect(out[1]).toMatchObject({ kind: "assistant", text: telly.content, seq: 1 });
	});

	it("uses the same report projection live and on replay, without consuming a fork ordinal", () => {
		const report = {
			content: "✅ Worker done: Fix page\n\nChecked and fixed.",
			timestamp: 1000,
			details: { source: "delegate-telegram" },
		};
		const out = projectTranscript([
			user("Fix page"),
			{ role: "custom", customType: "note", ...report } as unknown as Message,
			user("Next request"),
		]);
		expect(out[1]).toEqual(projectDisplayNote(report, 1));
		expect(out[1]).toMatchObject({ kind: "assistant", seq: 1, ts: 1000, thinking: "" });
		expect(out[2]).toMatchObject({ kind: "user", seq: 2 });
		for (const source of ["delegate", "imggen", undefined]) {
			expect(projectDisplayNote({ ...report, details: { source } }, 1).kind).toBe("note");
		}
	});

	it("attaches replayed voice variants to the report rather than the preceding assistant", () => {
		const out = projectTranscript([
			assistant([{ type: "text", text: "Earlier answer" }]),
			{
				role: "custom",
				customType: "note",
				content: "Full report",
				details: { source: "delegate-telegram" },
			} as unknown as Message,
			{
				role: "custom",
				customType: "voice-reply",
				details: { short: "Spoken report" },
			} as unknown as Message,
		]);
		expect(out[1]).toMatchObject({ kind: "assistant", voiceShort: "Spoken report" });
		expect(out[0]).not.toHaveProperty("voiceShort");
	});

	it("marks inactive branch divider notes as structural", () => {
		const out = projectTranscript([
			{
				role: "user",
				content: [{ type: "text", text: "old" }],
				_acbInactiveBranch: true,
			} as unknown as Message,
			user("current"),
		]);
		expect(out[0]).toMatchObject({ kind: "note", structural: true });
		expect(out[2]).toMatchObject({ kind: "note", structural: true });
	});

	it("returns an empty array for an empty transcript", () => {
		expect(projectTranscript([])).toEqual([]);
	});
});
