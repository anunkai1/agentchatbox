import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatBalance, readVeniceKeys } from "../extensions/venice-key-pool/keys.js";
import {
	createVeniceFetch,
	failureUntil,
	formatPoolStatus,
	KeyPool,
	nextEpochStart,
} from "../extensions/venice-key-pool/pool.js";

function sandbox() {
	const dir = mkdtempSync(join(tmpdir(), "venice-pool-"));
	mkdirSync(join(dir, "keys"), { mode: 0o700 });
	const authFile = join(dir, "pi-auth.json");
	writeFileSync(authFile, JSON.stringify({ venice: { type: "api_key", key: "primary-key" } }));
	writeFileSync(join(dir, "keys", "key2"), "backup-key\n");
	return { dir, authFile, keyDir: join(dir, "keys"), stateFile: join(dir, "state.json") };
}

describe("key discovery", () => {
	it("skips directories and unreadable slots without losing working keys", () => {
		const box = sandbox();
		mkdirSync(join(box.keyDir, "bad-directory"));
		symlinkSync(join(box.dir, "no-such-key"), join(box.keyDir, "bad-link"));
		if (process.getuid && process.getuid() !== 0) {
			const file = join(box.keyDir, "denied");
			writeFileSync(file, "unreadable-fake-key");
			chmodSync(file, 0);
		}
		expect(readVeniceKeys(box.authFile, box.keyDir).map((key) => key.label)).toEqual([
			"venice",
			"key2",
		]);
	});

	it("puts pi's credential first and extra slots after it", () => {
		const box = sandbox();
		writeFileSync(join(box.keyDir, "key3"), "third-key");
		expect(readVeniceKeys(box.authFile, box.keyDir)).toEqual([
			{ label: "venice", key: "primary-key" },
			{ label: "key2", key: "backup-key" },
			{ label: "key3", key: "third-key" },
		]);
	});

	it("ignores a credential that is a shell command and empty slots", () => {
		const box = sandbox();
		writeFileSync(box.authFile, JSON.stringify({ venice: { key: "!op read venice" } }));
		writeFileSync(join(box.keyDir, "empty"), "  \n");
		expect(readVeniceKeys(box.authFile, box.keyDir)).toEqual([
			{ label: "key2", key: "backup-key" },
		]);
	});

	it("respects ACB_VENICE_* path overrides for isolated runners", () => {
		const box = sandbox();
		const prev = {
			auth: process.env.ACB_VENICE_AUTH_FILE,
			keys: process.env.ACB_VENICE_KEY_DIR,
			state: process.env.ACB_VENICE_POOL_STATE_FILE,
		};
		process.env.ACB_VENICE_AUTH_FILE = box.authFile;
		process.env.ACB_VENICE_KEY_DIR = box.keyDir;
		process.env.ACB_VENICE_POOL_STATE_FILE = box.stateFile;
		try {
			expect(readVeniceKeys()).toEqual([
				{ label: "venice", key: "primary-key" },
				{ label: "key2", key: "backup-key" },
			]);
			const pool = new KeyPool();
			pool.markFailure("venice", 402, undefined);
			expect(pool.candidates().map((key) => key.label)).toEqual(["key2"]);
			expect(JSON.parse(readFileSync(box.stateFile, "utf8")).failures.venice.status).toBe(402);
		} finally {
			if (prev.auth === undefined) delete process.env.ACB_VENICE_AUTH_FILE;
			else process.env.ACB_VENICE_AUTH_FILE = prev.auth;
			if (prev.keys === undefined) delete process.env.ACB_VENICE_KEY_DIR;
			else process.env.ACB_VENICE_KEY_DIR = prev.keys;
			if (prev.state === undefined) delete process.env.ACB_VENICE_POOL_STATE_FILE;
			else process.env.ACB_VENICE_POOL_STATE_FILE = prev.state;
		}
	});
});

describe("refusal window", () => {
	it("holds a 402 until the next 10:00 Brisbane reset", () => {
		// 14:30 Brisbane on 09/11 = 04:30 UTC the same day.
		const now = new Date("2026-11-09T04:30:00Z");
		expect(failureUntil(402, undefined, now).toISOString()).toBe("2026-11-10T00:00:00.000Z");
		// 10:30 Brisbane is just after a reset, so the next one is tomorrow.
		expect(nextEpochStart(new Date("2026-11-09T00:30:00Z")).toISOString()).toBe(
			"2026-11-10T00:00:00.000Z",
		);
		// 09:59 Brisbane is still before today's reset.
		expect(nextEpochStart(new Date("2026-11-08T23:59:00Z")).toISOString()).toBe(
			"2026-11-09T00:00:00.000Z",
		);
	});

	it.each([401, 403])("holds a %i only for a short cooldown", (status) => {
		const now = new Date("2026-11-09T04:30:00Z");
		expect(failureUntil(status, undefined, now).toISOString()).toBe("2026-11-09T04:31:00.000Z");
	});

	it("honours Retry-After on a 429", () => {
		const now = new Date("2026-11-09T04:30:00Z");
		expect(failureUntil(429, 12, now).toISOString()).toBe("2026-11-09T04:30:12.000Z");
		expect(failureUntil(429, undefined, now).toISOString()).toBe("2026-11-09T04:31:00.000Z");
	});
});

