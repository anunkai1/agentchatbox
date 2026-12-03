import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	scan: vi.fn(),
	findFile: vi.fn(),
	index: vi.fn(),
	remove: vi.fn(),
	load: vi.fn(),
	ids: vi.fn(),
	state: vi.fn(),
	searchVectors: vi.fn(),
	embed: vi.fn(),
	warn: vi.fn(),
}));
vi.mock("../src/server/logger.js", () => ({ log: { info: vi.fn(), warn: mocks.warn } }));
vi.mock("../src/server/config.js", () => ({ config: { piCwd: "/global" } }));
vi.mock("../src/server/projects.js", () => ({ listProjects: () => [{ cwd: "/project" }] }));
vi.mock("../src/server/session-list.js", () => ({
	scanAllSessions: mocks.scan,
	findPiSessionFile: mocks.findFile,
}));
vi.mock("../src/server/search/indexer.js", () => ({ ensureSessionIndexed: mocks.index }));
vi.mock("../src/server/search/embeddings.js", () => ({
	isEmbeddingAvailable: async () => true,
	embed: mocks.embed,
}));
vi.mock("../src/server/search/store.js", () => ({
	isStoreAvailable: async () => true,
	loadCache: mocks.load,
	indexedSessionIds: () => mocks.ids(),
	indexedSessionState: (id: string) => mocks.state(id),
	deleteSession: mocks.remove,
	searchVectors: mocks.searchVectors,
}));

const completeScan = (sessions: Array<{ id: string }>) => ({
	sessions,
	complete: true,
	unreadablePaths: [] as string[],
});

beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	mocks.load.mockResolvedValue(undefined);
	vi.stubEnv("AGENTCHATBOX_SEARCH_ENABLED", "1");
	mocks.scan.mockReturnValue(completeScan([{ id: "new" }]));
	mocks.findFile.mockReturnValue(null);
	mocks.ids.mockReturnValue(["removed"]);
	mocks.state.mockReturnValue(undefined);
	mocks.embed.mockResolvedValue(new Float32Array(384));
	mocks.searchVectors.mockReturnValue([]);
});

it("reconciles all projects and deletions on every refresh", async () => {
	const search = await import("../src/server/search/index.js");
	await search.refreshSearchIndex();
	expect(mocks.scan).toHaveBeenCalledWith(["/global", "/project"]);
	expect(mocks.remove).toHaveBeenCalledWith("removed");
	expect(mocks.index).toHaveBeenCalledWith({ id: "new" });
	mocks.scan.mockReturnValue(completeScan([{ id: "updated" }]));
	await search.refreshSearchIndex();
	expect(mocks.index).toHaveBeenCalledWith({ id: "updated" });
	expect(mocks.load).toHaveBeenCalledTimes(1);
	expect(search.searchStatus()).toEqual({ indexing: false, error: null, progress: null });
});

it("reports sweep progress while indexing and clears it after", async () => {
	const search = await import("../src/server/search/index.js");
	mocks.scan.mockReturnValue(completeScan([{ id: "a" }, { id: "b" }, { id: "c" }]));
	const seen: Array<{ done: number; total: number } | null> = [];
	mocks.index.mockImplementation(async () => {
		// Snapshot: the sweep mutates one progress object in place, so a stored
		// reference would read its final value at assertion time.
		const p = search.searchStatus().progress;
		seen.push(p ? { ...p } : null);
	});
	const sweep = search.refreshSearchIndex();
	await sweep;
	// The first session is indexed before any counter moves: 0 of 3, then 1, 2.
	expect(seen).toEqual([
		{ done: 0, total: 3 },
		{ done: 1, total: 3 },
		{ done: 2, total: 3 },
	]);
	expect(search.searchStatus().progress).toBeNull();
});

it("finishes a slow sweep without restarting from the first conversation", async () => {
	const sessions = [{ id: "a" }, { id: "b" }, { id: "c" }];
	// Stop a broken implementation on its second listing instead of hanging the test.
	mocks.scan.mockReturnValueOnce(completeScan(sessions)).mockReturnValue(completeScan([]));
	let now = 0;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
	mocks.index.mockImplementation(async () => {
		now += 16_000; // Each conversation exceeds the former 15-second sweep budget.
	});
	try {
		const search = await import("../src/server/search/index.js");
		await search.refreshSearchIndex();
		expect(mocks.index.mock.calls.map(([session]) => session.id)).toEqual(["a", "b", "c"]);
		expect(mocks.scan).toHaveBeenCalledTimes(1);
		expect(search.searchStatus()).toEqual({ indexing: false, error: null, progress: null });
	} finally {
		clock.mockRestore();
	}
});

