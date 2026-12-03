/**
 * session-list.ts — verify the `pi` JSONL parser.
 *
 * `pi` stores sessions as JSONL files under
 *   `~/.pi/agent/sessions/--<cwd>--/<timestamp>_<id>.jsonl`
 * We point PI_CODING_AGENT_SESSION_DIR at a temp dir, write a few
 * fake JSONL files, and check the parser extracts the right
 * summaries and reads back the right messages.
 */

import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let root: string | null = null;
let cwd: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-sessions-"));
	// We pretend the sessions belong to /home/test/project.
	cwd = "/home/test/project";
	mkdirSync(join(root, "--home-test-project--"), { recursive: true });
	mkdirSync(join(root, "--home-other-project--"), { recursive: true });
	process.env.PI_CODING_AGENT_SESSION_DIR = root;
	process.env.AGENTCHATBOX_PINS_FILE = join(root, "pins.json");
});

afterEach(() => {
	if (root) {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
		root = null;
	}
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
	// Reset the pins sidecar override so tests don't bleed into each other.
	delete process.env.AGENTCHATBOX_PINS_FILE;
});

function writeSession(
	cwdDir: string,
	name: string,
	id: string,
	timestamp: string,
	userTexts: string[],
	/** Optional extra lines to append (e.g. session_info for a rename). */
	extraLines: string[] = [],
): void {
	const lines: string[] = [JSON.stringify({ type: "session", version: 3, id, timestamp, cwd })];
	let previous: string | null = null;
	let ordinal = 0;
	for (const text of userTexts) {
		// We add both the user and assistant message so messageCount
		// counts user+assistant. (Real pi JSONL includes tool results
		// too; we keep the fake small.)
		const userId = `${id}-entry-${++ordinal}`;
		const assistantId = `${id}-entry-${++ordinal}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id: userId,
				parentId: previous,
				timestamp,
				message: {
					role: "user",
					content: [{ type: "text", text }],
					timestamp: 1,
				},
			}),
		);
		lines.push(
			JSON.stringify({
				type: "message",
				id: assistantId,
				parentId: userId,
				timestamp,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					timestamp: 2,
				},
			}),
		);
		previous = assistantId;
	}
	for (const extra of extraLines) lines.push(extra);
	writeFileSync(join(root!, cwdDir, name), `${lines.join("\n")}\n`);
}

describe("findPiSessionFile", () => {
	it("scans a directory once, not once for every session in a search sweep", async () => {
		const count = 40;
		for (let i = 0; i < count; i++) {
			writeSession("--home-test-project--", `${i}.jsonl`, `id-${i}`, "2026-06-15T10:00:00Z", []);
		}
		const { findPiSessionFile } = await import("../src/server/session-list.js");
		const parse = vi.spyOn(JSON, "parse");
		try {
			for (let i = 0; i < count; i++) {
				expect(findPiSessionFile(cwd, `id-${i}`)).toBe(
					join(root!, "--home-test-project--", `${i}.jsonl`),
				);
			}
			// One directory scan plus at most one header validation per cached lookup.
			expect(parse.mock.calls.length).toBeLessThanOrEqual(count * 2);
		} finally {
			parse.mockRestore();
		}
	});

	it("discovers additions and relocations without trusting deleted cached paths", async () => {
		const { findPiSessionFile } = await import("../src/server/session-list.js");
		writeSession("--home-test-project--", "old.jsonl", "one", "2026-06-15T10:00:00Z", []);
		expect(findPiSessionFile(cwd, "one")).toBe(join(root!, "--home-test-project--", "old.jsonl"));
		writeSession("--home-test-project--", "added.jsonl", "two", "2026-06-15T10:00:00Z", []);
		expect(findPiSessionFile(cwd, "two")).toBe(join(root!, "--home-test-project--", "added.jsonl"));
		rmSync(join(root!, "--home-test-project--", "old.jsonl"));
		writeSession("--home-test-project--", "moved.jsonl", "one", "2026-06-15T10:00:00Z", []);
		expect(findPiSessionFile(cwd, "one")).toBe(join(root!, "--home-test-project--", "moved.jsonl"));
		rmSync(join(root!, "--home-test-project--", "moved.jsonl"));
		expect(findPiSessionFile(cwd, "one")).toBeNull();
	});

	it("revalidates cached headers when a file is replaced in place", async () => {
		const { findPiSessionFile } = await import("../src/server/session-list.js");
		writeSession("--home-test-project--", "same.jsonl", "old", "2026-06-15T10:00:00Z", []);
		expect(findPiSessionFile(cwd, "old")).not.toBeNull();
		writeSession("--home-test-project--", "same.jsonl", "new", "2026-06-15T10:00:00Z", []);
		expect(findPiSessionFile(cwd, "old")).toBeNull();
		expect(findPiSessionFile(cwd, "new")).toBe(join(root!, "--home-test-project--", "same.jsonl"));
	});
});

describe("listPiSessions", () => {
	it("returns an empty array when the cwd directory does not exist", async () => {
		// Fresh root, no --<cwd>-- subdir at all.
		rmSync(join(root!, "--home-test-project--"), {
			recursive: true,
			force: true,
		});
		const { listPiSessions } = await import("../src/server/session-list.js");
		expect(listPiSessions(cwd)).toEqual([]);
	});

	it("returns sessions newest-first and ignores other-cwd files", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		writeSession(
			"--home-test-project--",
			"2026-06-15T12-00-00_ccc.jsonl",
			"ccc",
			"2026-06-15T12:00:00.000Z",
			["third prompt"],
		);
		writeSession(
			"--home-test-project--",
			"2026-06-15T11-00-00_bbb.jsonl",
			"bbb",
			"2026-06-15T11:00:00.000Z",
			["second prompt"],
		);
		// Other-cwd file — must be filtered out by the cwd check.
		writeSession(
			"--home-other-project--",
			"2026-06-15T13-00-00_other.jsonl",
			"other",
			"2026-06-15T13:00:00.000Z",
			["other cwd prompt"],
		);

		const { listPiSessions } = await import("../src/server/session-list.js");
		const sessions = listPiSessions(cwd);
		expect(sessions.map((s) => s.id)).toEqual(["ccc", "bbb", "aaa"]);
		// The other-cwd session should be filtered out, leaving 3.
		expect(sessions).toHaveLength(3);
		// Title is the first user text.
		expect(sessions[0].title).toBe("third prompt");
		// messageCount counts both user and assistant messages.
		expect(sessions[0].messageCount).toBe(2);
	});

	it("truncates long titles to 60 chars with an ellipsis", async () => {
		const longText = "x".repeat(100);
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_zzz.jsonl",
			"zzz",
			"2026-06-15T10:00:00.000Z",
			[longText],
		);
		const { listPiSessions } = await import("../src/server/session-list.js");
		const sessions = listPiSessions(cwd);
		expect(sessions[0].title.length).toBeLessThanOrEqual(60);
		expect(sessions[0].title.endsWith("…")).toBe(true);
	});

	it("uses a user-set session name (session_info line) over the first-message title", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
			// pi writes this line on set_session_name
			[JSON.stringify({ type: "session_info", id: "aaa", name: "my feature work" })],
		);
		const { listPiSessions } = await import("../src/server/session-list.js");
		const sessions = listPiSessions(cwd);
		expect(sessions[0].title).toBe("my feature work");
	});

	it("lets the last session_info line win (a rename overrides the prior name)", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
			[
				JSON.stringify({ type: "session_info", id: "aaa", name: "old name" }),
				JSON.stringify({ type: "session_info", id: "aaa", name: "new name" }),
			],
		);
		const { listPiSessions } = await import("../src/server/session-list.js");
		const sessions = listPiSessions(cwd);
		expect(sessions[0].title).toBe("new name");
	});

	it("falls back to the first-message title when session_info name is cleared", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
			[
				JSON.stringify({ type: "session_info", id: "aaa", name: "temp" }),
				// Empty string clears the name (matches pi's set_session_name).
				JSON.stringify({ type: "session_info", id: "aaa", name: "" }),
			],
		);
		const { listPiSessions } = await import("../src/server/session-list.js");
		const sessions = listPiSessions(cwd);
		expect(sessions[0].title).toBe("first prompt");
	});

	it("titles a /cc-only chat from its claude-prompt custom message", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_ccc.jsonl",
			"ccc",
			"2026-06-15T10:00:00.000Z",
			[],
			[
				JSON.stringify({
					type: "custom_message",
					customType: "claude-prompt",
					content: 'fix the "login" bug',
					display: true,
					details: { target: "sonnet" },
				}),
				JSON.stringify({ type: "custom_message", customType: "note", content: "done" }),
			],
		);
		const { listPiSessions } = await import("../src/server/session-list.js");
		expect(listPiSessions(cwd)[0].title).toBe('fix the "login" bug');
	});

	it("marks sessions pinned according to the pins sidecar", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["a"],
		);
		writeSession(
			"--home-test-project--",
			"2026-06-15T11-00-00_bbb.jsonl",
			"bbb",
			"2026-06-15T11:00:00.000Z",
			["b"],
		);
		// Point the pins sidecar at a temp file and pin only "aaa".
		const pinsFile = join(root!, "pins.json");
		process.env.AGENTCHATBOX_PINS_FILE = pinsFile;
		const { setPinned } = await import("../src/server/session-pins.js");
		setPinned("aaa", true);

		const { listPiSessions } = await import("../src/server/session-list.js");
		const sessions = listPiSessions(cwd);
		const aaa = sessions.find((s) => s.id === "aaa");
		const bbb = sessions.find((s) => s.id === "bbb");
		expect(aaa?.pinned).toBe(true);
		expect(bbb?.pinned).toBeUndefined();
	});
});

describe("conversation activity times", () => {
	const createdAt = "2026-06-15T10:00:00.000Z";
	const repliedAt = "2026-06-16T12:00:00.000Z";

	function seed(id: string, timestamp = createdAt, extra: Record<string, unknown>[] = []): string {
		writeSession(
			"--home-test-project--",
			`${id}.jsonl`,
			id,
			timestamp,
			["first prompt"],
			extra.map((entry) => JSON.stringify(entry)),
		);
		return join(root!, "--home-test-project--", `${id}.jsonl`);
	}

	it("does not promote a touched or rewritten chat, including after a cache hit", async () => {
		const old = seed("old");
		seed("new", repliedAt);
		const { listPiSessions } = await import("../src/server/session-list.js");
		const before = listPiSessions(cwd);
		expect(before.map((s) => s.id)).toEqual(["new", "old"]);
		expect(listPiSessions(cwd)).toEqual(before); // in-memory cache hit

		utimesSync(old, new Date("2026-10-18"), new Date("2026-10-18"));
		expect(listPiSessions(cwd)).toEqual(before);
		writeFileSync(old, readFileSync(old, "utf8").replace("first prompt", "redacted prompt"));
		const after = listPiSessions(cwd);
		expect(after.map((s) => s.id)).toEqual(["new", "old"]);
		expect(after[1].title).toBe("redacted prompt");
		expect(after[1].modifiedAt).toBe(createdAt);
	});

	it("sorts all listings by actual activity, including a continued older chat", async () => {
		seed("continued", createdAt, [
			{ type: "message", timestamp: repliedAt, message: { role: "assistant", content: "reply" } },
		]);
		seed("newer", "2026-06-16T10:00:00.000Z");
		const { listPiSessions, listAllSessions } = await import("../src/server/session-list.js");
		for (const sessions of [listPiSessions(cwd), listAllSessions([cwd])]) {
			expect(sessions.map((s) => s.id)).toEqual(["continued", "newer"]);
			expect(sessions[0].createdAt).toBe(createdAt);
			expect(sessions[0].modifiedAt).toBe(repliedAt);
		}
	});

	it("updates activity when a new message is appended but not when renamed or moved", async () => {
		const file = seed("continued");
		const { listPiSessions, setPiSessionName, movePiSession } = await import(
			"../src/server/session-list.js"
		);
		expect(listPiSessions(cwd)[0].modifiedAt).toBe(createdAt);
		appendFileSync(
			file,
			`${JSON.stringify({ type: "message", id: "continued-follow-up", parentId: "continued-entry-2", timestamp: repliedAt, message: { role: "user", content: "follow up" } })}\n`,
		);
		expect(listPiSessions(cwd)[0].modifiedAt).toBe(repliedAt);
		expect(setPiSessionName(cwd, "continued", "renamed")).toBe(true);
		expect(listPiSessions(cwd)[0].modifiedAt).toBe(repliedAt);
		expect(movePiSession(cwd, "continued", "/home/other/project")).toBe("moved");
		expect(listPiSessions("/home/other/project")[0].modifiedAt).toBe(repliedAt);
	});

	it("counts /cc custom messages whose timestamps follow their content", async () => {
		seed("claude", createdAt, [
			{
				type: "custom_message",
				customType: "claude-prompt",
				content: 'A prompt with braces {} and a quoted "timestamp"',
				display: true,
				details: { timestamp: "2099-01-01T00:00:00.000Z" },
				timestamp: repliedAt,
			},
			{
				type: "custom_message",
				customType: "claude-reply",
				content: "reply",
				timestamp: "2026-06-16T12:01:00.000Z",
			},
		]);
		const { listPiSessions } = await import("../src/server/session-list.js");
		expect(listPiSessions(cwd)[0].modifiedAt).toBe("2026-06-16T12:01:00.000Z");
	});

	it("ignores metadata, malformed timestamps and older messages appended after a newer one", async () => {
		const file = seed("metadata", createdAt, [
			{ type: "message", timestamp: repliedAt, message: { role: "assistant", content: "reply" } },
			{
				type: "message",
				timestamp: createdAt,
				message: { role: "user", content: "copied history" },
			},
			{
				type: "message",
				timestamp: "not a date",
				message: { role: "assistant", content: "bad time" },
			},
			{ type: "message", message: { role: "user", timestamp: "2099-01-01T00:00:00.000Z" } },
			{ type: "custom_message", timestamp: "invalid", content: "bad time" },
			{ type: "session_info", timestamp: "2099-01-01T00:00:00.000Z", name: "renamed" },
			{ type: "model_change", timestamp: "2099-01-01T00:00:00.000Z" },
			{ type: "custom", timestamp: "2099-01-01T00:00:00.000Z", data: { internal: true } },
		]);
		appendFileSync(file, '{"type":"message","timestamp":'); // torn final write
		const { listPiSessions } = await import("../src/server/session-list.js");
		expect(listPiSessions(cwd)[0].modifiedAt).toBe(repliedAt);
	});

	it("reads the message envelope without parsing giant image payloads", async () => {
		seed("image", createdAt, [
			{
				type: "message",
				timestamp: repliedAt,
				message: {
					role: "user",
					content: [{ type: "image", data: "a".repeat(2 * 1024 * 1024) }],
					timestamp: "2099-01-01T00:00:00.000Z",
				},
			},
		]);
		const parse = vi.spyOn(JSON, "parse");
		try {
			const { listPiSessions } = await import("../src/server/session-list.js");
			expect(listPiSessions(cwd)[0].modifiedAt).toBe(repliedAt);
			expect(parse.mock.calls.some(([text]) => text.length > 1024 * 1024)).toBe(false);
		} finally {
			parse.mockRestore();
		}
	});

	it("uses creation time for empty/legacy chats and freshly forked history", async () => {
		writeSession("--home-test-project--", "empty.jsonl", "empty", createdAt, []);
		seed("legacy"); // no envelope timestamps
		const { listPiSessions, forkPiSession } = await import("../src/server/session-list.js");
		expect(listPiSessions(cwd).every((s) => s.modifiedAt === createdAt)).toBe(true);
		const forkId = forkPiSession(cwd, "legacy", 2);
		const fork = listPiSessions(cwd).find((s) => s.id === forkId)!;
		expect(fork.modifiedAt).toBe(fork.createdAt);
		expect(listPiSessions(cwd)[0].id).toBe(forkId);
	});

	it("rejects persistent summaries from the old file-mtime cache version", async () => {
		const file = seed("cached");
		const st = statSync(file);
		writeFileSync(
			join(root!, ".agentchatbox-session-summaries.json"),
			JSON.stringify({
				version: 2,
				entries: {
					[file]: {
						mtime: st.mtimeMs,
						size: st.size,
						summary: {
							id: "cached",
							cwd,
							createdAt,
							modifiedAt: st.mtime.toISOString(),
							title: "stale title",
							messageCount: 2,
						},
					},
				},
			}),
		);
		vi.resetModules();
		const { listPiSessions } = await import("../src/server/session-list.js");
		expect(listPiSessions(cwd)[0]).toMatchObject({ modifiedAt: createdAt, title: "first prompt" });
	});
});

describe("readPiSessionMessages", () => {
	it("returns an empty array for an unknown session id", async () => {
		const { readPiSessionMessages } = await import("../src/server/session-list.js");
		expect(readPiSessionMessages(cwd, "does-not-exist")).toEqual([]);
	});

	it("returns the message objects in order, skipping non-message entries", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["hi", "follow up"],
		);
		const { readPiSessionMessages } = await import("../src/server/session-list.js");
		const msgs = readPiSessionMessages(cwd, "aaa");
		// 2 user + 2 assistant = 4 messages.
		expect(msgs).toHaveLength(4);
		expect((msgs[0] as { role: string }).role).toBe("user");
		expect((msgs[2] as { role: string }).role).toBe("user");
		// The first user message text is preserved.
		expect((msgs[0] as { content: Array<{ text: string }> }).content[0].text).toBe("hi");
		expect((msgs[2] as { content: Array<{ text: string }> }).content[0].text).toBe("follow up");
	});

	it("labels abandoned branches while keeping Pi context and fork ordinals correct", async () => {
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const { readPiSessionMessages, forkPiSession, findPiSessionFile } = await import("../src/server/session-list.js");
		const { projectTranscript } = await import("../src/client/project.js");
		const dir = join(root!, "--home-test-project--");
		mkdirSync(dir, { recursive: true });
		const manager = SessionManager.create(cwd, dir);
		const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 }) as never;
		const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 2 }) as never;
		manager.appendMessage(user("root"));
		const branchPoint = manager.appendMessage(assistant("root reply"));
		manager.appendMessage(user("abandoned"));
		manager.appendMessage(assistant("abandoned reply"));
		manager.branch(branchPoint);
		manager.appendMessage(user("current"));
		manager.appendMessage(assistant("current reply"));
		const piContext = manager.buildSessionContext().messages;
		expect(piContext).toHaveLength(4);
		const replay = readPiSessionMessages(cwd, manager.getSessionId());
		expect(replay).toHaveLength(6);
		expect(replay.map((m) => (m as { _acbInactiveBranch?: boolean })._acbInactiveBranch === true)).toEqual([false, false, true, true, false, false]);
		const rows = projectTranscript(replay);
		expect(rows.filter((r) => r.kind === "note").map((r) => r.text)).toEqual([
			"Earlier branch — not included in the current conversation.",
			"Current branch resumes.",
		]);
		expect(rows.filter((r) => r.kind === "user").map((r) => r.seq)).toEqual([1, 3, 5]);
		const fork = forkPiSession(cwd, manager.getSessionId(), 5);
		const forkFile = findPiSessionFile(cwd, fork!);
		expect(forkFile).not.toBeNull();
		expect(SessionManager.open(forkFile!).buildSessionContext().messages).toEqual(piContext.slice(0, 3));
	});

	it("warns when a malformed leaf makes the active branch uncertain", async () => {
		writeSession("--home-test-project--", "broken.jsonl", "broken", "2026-06-15T10:00:00.000Z", ["hello"], [
			JSON.stringify({ type: "session_info", id: "broken", name: "bad rename" }),
		]);
		const { readPiSessionMessages } = await import("../src/server/session-list.js");
		const { projectTranscript } = await import("../src/client/project.js");
		const rows = projectTranscript(readPiSessionMessages(cwd, "broken"));
		expect(rows[0]).toMatchObject({ kind: "note", text: expect.stringContaining("could not be verified") });
		expect(rows.filter((row) => row.kind === "user").map((row) => row.seq)).toEqual([1]);
	});

	it("streams JSONL lines larger than the read chunk without corrupting UTF-8", async () => {
		const header = JSON.stringify({
			type: "session",
			version: 3,
			id: "large-line",
			timestamp: "2026-06-15T10:00:00.000Z",
			cwd,
		});
		const marker = "__UNICODE_MARKER__";
		const template = JSON.stringify({
			type: "message",
			id: "large-message",
			parentId: null,
			timestamp: "2026-06-15T10:00:00.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: marker }],
				timestamp: 2,
			},
		});
		const markerOffset = Buffer.byteLength(template.slice(0, template.indexOf(marker)));
		const text = `${"a".repeat(1024 * 1024 - markerOffset - 1)}😀 tail`;
		const line = template.replace(marker, text);
		writeFileSync(
			join(root!, "--home-test-project--", "2026-06-15T10-00-00_large.jsonl"),
			`${header}\n${line}\n`,
		);

		const { readPiSessionMessages } = await import("../src/server/session-list.js");
		const messages = readPiSessionMessages(cwd, "large-line") as Array<{
			content: Array<{ text?: string }>;
		}>;
		expect(messages).toHaveLength(1);
		expect(messages[0].content[0].text).toBe(text);
	});

	it("omits replay-only image bytes and tool details while preserving attachment labels", async () => {
		const userImage = { type: "image", data: "visible-user-image", mimeType: "image/png" };
		const toolImage = { type: "image", data: "large-internal-tool-image", mimeType: "image/png" };
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-30-00_images.jsonl",
			"images",
			"2026-06-15T10:30:00.000Z",
			[],
			[
				JSON.stringify({
					type: "message",
					id: "image-user",
					parentId: null,
					timestamp: "2026-06-15T10:30:00.000Z",
					message: {
						role: "user",
						content: [{ type: "text", text: "look" }, userImage],
						timestamp: 1,
					},
				}),
				JSON.stringify({
					type: "message",
					id: "image-tool",
					parentId: "image-user",
					timestamp: "2026-06-15T10:30:01.000Z",
					message: {
						role: "toolResult",
						toolCallId: "read-1",
						toolName: "read",
						content: [{ type: "text", text: "Read image file" }, toolImage],
						details: { response: { b64_json: "second-internal-copy" } },
						isError: false,
						timestamp: 2,
					},
				}),
			],
		);

		const { readPiSessionMessages } = await import("../src/server/session-list.js");
		const msgs = readPiSessionMessages(cwd, "images") as Array<{
			role: string;
			content: Array<{ type: string; data?: string; text?: string }>;
			details?: unknown;
		}>;
		expect(msgs).toHaveLength(2);
		// The filename/label remains renderable, but its duplicate base64 does not.
		expect(msgs[0].content).toEqual([{ type: "text", text: "look" }]);
		expect(msgs[1].content).toEqual([{ type: "text", text: "Read image file" }]);
		expect(msgs[1].details).toBeUndefined();
	});

	it("finds the matching session among several files in the dir (cheap header check)", async () => {
		// Guards the readFirstLine optimization: the lookup must still find
		// the right file when sibling JSONLs are present, and must not be
		// fooled by a large body after a small header (the 8 KB first-line
		// cap can't truncate the `session` header line).
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["hi"],
		);
		writeSession(
			"--home-test-project--",
			"2026-06-15T11-00-00_bbb.jsonl",
			"bbb",
			"2026-06-15T11:00:00.000Z",
			["bye"],
		);
		const { readPiSessionMessages } = await import("../src/server/session-list.js");
		const bbb = readPiSessionMessages(cwd, "bbb");
		expect(bbb).toHaveLength(2);
		expect((bbb[0] as { content: Array<{ text: string }> }).content[0].text).toBe("bye");
		// aaa is still readable too.
		expect(readPiSessionMessages(cwd, "aaa")).toHaveLength(2);
	});

	it("includes custom_message entries (e.g. voice-reply variants) for replay", async () => {
		// pi persists voice-reply spoken variants as top-level
		// `type:"custom_message"` JSONL lines (NOT nested under .message).
		// readPiSessionMessages must surface them as role:"custom" messages so
		// the transcript projection re-attaches the variants to their
		// assistant message on reconnect — otherwise a page refresh drops
		// the variants and the Long/Short buttons regenerate on every press.
		writeSession(
			"--home-test-project--",
			"2026-06-15T12-00-00_ccc.jsonl",
			"ccc",
			"2026-06-15T12:00:00.000Z",
			["hey"],
			[
				JSON.stringify({
					type: "custom_message",
					customType: "voice-reply",
					content: "voice reply ready",
					display: true,
					details: { long: "the long variant", short: "the short variant" },
					id: "deadbeef",
					parentId: "ccc-entry-2",
					timestamp: "2026-06-15T12:00:01.000Z",
				}),
			],
		);
		const { readPiSessionMessages } = await import("../src/server/session-list.js");
		const msgs = readPiSessionMessages(cwd, "ccc");
		// 1 user + 1 assistant + 1 custom = 3.
		expect(msgs).toHaveLength(3);
		const custom = msgs[2] as {
			role: string;
			customType?: string;
			timestamp?: number;
			details?: { long?: string; short?: string };
		};
		expect(custom.role).toBe("custom");
		expect(custom.customType).toBe("voice-reply");
		expect(custom.timestamp).toBe(Date.parse("2026-06-15T12:00:01.000Z"));
		expect(custom.details?.long).toBe("the long variant");
		expect(custom.details?.short).toBe("the short variant");
	});
});

describe("setPiSessionName", () => {
	it("appends a session_info line so listPiSessions picks up the new name", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		const { listPiSessions, setPiSessionName } = await import("../src/server/session-list.js");
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const file = join(root!, "--home-test-project--", "2026-06-15T10-00-00_aaa.jsonl");
		const before = SessionManager.open(file).buildSessionContext();
		expect(before.messages).toHaveLength(2);
		expect(listPiSessions(cwd)[0].title).toBe("first prompt");

		expect(setPiSessionName(cwd, "aaa", "renamed from sidebar")).toBe(true);
		expect(setPiSessionName(cwd, "aaa", "renamed again")).toBe(true);

		const after = SessionManager.open(file);
		expect(after.buildSessionContext()).toEqual(before);
		expect(after.getSessionName()).toBe("renamed again");
		const entries = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(entries.at(-2)).toMatchObject({ type: "session_info", parentId: "aaa-entry-2" });
		expect(entries.at(-1).parentId).toBe(entries.at(-2).id);
		expect(entries.at(-1).id).not.toBe("aaa");
		expect(listPiSessions(cwd)[0].title).toBe("renamed again");
	});

	it("adds the missing line separator before appending", async () => {
		writeSession("--home-test-project--", "aaa.jsonl", "aaa", "2026-06-15T10:00:00.000Z", ["hi"]);
		const file = join(root!, "--home-test-project--", "aaa.jsonl");
		writeFileSync(file, readFileSync(file, "utf8").trimEnd());
		const { setPiSessionName } = await import("../src/server/session-list.js");
		expect(setPiSessionName(cwd, "aaa", "new name")).toBe(true);
		const entries = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(entries.at(-1)).toMatchObject({ type: "session_info", parentId: "aaa-entry-2" });
	});

	it("refuses a malformed final entry without changing the transcript", async () => {
		writeSession("--home-test-project--", "aaa.jsonl", "aaa", "2026-06-15T10:00:00.000Z", ["hi"]);
		const file = join(root!, "--home-test-project--", "aaa.jsonl");
		appendFileSync(file, `${JSON.stringify({ type: "session_info", id: "aaa", name: "broken" })}\n`);
		const original = readFileSync(file, "utf8");
		const { setPiSessionName } = await import("../src/server/session-list.js");
		expect(setPiSessionName(cwd, "aaa", "new name")).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(original);
	});

	it("returns false for an unknown session id (no file to append to)", async () => {
		const { setPiSessionName } = await import("../src/server/session-list.js");
		expect(setPiSessionName(cwd, "does-not-exist", "x")).toBe(false);
	});
});

describe("deletePiSession", () => {
	it("unlinks the JSONL so listPiSessions no longer returns it", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		writeSession(
			"--home-test-project--",
			"2026-06-15T11-00-00_bbb.jsonl",
			"bbb",
			"2026-06-15T11:00:00.000Z",
			["second prompt"],
		);
		const { listPiSessions, deletePiSession } = await import("../src/server/session-list.js");
		expect(
			listPiSessions(cwd)
				.map((s) => s.id)
				.sort(),
		).toEqual(["aaa", "bbb"]);

		expect(deletePiSession(cwd, "aaa")).toBe(true);

		// After: only bbb remains; aaa's file is gone.
		const remaining = listPiSessions(cwd).map((s) => s.id);
		expect(remaining).toEqual(["bbb"]);
	});

	it("returns false for an unknown session id (nothing to unlink)", async () => {
		const { deletePiSession } = await import("../src/server/session-list.js");
		expect(deletePiSession(cwd, "does-not-exist")).toBe(false);
	});

	it("clears the per-file summary cache so a same-mtime re-create isn't stale", async () => {
		// deletePiSession must invalidate the cache entry; otherwise a
		// brand-new file reusing the same name within the same mtime tick
		// would be served from the stale cache and the deleted session's
		// old summary would "come back". We approximate this by deleting,
		// re-listing (proves it's gone), then confirming a second delete
		// is a clean miss rather than a ghost hit.
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		const { listPiSessions, deletePiSession } = await import("../src/server/session-list.js");
		expect(listPiSessions(cwd).map((s) => s.id)).toEqual(["aaa"]);
		expect(deletePiSession(cwd, "aaa")).toBe(true);
		expect(listPiSessions(cwd)).toEqual([]);
		// Second delete is a clean miss (file already gone, no cache hit).
		expect(deletePiSession(cwd, "aaa")).toBe(false);
	});
});

describe("movePiSession", () => {
	it("relocates the JSONL into the target cwd's dir and rewrites the header cwd", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
			[JSON.stringify({ type: "session_info", id: "aaa", name: "renamed" })],
		);
		const { listPiSessions, movePiSession, readFirstLine } = await import(
			"../src/server/session-list.js"
		);
		const target = "/home/other/project";

		expect(movePiSession(cwd, "aaa", target)).toBe("moved");

		// The old file is gone from its original cwd's directory...
		expect(listPiSessions(cwd)).toEqual([]);
		// ...and the target cwd lists it, which requires the header cwd match.
		const moved = listPiSessions(target);
		expect(moved.map((s) => s.id)).toEqual(["aaa"]);
		expect(moved[0].cwd).toBe(target);
		const movedFile = join(root!, "--home-other-project--", "2026-06-15T10-00-00_aaa.jsonl");
		expect(existsSync(movedFile)).toBe(true);
		const header = JSON.parse(readFirstLine(movedFile)!);
		expect(header.cwd).toBe(target);
		// Non-header lines survive untouched (pi's append-only entry tree).
		expect(moved[0].title).toBe("renamed");
		expect(moved[0].messageCount).toBe(2);
	});

	it("copies everything after the header byte for byte, including a missing final newline", async () => {
		const file = join(root!, "--home-test-project--", "2026-06-15T10-00-00_aaa.jsonl");
		const header = JSON.stringify({ type: "session", version: 3, id: "aaa", cwd });
		const tail = '{"type":"message","message":{"role":"user","content":"héllo ✓"}}\n\n{"torn"';
		writeFileSync(file, `${header}\n${tail}`);
		const { movePiSession } = await import("../src/server/session-list.js");

		expect(movePiSession(cwd, "aaa", "/home/other/project")).toBe("moved");
		const movedFile = join(root!, "--home-other-project--", "2026-06-15T10-00-00_aaa.jsonl");
		const moved = readFileSync(movedFile, "utf8");
		const [firstLine, ...rest] = moved.split("\n");
		expect(JSON.parse(firstLine).cwd).toBe("/home/other/project");
		expect(rest.join("\n")).toBe(tail);
		expect(
			readdirSync(join(root!, "--home-other-project--")).filter((f) => f.endsWith(".tmp")),
		).toEqual([]);
	});

	it("refuses a file whose header id is not the requested session", async () => {
		const file = join(root!, "--home-test-project--", "2026-06-15T10-00-00_aaa.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "other", cwd })}\n`);
		const { movePiSession } = await import("../src/server/session-list.js");
		expect(movePiSession(cwd, "aaa", "/home/other/project")).not.toBe("moved");
		expect(existsSync(file)).toBe(true);
	});

	it("creates the target session directory when the project has none yet", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		const { movePiSession } = await import("../src/server/session-list.js");
		const fresh = "/home/test/brand-new-project";
		expect(movePiSession(cwd, "aaa", fresh)).toBe("moved");
		expect(
			existsSync(join(root!, "--home-test-brand-new-project--", "2026-06-15T10-00-00_aaa.jsonl")),
		).toBe(true);
	});

	it("reports no-op / missing outcomes instead of touching the wrong files", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		const { movePiSession } = await import("../src/server/session-list.js");
		// Same project (even when spelled differently) is a no-op, not a move.
		expect(movePiSession(cwd, "aaa", "/home/test/project")).toBe("same-project");
		expect(movePiSession(cwd, "nope", "/home/other/project")).toBe("not-found");
		// Still where it started.
		expect(existsSync(join(root!, "--home-test-project--", "2026-06-15T10-00-00_aaa.jsonl"))).toBe(
			true,
		);
	});

	it("refuses to overwrite a same-named file already in the target dir", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		// A pre-existing file occupying the destination name.
		const targetFile = join(root!, "--home-other-project--", "2026-06-15T10-00-00_aaa.jsonl");
		writeFileSync(targetFile, "{}\n");
		const { movePiSession } = await import("../src/server/session-list.js");

		expect(movePiSession(cwd, "aaa", "/home/other/project")).toBe("conflict");
		// Both sides untouched — the session is still in its original folder and
		// the destination file was not clobbered.
		expect(readFileSync(targetFile, "utf8")).toBe("{}\n");
		expect(existsSync(join(root!, "--home-test-project--", "2026-06-15T10-00-00_aaa.jsonl"))).toBe(
			true,
		);
	});

	it("invalidates the id→cwd index so resume follows the session to its new project", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		const { findSessionCwd, movePiSession } = await import("../src/server/session-list.js");
		const target = "/home/other/project";
		// Populate the root-wide index with the pre-move cwd.
		expect(findSessionCwd("aaa", [])).toBe(cwd);

		expect(movePiSession(cwd, "aaa", target)).toBe("moved");

		// A stale index would still point pi at the old folder.
		expect(findSessionCwd("aaa", [])).toBe(target);
	});
});