describe("pool state", () => {
	it("prefers the primary and falls back while it is refused", () => {
		const box = sandbox();
		const pool = new KeyPool(box);
		expect(pool.candidates().map((key) => key.label)).toEqual(["venice", "key2"]);

		pool.markFailure("venice", 402, undefined);
		expect(pool.candidates().map((key) => key.label)).toEqual(["key2"]);

		const stored = JSON.parse(readFileSync(box.stateFile, "utf8"));
		expect(stored.failures.venice.status).toBe(402);

		pool.markSuccess("key2");
		pool.markSuccess("venice");
		expect(pool.candidates().map((key) => key.label)).toEqual(["venice", "key2"]);
	});

	it("expires a refusal once its window passes", () => {
		const box = sandbox();
		const pool = new KeyPool(box);
		writeFileSync(
			box.stateFile,
			JSON.stringify({ failures: { venice: { until: "2026-11-09T00:00:00.000Z", status: 402 } } }),
		);
		const now = new Date("2026-11-09T00:00:01Z");
		expect(pool.candidates(now).map((key) => key.label)).toEqual(["venice", "key2"]);
	});

	it("ignores a key repeated in two slots", () => {
		const box = sandbox();
		writeFileSync(join(box.keyDir, "dup"), "primary-key");
		expect(new KeyPool(box).keys().map((key) => key.label)).toEqual(["venice", "key2"]);
	});

	it("describes the pool for /venice-keys", () => {
		const box = sandbox();
		const pool = new KeyPool(box);
		pool.markFailure("venice", 402, undefined);
		const lines = formatPoolStatus(pool);
		expect(lines[0]).toContain("venice: primary");
		expect(lines[0]).toContain("refused (HTTP 402) until");
		expect(lines[1]).toContain("key2: backup · in use · available");
	});
});

