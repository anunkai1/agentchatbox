import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = join(import.meta.dirname, "../extensions/delegate/cli.mjs");
const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
let server: Server;
let base = "";
const records = mkdtempSync(join(tmpdir(), "acb-delegate-cli-"));
const cache = join(records, "plan-usage-cache.json");
/** Fresh, healthy readings for every provider: no live lookups, no SSH to Server4. */
function writeReadings(left: Record<string, [number, number] | undefined> = {}) {
	const now = Date.now() / 1000;
	const entries = Object.fromEntries(
		(["gpt", "gemini", "claude", "venice"] as const).map((provider) => {
			const pair = left[provider] ?? [90, 90];
			return [
				provider,
				{
					provider,
					status: "ok",
					windows: [
						{ name: "5h", leftPercent: pair[0] },
						{ name: "weekly", leftPercent: pair[1] },
					],
					fetchedAt: now,
				},
			];
		}),
	);
	writeFileSync(cache, JSON.stringify(entries));
}

beforeAll(async () => {
	writeReadings();
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", () => {
			res.setHeader("content-type", "application/json");
			if (req.method === "GET" && req.url === "/api/internal/sessions") {
				res.end(
					JSON.stringify({
						bootId: "b-1",
						sessions: [],
						defaultModel: {
							provider: "antigravity-acp",
							modelId: "gemini-4-hydrogen",
							thinkingLevel: "high",
						},
					}),
				);
				return;
			}
			requests.push({ url: req.url ?? "", body: JSON.parse(raw) });
			res.end(
				JSON.stringify(req.url === "/api/internal/sessions" ? { sessionId: "w-1" } : { ok: true }),
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (addr && typeof addr === "object") base = `http://127.0.0.1:${addr.port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function run(
	args: string[],
	input: string,
	extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
	return new Promise((resolve) => {
		const child = execFile(
			process.execPath,
			["--no-experimental-strip-types", CLI, ...args],
			{
				// Claude Code starts outside the checkout; native TS support is optional.
				cwd: tmpdir(),
				env: {
					...process.env,
					ACB_INTERNAL_URL: base,
					ACB_INTERNAL_TOKEN: "t",
					ACB_DELEGATIONS_DIR: records,
					ACB_ROUTING_OFFLINE: "1",
					ACB_PLAN_USAGE_CACHE: cache,
					ACB_CHAT_ID: "parent-1",
					ACB_CHAT_MODEL: "openai/gpt-6.1-sol",
					ACB_CHAT_THINKING: "high",
					ACB_CLAUDE_MODE: "opus",
					...extraEnv,
				},
			},
			(error, stdout, stderr) =>
				resolve({ stdout, stderr, code: error ? Number(error.code ?? 1) : 0 }),
		);
		child.stdin?.end(input);
	});
}

describe("delegate CLI (Claude Code's way to delegate)", () => {
	it("starts a Claude Code worker for this chat", async () => {
		const out = await run(["start", "--title", "Fix page", "--cwd", tmpdir()], "The brief");
		expect(out.stdout).toContain("[Fix page](/s/w-1)");
		expect(out.stdout).toContain("Claude Code opus");
		expect(requests[0].body).toMatchObject({
			cwd: tmpdir(),
			provider: "openai",
			modelId: "gpt-6.1-sol",
		});
		expect(requests[1]).toMatchObject({
			url: "/api/internal/sessions/w-1/prompt",
			body: { message: "/delegate start w-1" },
		});
		const record = JSON.parse(readFileSync(join(records, "w-1.json"), "utf8"));
		expect(record).toMatchObject({
			parentSessionId: "parent-1",
			claude: "opus",
			task: "The brief",
		});
	});

	it("messages a worker and lists workers", async () => {
		requests.length = 0;
		expect((await run(["message", "w-1"], "Also check mobile")).stdout).toContain("Sent to");
		expect(requests[0]).toMatchObject({
			url: "/api/internal/sessions/w-1/prompt",
			body: { message: "Also check mobile" },
		});
		const status = await run(["status"], "");
		expect(status.stdout).toContain("[Fix page](/s/w-1)");
		expect(status.stdout).toContain("w-1  Fix page");
	});

	it("explains itself and fails clearly outside a chat", async () => {
		const help = await run(["help"], "");
		expect(help.code, help.stderr).toBe(0);
		expect(help.stdout).toContain(`node ${CLI} start --title`);
		expect(help.stdout).toContain("--thinking");
		const out = await run(["message", "nope"], "x");
		expect(out.code).not.toBe(0);
		expect(out.stderr).toContain("no worker with id nope");
	});

	it("rejects incomplete explicit models instead of silently choosing a default", async () => {
		for (const suffix of [[], ["typo"], ["provider/"], ["/model"], ["--other"]]) {
			requests.length = 0;
			const out = await run(
				["start", "--title", "Invalid model", "--cwd", tmpdir(), "--model", ...suffix],
				"The brief",
			);
			expect(out.code).not.toBe(0);
			expect(out.stderr).toContain("--model must be");
			expect(requests).toHaveLength(0);
		}
	});

	it("uses ACB defaultModel when ACB_CLAUDE_MODE is unset", async () => {
		requests.length = 0;
		const out = await run(
			["start", "--title", "Default model check", "--cwd", tmpdir()],
			"The brief",
			{ ACB_CLAUDE_MODE: "", ACB_CHAT_THINKING: "off" },
		);
		expect(out.code, out.stderr).toBe(0);
		expect(requests[0].body).toMatchObject({
			provider: "antigravity-acp",
			modelId: "gemini-4-hydrogen",
			thinkingLevel: "high",
		});
	});

	it("sets thinkingLevel on Pi workers with --thinking", async () => {
		requests.length = 0;
		const explicit = await run(
			[
				"start",
				"--title",
				"Pi worker with thinking",
				"--cwd",
				tmpdir(),
				"--model",
				"openai/gpt-6.2-sol",
				"--thinking",
				"XHIGH",
			],
			"The brief",
			{ ACB_CHAT_THINKING: "low" },
		);
		expect(explicit.code, explicit.stderr).toBe(0);
		expect(requests[0].body).toMatchObject({
			provider: "openai",
			modelId: "gpt-6.2-sol",
			thinkingLevel: "xhigh",
		});

		requests.length = 0;
		const fallback = await run(
			["start", "--title", "Default Pi with thinking", "--cwd", tmpdir(), "--thinking", "low"],
			"The brief",
			{ ACB_CLAUDE_MODE: "" },
		);
		expect(fallback.code, fallback.stderr).toBe(0);
		expect(requests[0].body).toMatchObject({
			provider: "antigravity-acp",
			modelId: "gemini-4-hydrogen",
			thinkingLevel: "low",
		});
	});

	it("rejects invalid --thinking values and --thinking on Claude Code workers", async () => {
		for (const suffix of [[], ["ultra"], ["--other"]]) {
			requests.length = 0;
			const out = await run(
				[
					"start",
					"--title",
					"Bad thinking",
					"--cwd",
					tmpdir(),
					"--model",
					"openai/gpt-6.2-sol",
					"--thinking",
					...suffix,
				],
				"The brief",
			);
			expect(out.code).not.toBe(0);
			expect(out.stderr).toContain("--thinking must be one of:");
			expect(requests).toHaveLength(0);
		}

		for (const modelArgs of [[], ["--model", "sonnet"]]) {
			requests.length = 0;
			const out = await run(
				[
					"start",
					"--title",
					"Claude thinking",
					"--cwd",
					tmpdir(),
					...modelArgs,
					"--thinking",
					"low",
				],
				"The brief",
			);
			expect(out.code).not.toBe(0);
			expect(out.stderr).toContain("--thinking only applies to Pi models");
			expect(requests).toHaveLength(0);
		}
	});
});

describe("delegate CLI allowance checks", () => {
	afterAll(() => writeReadings());

	it("refuses a Claude Code worker, starting nothing, when its allowance is short", async () => {
		writeReadings({ claude: [90, 8], gpt: [3, 35] });
		requests.length = 0;
		const out = await run(["start", "--title", "Short", "--cwd", tmpdir()], "The brief");
		expect(out.code).not.toBe(0);
		expect(out.stderr).toContain("Not started");
		expect(out.stderr).toContain("Pause major planning");
		expect(requests).toHaveLength(0);
	});

	it("honours or refuses a named model; it never swaps it for another", async () => {
		// Earlier tests left one Gemini worker running (12% set aside): 30 - 12 = 18, short only.
		writeReadings({ gemini: [90, 30] });
		requests.length = 0;
		const refused = await run(
			[
				"start",
				"--title",
				"Named",
				"--cwd",
				tmpdir(),
				"--model",
				"antigravity-acp/gemini-4-hydrogen",
			],
			"The brief",
		);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toContain("no other model was substituted");
		expect(requests).toHaveLength(0);
		const small = await run(
			[
				"start",
				"--title",
				"Named short",
				"--cwd",
				tmpdir(),
				"--model",
				"antigravity-acp/gemini-4-hydrogen",
				"--size",
				"short",
			],
			"The brief",
		);
		expect(small.code, small.stderr).toBe(0);
		expect(requests[0].body).toMatchObject({
			provider: "antigravity-acp",
			modelId: "gemini-4-hydrogen",
		});
	});

	it("validates --size", async () => {
		requests.length = 0;
		const out = await run(["start", "--title", "S", "--cwd", tmpdir(), "--size", "huge"], "b");
		expect(out.code).not.toBe(0);
		expect(out.stderr).toContain("--size must be one of");
		expect(requests).toHaveLength(0);
	});

	it("prints a sanitised usage report with the coordinator's own allowance", async () => {
		writeReadings({ gpt: [3, 35] });
		const out = await run(["usage"], "");
		expect(out.code, out.stderr).toBe(0);
		const report = JSON.parse(out.stdout);
		expect(report.coordinator).toMatchObject({ model: "openai/gpt-6.3-astra", state: "paused" });
		expect(report.providers.map((p: { provider: string }) => p.provider)).toContain("claude");
		expect(out.stdout).not.toMatch(/token|secret|Bearer/i);
	});

	it("re-runs a quota-failed worker once", async () => {
		writeReadings();
		const failed = {
			id: "quota-old",
			title: "Poker solver",
			task: "ORIGINAL BRIEF",
			cwd: tmpdir(),
			parentSessionId: "parent-1",
			parentModel: { provider: "openai", modelId: "gpt-6.3-astra", thinkingLevel: "high" },
			workerModel: { provider: "venice", modelId: "gemini-4-neon", thinkingLevel: "high" },
			status: "failed",
			summary: "402 Insufficient USD or Diem balance",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			reportSeq: 1,
		};
		writeFileSync(join(records, "quota-old.json"), JSON.stringify(failed));
		requests.length = 0;
		const first = await run(["retry", "quota-old"], "");
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("Re-run started");
		const created = JSON.parse(readFileSync(join(records, "w-1.json"), "utf8"));
		expect(created.task).toContain("ORIGINAL BRIEF");
		expect(created.routing.retryOf).toBe("quota-old");
		const second = await run(["retry", "quota-old"], "");
		expect(second.code).not.toBe(0);
		expect(second.stderr).toContain("already re-run once");
	});
});