describe("forkPiSession", () => {
	it("keeps the worker report following the fork point, but excludes subsequent messages", async () => {
		writeSession(
			"--home-test-project--",
			"worker.jsonl",
			"worker",
			"2026-11-17T00:00:00.000Z",
			["Fix page"],
			[
				JSON.stringify({
					type: "custom_message",
					id: "report",
					parentId: "worker-entry-2",
					customType: "note",
					display: true,
					content: "Full report",
					details: { source: "delegate-telegram" },
				}),
				JSON.stringify({
					type: "message",
					id: "later",
					parentId: "report",
					message: { role: "user", content: "Later request" },
				}),
			],
		);
		const { forkPiSession, readPiSessionMessages } = await import("../src/server/session-list.js");
		const fork = forkPiSession(cwd, "worker", 2);
		expect(fork).not.toBeNull();
		const replay = readPiSessionMessages(cwd, fork!);
		expect(replay).toHaveLength(3);
		expect(replay[2]).toMatchObject({ role: "custom", customType: "note", content: "Full report" });
	});
	it("copies exactly N message entries, drops the old header and ignores custom entries in the count", async () => {
		const custom = JSON.stringify({ type: "custom_message", customType: "voice-reply" });
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["q1", "q2", "q3"],
			[custom],
		);
		const { forkPiSession, listPiSessions, readPiSessionMessages } = await import(
			"../src/server/session-list.js"
		);

		const newId = forkPiSession(cwd, "aaa", 3);
		expect(newId).toBeTruthy();
		expect(newId).not.toBe("aaa");

		const forked = listPiSessions(cwd).find((x) => x.id === newId);
		expect(forked?.messageCount).toBe(3);
		const texts = readPiSessionMessages(cwd, newId!).map((m) =>
			JSON.stringify((m as { content: unknown }).content),
		);
		expect(texts).toHaveLength(3);
		// The original is untouched and no temp file is left behind.
		expect(listPiSessions(cwd).find((x) => x.id === "aaa")?.messageCount).toBe(6);
		const files = readdirSync(join(root!, "--home-test-project--"));
		expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
		const copy = readFileSync(
			join(root!, "--home-test-project--", files.find((f) => f.includes(newId!))!),
			"utf8",
		);
		expect(copy.split("\n").filter((l) => l.includes('"type":"session"'))).toHaveLength(1);
	});

	it("forks an empty session for a count of 0 and returns null for an unknown id", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["q1"],
		);
		const { forkPiSession, listPiSessions } = await import("../src/server/session-list.js");
		const newId = forkPiSession(cwd, "aaa", 0);
		expect(listPiSessions(cwd).find((x) => x.id === newId)?.messageCount).toBe(0);
		expect(forkPiSession(cwd, "nope", 1)).toBeNull();
	});
});