it("coalesces refreshes during a sweep into one complete follow-up pass", async () => {
	const search = await import("../src/server/search/index.js");
	mocks.scan.mockReturnValue(completeScan([{ id: "a" }, { id: "b" }]));
	mocks.index.mockImplementationOnce(async () => {
		void search.refreshSearchIndex();
		void search.refreshSearchIndex();
	});
	await search.refreshSearchIndex();
	expect(mocks.index.mock.calls.map(([session]) => session.id)).toEqual(["a", "b", "a", "b"]);
	expect(mocks.scan).toHaveBeenCalledTimes(2);
});

it("reports per-session indexing failures rather than silently hiding them", async () => {
	mocks.index.mockRejectedValueOnce(new Error("test failure"));
	const search = await import("../src/server/search/index.js");
	await search.refreshSearchIndex();
	expect(search.searchStatus().error).toBe("1 conversations could not be indexed");
});

it("disabled search never opens the index", async () => {
	vi.stubEnv("AGENTCHATBOX_SEARCH_ENABLED", "0");
	const search = await import("../src/server/search/index.js");
	await search.refreshSearchIndex();
	expect(mocks.load).not.toHaveBeenCalled();
});

it("prunes real bulk external deletions when the transcript scan is complete", async () => {
	const indexed = Array.from({ length: 100 }, (_, i) => `s${i}`);
	mocks.ids.mockReturnValue(indexed);
	mocks.scan.mockReturnValue(completeScan(indexed.slice(0, 10).map((id) => ({ id }))));
	const search = await import("../src/server/search/index.js");
	await search.refreshSearchIndex();
	expect(mocks.remove).toHaveBeenCalledTimes(90);
	expect(search.searchStatus()).toEqual({ indexing: false, error: null, progress: null });
});

it("skips pruning and surfaces degraded status when the transcript scan is incomplete", async () => {
	const indexed = Array.from({ length: 100 }, (_, i) => `s${i}`);
	mocks.ids.mockReturnValue(indexed);
	mocks.scan.mockReturnValue({
		sessions: indexed.slice(0, 10).map((id) => ({ id })),
		complete: false,
		unreadablePaths: ["/sessions/--project--"],
	});
	const search = await import("../src/server/search/index.js");
	await search.refreshSearchIndex();
	expect(mocks.remove).not.toHaveBeenCalled();
	expect(mocks.warn).toHaveBeenCalledWith(
		"search prune skipped: transcript scan incomplete",
		expect.objectContaining({
			unreadable: ["/sessions/--project--"],
			missing: 90,
			indexed: 100,
			listed: 10,
		}),
	);
	expect(search.searchStatus().error).toContain("incomplete");

	// A subsequent complete scan clears the degraded status and prunes deleted rows.
	mocks.scan.mockReturnValue(completeScan(indexed.slice(0, 10).map((id) => ({ id }))));
	await search.refreshSearchIndex();
	expect(mocks.remove).toHaveBeenCalledTimes(90);
	expect(search.searchStatus().error).toBeNull();
});

it("suppresses hits whose transcript was deleted externally before a refresh prunes the index", async () => {
	const search = await import("../src/server/search/index.js");
	mocks.ids.mockReturnValue(["deleted-1", "live-1", "deleted-2", "live-2"]);
	mocks.state.mockImplementation((id: string) => ({
		sessionId: id,
		cwd: "/project",
		mtime: "1",
		msgCount: 1,
		title: id,
		modifiedAt: "2026-01-01",
	}));
	mocks.findFile.mockImplementation((_cwd: string, id: string) =>
		id.startsWith("live-") ? `/sessions/${id}.jsonl` : null,
	);
	mocks.searchVectors.mockReturnValue([
		{
			sessionId: "deleted-1",
			msgIdx: 0,
			role: "user",
			text: "secret deleted text",
			createdAt: "2026-01-01",
			similarity: 0.99,
			title: "Deleted 1",
			modifiedAt: "2026-01-01",
			messageCount: 1,
		},
		{
			sessionId: "live-1",
			msgIdx: 0,
			role: "user",
			text: "live hit one",
			createdAt: "2026-01-01",
			similarity: 0.9,
			title: "Live 1",
			modifiedAt: "2026-01-01",
			messageCount: 1,
		},
		{
			sessionId: "deleted-2",
			msgIdx: 0,
			role: "user",
			text: "more deleted text",
			createdAt: "2026-01-01",
			similarity: 0.85,
			title: "Deleted 2",
			modifiedAt: "2026-01-01",
			messageCount: 1,
		},
		{
			sessionId: "live-2",
			msgIdx: 0,
			role: "user",
			text: "live hit two",
			createdAt: "2026-01-01",
			similarity: 0.8,
			title: "Live 2",
			modifiedAt: "2026-01-01",
			messageCount: 1,
		},
	]);

	const hits = await search.searchSessions("secret", { limit: 2, refresh: false });
	expect(hits.map((h) => h.sessionId)).toEqual(["live-1", "live-2"]);
});