describe("request failover", () => {
	const url = "https://api.venice.ai/api/v1/chat/completions";
	const ok = () => new Response("stream", { status: 200 });
	const refused = () => new Response("{}", { status: 402 });

	it("replays the same request with the next key and returns only the success", async () => {
		const box = sandbox();
		const pool = new KeyPool(box);
		const seen: Array<string | null> = [];
		const inner = vi.fn(async (_url: string, init?: RequestInit) => {
			const auth = (init?.headers as Headers).get("authorization");
			seen.push(auth);
			return seen.length === 1 ? refused() : ok();
		});

		const response = await createVeniceFetch(
			pool,
			inner as unknown as typeof fetch,
			() => new Date(),
		)(url, {
			method: "POST",
			body: JSON.stringify({ model: "x" }),
			headers: { "content-type": "application/json", authorization: "Bearer stale" },
		});

		expect(response.status).toBe(200);
		expect(seen).toEqual(["Bearer primary-key", "Bearer backup-key"]);
		// The successful key is trusted, the refused one sits out until the reset.
		expect(pool.candidates().map((key) => key.label)).toEqual(["key2"]);
	});

	it("leaves unrelated hosts and non-key errors alone", async () => {
		const pool = new KeyPool(sandbox());
		const inner = vi.fn(async (_url: string) => new Response("{}", { status: 402 }));

		expect(
			(await createVeniceFetch(pool, inner as unknown as typeof fetch)("https://example.com/x"))
				.status,
		).toBe(402);
		expect(inner).toHaveBeenCalledTimes(1);

		inner.mockClear();
		inner.mockImplementation(async () => new Response("{}", { status: 400 }));
		const bad = await createVeniceFetch(pool, inner as unknown as typeof fetch)(url, {
			method: "POST",
			body: "{}",
		});
		expect(bad.status).toBe(400);
		expect(inner).toHaveBeenCalledTimes(1);
	});

	it("keeps the caller's own key when a request asks to be solo", async () => {
		const pool = new KeyPool(sandbox());
		const seen: Array<string | null> = [];
		const inner = vi.fn(async (_url: string, init?: RequestInit) => {
			seen.push((init?.headers as Headers).get("authorization"));
			return new Response("{}", { status: 200 });
		});

		await createVeniceFetch(pool, inner as unknown as typeof fetch)(
			"https://api.venice.ai/api/v1/api_keys/rate_limits",
			{ headers: { authorization: "Bearer probe-key", "x-acb-venice-solo": "1" } },
		);

		expect(seen).toEqual(["Bearer probe-key"]);
		expect(inner).toHaveBeenCalledTimes(1);
	});

	it.each(["URLSearchParams", "FormData"])(
		"passes a non-replayable %s body through unchanged for one attempt",
		async (kind) => {
			const pool = new KeyPool(sandbox());
			const candidates = vi.spyOn(pool, "candidates");
			const body =
				kind === "URLSearchParams"
					? new URLSearchParams({ message: "preserve-me" })
					: new FormData();
			if (body instanceof FormData) body.append("message", "preserve-me");
			const inner = vi.fn(async (_url: string, init?: RequestInit) => {
				expect(init?.body).toBe(body);
				expect(init?.cache).toBe("no-store");
				return ok();
			});

			const response = await createVeniceFetch(pool, inner as unknown as typeof fetch)(url, {
				method: "POST",
				body,
				cache: "no-store",
			});

			expect(response.status).toBe(200);
			expect(inner).toHaveBeenCalledTimes(1);
			expect(candidates).not.toHaveBeenCalled();
		},
	);

	it("passes the original Request and options through when enumeration fails", async () => {
		const box = sandbox();
		const pool = new KeyPool({ ...box, keyDir: box.authFile });
		const request = new Request(url, {
			method: "POST",
			body: "original",
			headers: { authorization: "Bearer caller-key" },
		});
		const init = { cache: "no-store" } as const;
		const inner = vi.fn(async (input: Request, options?: RequestInit) => {
			expect(input).toBe(request);
			expect(options).toBe(init);
			expect(input.headers.get("authorization")).toBe("Bearer caller-key");
			expect(await input.text()).toBe("original");
			return ok();
		});
		await expect(
			createVeniceFetch(pool, inner as unknown as typeof fetch)(request, init),
		).resolves.toMatchObject({ status: 200 });
		expect(inner).toHaveBeenCalledTimes(1);
	});

	it("pins a paid job to the exact key after failover, including across new wrappers", async () => {
		const affinity = Symbol.for("acb.veniceKeyPool.affinity.v1");
		const box = sandbox();
		const pool = new KeyPool(box);
		const seen: Array<string | null> = [];
		const inner: typeof fetch = async (_input, init) => {
			expect(Object.getOwnPropertySymbols(init ?? {})).not.toContain(affinity);
			const auth = new Headers(init?.headers).get("authorization");
			seen.push(auth);
			return new Response("{}", { status: seen.length === 1 ? 429 : 200 });
		};
		const request: RequestInit = {
			method: "POST",
			body: "{}",
			headers: { authorization: "Bearer primary-key" },
		};
		const queued: { keyId?: string } = {};
		const api = "https://api.venice.ai/api/v1/video";
		const enqueue = { ...request, [affinity]: queued };
		expect((await createVeniceFetch(pool, inner)(`${api}/queue`, enqueue)).ok).toBe(true);
		expect(queued.keyId).toBe(createHash("sha256").update("backup-key").digest("hex"));

		// The primary is eligible again and the original backup filename now has a different key.
		pool.markSuccess("venice");
		writeFileSync(join(box.keyDir, "key2"), "replacement-key");
		writeFileSync(join(box.keyDir, "renamed"), "backup-key");
		const restartedFetch = createVeniceFetch(new KeyPool(box), inner);
		const pinned = { ...request, [affinity]: { keyId: queued.keyId } };
		await restartedFetch(`${api}/retrieve`, pinned);
		await restartedFetch(`${api}/complete`, pinned);
		expect(seen).toEqual([
			"Bearer primary-key",
			"Bearer backup-key",
			"Bearer backup-key",
			"Bearer backup-key",
		]);

		const denied = vi.fn(async () => new Response("denied", { status: 403 }));
		const deniedRes = await createVeniceFetch(new KeyPool(box), denied)(`${api}/retrieve`, pinned);
		expect(deniedRes.status).toBe(403);
		expect(denied).toHaveBeenCalledTimes(1);

		writeFileSync(join(box.keyDir, "renamed"), "replaced-again");
		const missing = await restartedFetch(`${api}/retrieve`, pinned);
		expect(missing.ok).toBe(false);
		expect(await missing.text()).toContain("key that queued this video");
		expect(seen).toHaveLength(4);
	});

	it("returns the refusal when every key is out", async () => {
		const box = sandbox();
		const pool = new KeyPool(box);
		const inner = vi.fn(async () => refused());
		const response = await createVeniceFetch(pool, inner as unknown as typeof fetch)(url, {
			method: "POST",
			body: "{}",
		});
		expect(response.status).toBe(402);
		expect(await response.text()).toBe("{}");
		expect(inner).toHaveBeenCalledTimes(2);
	});
});

describe("balance formatting", () => {
	it("treats DIEM or bundled credits as usable despite a spent USD balance", () => {
		const { text, ok } = formatBalance("venice", {
			accessPermitted: true,
			apiTier: { id: "paid" },
			balances: { USD: -0.00205443, DIEM: 1.4, BUNDLED_CREDITS: 1 },
			nextEpochBegins: "2026-11-10T00:00:00.000Z",
		});
		expect(ok).toBe(true);
		expect(text).toContain("USD -0.002054");
		expect(text).toContain("usable · paid · resets");
	});

	it("reports an empty key as exhausted", () => {
		const { text, ok } = formatBalance("key2", {
			accessPermitted: true,
			balances: { USD: 0, DIEM: 0, BUNDLED_CREDITS: 0 },
		});
		expect(ok).toBe(false);
		expect(text).toContain("exhausted");
	});
});