describe("findSessionCwd", () => {
	it("resolves a session's cwd from the known-cwd fast path", async () => {
		writeSession(
			"--home-test-project--",
			"2026-06-15T10-00-00_aaa.jsonl",
			"aaa",
			"2026-06-15T10:00:00.000Z",
			["first prompt"],
		);
		const { findSessionCwd } = await import("../src/server/session-list.js");
		// Renaming/resuming a non-global session must resolve its real cwd —
		// hardcoding config.piCwd (the old renameSessionById bug) silently
		// failed for every session in a project folder.
		expect(findSessionCwd("aaa", [cwd])).toBe(cwd);
		expect(findSessionCwd("missing", [cwd])).toBeNull();
	});

	it("falls back to a full-root scan for an orphaned (unknown) cwd", async () => {
		// A session living under a cwd NOT in knownCwds (a deleted project's
		// leftover) must still be findable so it can be resumed/renamed.
		// Written manually (not via writeSession) so its header records its
		// OWN cwd, distinct from the test's global cwd.
		const orphanCwd = "/home/other/project";
		const lines = [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "orphan1",
				timestamp: "2026-06-15T10:00:00.000Z",
				cwd: orphanCwd,
			}),
			JSON.stringify({
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "orphan prompt" }], timestamp: 1 },
			}),
		];
		writeFileSync(
			join(root!, "--home-other-project--", "2026-06-15T10-00-00_orphan.jsonl"),
			`${lines.join("\n")}\n`,
		);
		const { findSessionCwd } = await import("../src/server/session-list.js");
		expect(findSessionCwd("orphan1", [cwd])).toBe(orphanCwd);
	});
});

describe("worker status from delegation entries", () => {
	it("reports the latest delegation entry on the summary", async () => {
		const status = (value: string) =>
			JSON.stringify({
				type: "custom",
				customType: "delegation",
				data: { status: value, parentSessionId: "parent-1" }, // older entries carry the parent
			});
		writeSession(
			"--home-test-project--",
			"w.jsonl",
			"worker-1",
			"2026-06-15T10:00:00.000Z",
			["task"],
			[status("working"), status("done")],
		);
		writeSession("--home-test-project--", "p.jsonl", "plain-1", "2026-06-15T11:00:00.000Z", ["hi"]);
		const { listPiSessions } = await import("../src/server/session-list.js");
		const byId = new Map(listPiSessions(cwd).map((s) => [s.id, s]));
		expect(byId.get("worker-1")?.delegation).toEqual({ status: "done" });
		expect(byId.get("plain-1")?.delegation).toBeUndefined();
	});
});

describe("orphan folder discovery", () => {
	it("finds a chat whose folder existed before its first file", async () => {
		const { listAllSessions } = await import("../src/server/session-list.js");
		const dir = join(root!, "--home-worker-repo--");
		mkdirSync(dir);
		// Pin the root's mtime so only the cache's own re-check can find the file.
		const pinned = new Date("2026-01-01T00:00:00Z");
		utimesSync(root!, pinned, pinned);
		expect(listAllSessions([cwd]).some((s) => s.id === "late")).toBe(false);
		writeFileSync(
			join(dir, "late.jsonl"),
			`${JSON.stringify({ type: "session", id: "late", timestamp: "2026-06-15T10:00:00.000Z", cwd: "/home/worker/repo" })}\n`,
		);
		utimesSync(root!, pinned, pinned);
		expect(listAllSessions([cwd]).find((s) => s.id === "late")?.projectId).toBe("other");
	});
});

describe("scanAllSessions completeness", () => {
	it("treats missing session folders as complete", async () => {
		const { scanAllSessions } = await import("../src/server/session-list.js");
		const res = scanAllSessions([cwd]);
		expect(res.complete).toBe(true);
		expect(res.unreadablePaths).toEqual([]);
		expect(res.sessions).toEqual([]);
	});

	it("reports incomplete when a project session dir, transcript file, or sessions root is unreadable", async () => {
		const { scanAllSessions } = await import("../src/server/session-list.js");
		const dir = join(root!, "--home-test-project--");
		writeSession("--home-test-project--", "a.jsonl", "s1", "2026-06-15T10:00:00.000Z", ["hello"]);
		writeSession("--home-test-project--", "b.jsonl", "s2", "2026-06-15T11:00:00.000Z", ["world"]);

		// Warm caches first on a readable tree.
		const initial = scanAllSessions([cwd]);
		expect(initial.complete).toBe(true);
		expect(initial.sessions).toHaveLength(2);

		// 1. Unreadable .jsonl file (new uncached file so cache cannot mask read error).
		const lockedFile = join(dir, "locked.jsonl");
		writeFileSync(
			lockedFile,
			`${JSON.stringify({ type: "session", id: "s3", timestamp: "2026-06-15T12:00:00.000Z", cwd })}\n`,
		);
		chmodSync(lockedFile, 0o000);
		try {
			const res = scanAllSessions([cwd]);
			expect(res.complete).toBe(false);
			expect(res.unreadablePaths).toContain(lockedFile);
		} finally {
			chmodSync(lockedFile, 0o600);
		}

		// 2. Unreadable project session directory.
		chmodSync(dir, 0o000);
		try {
			const res = scanAllSessions([cwd]);
			expect(res.complete).toBe(false);
			expect(res.unreadablePaths).toContain(dir);
		} finally {
			chmodSync(dir, 0o700);
		}

		// 3. Unreadable sessions root (must not be hidden by warm orphanCwdCache).
		chmodSync(root!, 0o000);
		try {
			const res = scanAllSessions([cwd]);
			expect(res.complete).toBe(false);
			expect(res.unreadablePaths).toContain(root!);
		} finally {
			chmodSync(root!, 0o700);
		}
	});
});

