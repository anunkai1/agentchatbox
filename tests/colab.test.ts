import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import registerColab from "../extensions/colab/index.js";
import {
	buildUniqueUploadName,
	ColabLeaseStore,
	type CommandOutput,
	downloadFileFromColab,
	ensureColabWatchdog,
	execBashOnColab,
	execPythonOnColab,
	formatStatusSnapshot,
	getColabStatus,
	isVideoFilename,
	parseColabSessions,
	parseColabUsage,
	resolveLocalInputPath,
	startColabSession,
	stopAllColabSessions,
	stopColabSession,
	sweepExpiredColabLeases,
	uploadFileToColab,
	validateSessionName,
} from "../extensions/colab/lib.js";

const tempDirs: string[] = [];
const savedEnv = {
	COLAB_BIN: process.env.COLAB_BIN,
	ACB_COLAB_LEASES_DIR: process.env.ACB_COLAB_LEASES_DIR,
	ACB_COLAB_WATCHDOG_POLL_MS: process.env.ACB_COLAB_WATCHDOG_POLL_MS,
};

function restoreEnv(): void {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
}

afterEach(() => {
	vi.useRealTimers();
	restoreEnv();
	for (const dir of tempDirs.splice(0)) {
		const pidPath = join(dir, ".watchdog.pid");
		if (existsSync(pidPath)) {
			try {
				const pid = Number(readFileSync(pidPath, "utf8").trim());
				if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
					process.kill(pid, "SIGTERM");
				}
			} catch {
				// already exited
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("colab parsing and naming helpers", () => {
	it("parses colab usage output", () => {
		const parsed = parseColabUsage(
			"Current balance: 199.45 compute units\nUsage rate: 10.20/hr\nActive assignments: 1\n",
		);
		expect(parsed.balanceUnits).toBe(199.45);
		expect(parsed.usageRateHourly).toBe(10.2);
		expect(parsed.activeAssignments).toBe(1);
	});

	it("parses colab sessions lines and ignores empty notice", () => {
		expect(parseColabSessions("[colab] No active sessions found on server.\n")).toEqual([]);
		const parsed = parseColabSessions(
			"[colab] gpu-t4-s-abc | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE\n" +
				"[?] gpu-a100-s-xyz | Hardware: A100 | Shape: High-RAM | Variant: GPU\n",
		);
		expect(parsed).toEqual([
			{
				name: "colab",
				endpoint: "gpu-t4-s-abc",
				hardware: "T4",
				shape: "Standard",
				variant: "GPU",
			},
			{
				name: "?",
				endpoint: "gpu-a100-s-xyz",
				hardware: "A100",
				shape: "High-RAM",
				variant: "GPU",
			},
		]);
	});

	it("formats status snapshots clearly", () => {
		const text = formatStatusSnapshot({
			usage: {
				balanceUnits: 200,
				usageRateHourly: 0,
				activeAssignments: 1,
				raw: "",
			},
			sessions: [
				{
					name: "h3",
					endpoint: "gpu-l4-1",
					hardware: "L4",
					shape: "Standard",
					variant: "GPU",
				},
			],
			rawSessions: "",
		});
		expect(text).toContain("Balance: **200.00** compute units");
		expect(text).toContain("`h3` — L4 (Standard, GPU)");
	});

	it("validates session names and rejects traversal or spaces", () => {
		expect(validateSessionName("colab-1.test_a")).toBe("colab-1.test_a");
		expect(() => validateSessionName("")).toThrow();
		expect(() => validateSessionName("bad name")).toThrow();
		expect(() => validateSessionName("../escape")).toThrow();
	});

	it("creates unique upload filenames preserving extension and video detection", () => {
		const now = new Date("2026-11-20T12:34:56Z");
		const a = buildUniqueUploadName("/content/out/clip final.mp4", now);
		const b = buildUniqueUploadName("/content/out/clip final.mp4", now);
		expect(a).toMatch(/^colab-20261120-123456-[0-9a-f]{6}-clip_final\.mp4$/);
		expect(b).not.toBe(a);
		expect(isVideoFilename(a)).toBe(true);
		expect(isVideoFilename("result.png")).toBe(false);
	});

	it("resolves /uploads/<name> paths safely inside uploadsDir", () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-uploads-"));
		tempDirs.push(dir);
		const sample = join(dir, "ref.png");
		writeFileSync(sample, "png");
		expect(resolveLocalInputPath("/uploads/ref.png", dir)).toBe(sample);
		expect(() => resolveLocalInputPath("/uploads/missing.png", dir)).toThrow();
		expect(() => resolveLocalInputPath("/uploads/../etc/passwd", dir)).toThrow();
	});
});

describe("colab CLI wrappers", () => {
	it("fetches status, starts with flags, executes python/bash, and stops all named sessions", async () => {
		const calls: Array<{ args: string[]; stdin?: string }> = [];
		const mockExec = async (args: string[], opts?: { stdin?: string }): Promise<CommandOutput> => {
			calls.push({ args, stdin: opts?.stdin });
			if (args[0] === "usage") {
				return {
					stdout:
						"Current balance: 198.50 compute units\nUsage rate: 2.00/hr\nActive assignments: 2\n",
					stderr: "",
					exitCode: 0,
				};
			}
			if (args[0] === "sessions") {
				return {
					stdout:
						"[s1] ep-1 | Hardware: L4 | Shape: Standard | Variant: GPU\n" +
						"[?] ep-2 | Hardware: T4 | Shape: Standard | Variant: GPU\n",
					stderr: "",
					exitCode: 0,
				};
			}
			return { stdout: "[colab] ok", stderr: "", exitCode: 0 };
		};

		const snap = await getColabStatus(mockExec);
		expect(snap.sessions).toHaveLength(2);

		await startColabSession({ session: "s1", gpu: "A100", highMem: true }, mockExec);
		expect(calls.some((c) => c.args.join(" ") === "new -s s1 --gpu A100 --high-mem")).toBe(true);

		const bashRes = await execBashOnColab({ session: "s1", command: "nvidia-smi" }, mockExec);
		expect(bashRes.exitCode).toBe(0);
		expect(calls.at(-1)?.args).toEqual(["ssh", "-s", "s1", "--", "bash", "-s"]);
		expect(calls.at(-1)?.stdin).toContain("set -e\nnvidia-smi");

		const pyRes = await execPythonOnColab({ session: "s1", code: "print(42)" }, mockExec);
		expect(pyRes.exitCode).toBe(0);
		expect(calls.at(-1)?.args.slice(0, 4)).toEqual(["exec", "-s", "s1", "-f"]);

		const stopped = await stopAllColabSessions(mockExec);
		expect(stopped).toHaveLength(2);
		expect(calls.some((c) => c.args.join(" ") === "stop -s s1")).toBe(true);
		expect(stopped[1]).toContain("Orphan session ep-2");

		await stopColabSession("s1", mockExec);
		expect(calls.at(-1)?.args).toEqual(["stop", "-s", "s1"]);
	});

});

describe("colab shared runtime lease and watchdog", () => {
	it("renews warm runtime leases across independent processes without premature expiry", async () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-leases-"));
		tempDirs.push(dir);
		let nowMs = 1_700_000_000_000;
		const storeA = new ColabLeaseStore({ dir, now: () => nowMs, isPidAlive: () => true });
		const storeB = new ColabLeaseStore({ dir, now: () => nowMs, isPidAlive: () => true });
		const stopped: string[] = [];

		await storeA.schedule("warm-1", 10);
		expect((await storeA.get("warm-1"))?.expiresAt).toBe(nowMs + 10 * 60_000);

		// At t = 8m, a second chat/process uses the same VM without re-specifying idleMinutes.
		nowMs += 8 * 60_000;
		const opId = await storeB.acquireOp("warm-1", 2002);
		await storeB.releaseOp("warm-1", opId);

		// Past chat A's original 10m deadline (t = 11m), the VM must NOT be stopped.
		nowMs += 3 * 60_000;
		const sweep1 = await sweepExpiredColabLeases(
			storeA,
			async (name) => {
				stopped.push(name);
			},
			nowMs,
		);
		expect(stopped).toEqual([]);
		expect(sweep1.remainingTimedLeases).toBe(1);

		// At t = 18m (10m after chat B finished), the VM is idle and gets stopped once.
		nowMs += 7 * 60_000;
		const sweep2 = await sweepExpiredColabLeases(
			storeA,
			async (name) => {
				stopped.push(name);
			},
			nowMs,
		);
		expect(stopped).toEqual(["warm-1"]);
		expect(sweep2.remainingTimedLeases).toBe(0);
		expect(await storeA.get("warm-1")).toBeNull();
	});

	it("never stops a runtime while a long-running operation is active, then restarts idle countdown after release", async () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-leases-active-"));
		tempDirs.push(dir);
		let nowMs = 1_700_000_000_000;
		const store = new ColabLeaseStore({ dir, now: () => nowMs, isPidAlive: (pid) => pid === 4242 });
		const stopped: string[] = [];

		await store.schedule("warm-2", 10);
		nowMs += 5 * 60_000;
		const opId = await store.acquireOp("warm-2", 4242);

		// Advance well past initial 10m timeout while op is still running (t = 20m).
		nowMs += 15 * 60_000;
		const midSweep = await sweepExpiredColabLeases(
			store,
			async (name) => {
				stopped.push(name);
			},
			nowMs,
		);
		expect(stopped).toEqual([]);
		expect(midSweep.remainingTimedLeases).toBe(1);

		// Op finishes at t = 20m -> idle countdown begins fresh until t = 30m.
		await store.releaseOp("warm-2", opId);
		nowMs += 9 * 60_000;
		await sweepExpiredColabLeases(
			store,
			async (name) => {
				stopped.push(name);
			},
			nowMs,
		);
		expect(stopped).toEqual([]);

		nowMs += 1 * 60_000;
		await sweepExpiredColabLeases(
			store,
			async (name) => {
				stopped.push(name);
			},
			nowMs,
		);
		expect(stopped).toEqual(["warm-2"]);
	});

	it("prunes active operations from crashed PIDs so dead processes cannot pin a VM forever", async () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-leases-deadpid-"));
		tempDirs.push(dir);
		let nowMs = 1_700_000_000_000;
		let workerAlive = true;
		const store = new ColabLeaseStore({
			dir,
			now: () => nowMs,
			isPidAlive: (pid) => (pid === 7777 ? workerAlive : false),
		});
		const stopped: string[] = [];

		await store.schedule("warm-3", 10);
		await store.acquireOp("warm-3", 7777);

		// Worker dies and timeout passes.
		workerAlive = false;
		nowMs += 15 * 60_000;
		await sweepExpiredColabLeases(
			store,
			async (name) => {
				stopped.push(name);
			},
			nowMs,
		);
		expect(stopped).toEqual(["warm-3"]);
		expect(await store.get("warm-3")).toBeNull();
	});

	it("detached watchdog stops expired warm sessions without any in-process timer and exits cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-watchdog-"));
		tempDirs.push(dir);
		const logFile = join(dir, "colab-calls.log");
		const fakeBin = join(dir, "fake-colab.sh");
		writeFileSync(
			fakeBin,
			`#!/bin/sh\necho "$*" >> "${logFile}"\nexit 0\n`,
		);
		chmodSync(fakeBin, 0o755);

		const store = new ColabLeaseStore({ dir });
		// ~250ms idle timeout
		await store.schedule("detached-1", 0.25 / 60);
		ensureColabWatchdog(dir, {
			env: {
				COLAB_BIN: fakeBin,
				ACB_COLAB_WATCHDOG_POLL_MS: "60",
			},
		});

		const deadline = Date.now() + 8_000;
		while (Date.now() < deadline) {
			const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
			const leaseGone = !existsSync(join(dir, "detached-1.json"));
			const watchdogGone = !existsSync(join(dir, ".watchdog.pid"));
			if (log.includes("stop -s detached-1") && leaseGone && watchdogGone) break;
			await new Promise((r) => setTimeout(r, 50));
		}

		expect(existsSync(logFile) ? readFileSync(logFile, "utf8") : "").toContain(
			"stop -s detached-1",
		);
		expect(existsSync(join(dir, "detached-1.json"))).toBe(false);
		expect(existsSync(join(dir, ".watchdog.pid"))).toBe(false);
	});

	it("tracks active operations and renews shared leases across separate colab extension instances", async () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-ext-shared-"));
		tempDirs.push(dir);
		const fakeBin = join(dir, "fake-colab.sh");
		const startedMarker = join(dir, "exec-started");
		const releaseMarker = join(dir, "exec-release");
		writeFileSync(
			fakeBin,
			`#!/bin/sh
case "$1" in
  new) echo "[colab] started $3"; exit 0 ;;
  stop) echo "[colab] stopped $3"; exit 0 ;;
  ssh)
    touch "${startedMarker}"
    i=0
    while [ ! -f "${releaseMarker}" ] && [ "$i" -lt 80 ]; do
      sleep 0.05
      i=$((i + 1))
    done
    echo "ok"
    exit 0
    ;;
  *) echo "[colab] ok"; exit 0 ;;
esac
`,
		);
		chmodSync(fakeBin, 0o755);

		process.env.COLAB_BIN = fakeBin;
		process.env.ACB_COLAB_LEASES_DIR = dir;
		process.env.ACB_COLAB_WATCHDOG_POLL_MS = "80";

		const mountTool = () => {
			let execFn!: (
				id: string,
				params: Record<string, unknown>,
				signal?: AbortSignal,
			) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
			registerColab({
				registerTool: (def: { execute: typeof execFn }) => {
					execFn = def.execute;
				},
				registerCommand: () => {},
				sendMessage: () => {},
			} as never);
			return execFn;
		};

		const chatA = mountTool();
		const chatB = mountTool();
		const store = new ColabLeaseStore({ dir });

		const startRes = await chatA("1", {
			action: "start",
			session: "shared-vm",
			idle_minutes: 15,
		});
		expect(startRes.isError).toBeFalsy();
		const leaseAfterStart = await store.get("shared-vm");
		expect(leaseAfterStart?.idleMinutes).toBe(15);

		// Chat B starts a command on the warm VM started by Chat A.
		const execPromise = chatB("2", {
			action: "exec",
			session: "shared-vm",
			command: "echo hi",
		});

		const waitDeadline = Date.now() + 4_000;
		while (!existsSync(startedMarker) && Date.now() < waitDeadline) {
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(existsSync(startedMarker)).toBe(true);

		const leaseMidExec = await store.get("shared-vm");
		expect(Object.keys(leaseMidExec?.activeOps ?? {})).toHaveLength(1);

		// Allow exec to complete.
		writeFileSync(releaseMarker, "go");
		const execRes = await execPromise;
		expect(execRes.isError).toBeFalsy();

		const leaseAfterExec = await store.get("shared-vm");
		expect(Object.keys(leaseAfterExec?.activeOps ?? {})).toHaveLength(0);
		expect(leaseAfterExec?.idleMinutes).toBe(15);
		expect(leaseAfterExec!.expiresAt!).toBeGreaterThanOrEqual(leaseAfterStart!.expiresAt!);

		// Stop cleans up the shared lease so watchdog exits cleanly.
		await chatA("3", { action: "stop", session: "shared-vm" });
		expect(await store.get("shared-vm")).toBeNull();

		const exitDeadline = Date.now() + 4_000;
		while (existsSync(join(dir, ".watchdog.pid")) && Date.now() < exitDeadline) {
			await new Promise((r) => setTimeout(r, 40));
		}
		expect(existsSync(join(dir, ".watchdog.pid"))).toBe(false);
	});
});

describe("colab extension registration", () => {
	it("registers the colab tool and /colab command cleanly", async () => {
		const tools = new Map<
			string,
			{ name: string; exposure?: string; execute: (...args: never[]) => unknown }
		>();
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const notes: string[] = [];

		registerColab({
			registerTool: (def: {
				name: string;
				exposure?: string;
				execute: (...args: never[]) => unknown;
			}) => {
				tools.set(def.name, def);
			},
			registerCommand: (
				name: string,
				def: { handler: (args: string, ctx: unknown) => Promise<void> },
			) => {
				commands.set(name, def);
			},
			sendMessage: (msg: { content: string }) => {
				notes.push(msg.content);
			},
		} as never);

		expect(tools.has("colab")).toBe(true);
		expect(tools.get("colab")?.exposure).toBe("deferred");
		expect(commands.has("colab")).toBe(true);

		await commands.get("colab")!.handler("help", {});
		expect(notes[0]).toContain("/colab stop --all");
	});
});

function openFdsMatching(substring: string): string[] {
	const matches: string[] = [];
	for (const entry of readdirSync("/proc/self/fd")) {
		try {
			const target = readlinkSync(`/proc/self/fd/${entry}`);
			if (target.includes(substring)) matches.push(target);
		} catch {
			// fd closed while iterating
		}
	}
	return matches;
}

describe("colab file transfer timeout cleanup", () => {
	it("destroys the temp WriteStream and removes the temp file on download timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-dl-timeout-"));
		tempDirs.push(dir);
		const uploadsDir = join(dir, "uploads");
		const fakeBin = join(dir, "fake-colab.sh");
		// Stay alive briefly after SIGTERM so we can verify out.destroy() closed the fd
		// before the child exits.
		writeFileSync(
			fakeBin,
			"#!/bin/sh\ntrap 'sleep 0.35; exit 0' TERM\nprintf partial\nsleep 5\n",
		);
		chmodSync(fakeBin, 0o755);

		await expect(
			downloadFileFromColab({
				session: "s1",
				remotePath: "/content/out.bin",
				uploadsDir,
				timeoutMs: 80,
				bin: fakeBin,
			}),
		).rejects.toThrow("Download timed out for /content/out.bin");

		expect(readdirSync(uploadsDir)).toEqual([]);
		// Allow stream close callback on the next turn, well before the child's 350 ms exit.
		await new Promise((r) => setTimeout(r, 40));
		expect(openFdsMatching(uploadsDir)).toEqual([]);
	});

	it("destroys the ReadStream on upload timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "colab-ul-timeout-"));
		tempDirs.push(dir);
		const localFile = join(dir, "payload.bin");
		// Larger than pipe buffer so ReadStream stays open until destroyed.
		writeFileSync(localFile, Buffer.alloc(512 * 1024, 0x61));
		const fakeBin = join(dir, "fake-colab.sh");
		writeFileSync(
			fakeBin,
			"#!/bin/sh\ntrap 'sleep 0.35; exit 0' TERM\nsleep 5\n",
		);
		chmodSync(fakeBin, 0o755);

		await expect(
			uploadFileToColab({
				session: "s1",
				localPath: localFile,
				remotePath: "/content/payload.bin",
				timeoutMs: 80,
				bin: fakeBin,
			}),
		).rejects.toThrow(`Upload timed out for ${localFile}`);

		// Allow stream close callback on the next turn, well before the child's 350 ms exit.
		await new Promise((r) => setTimeout(r, 40));
		expect(openFdsMatching(localFile)).toEqual([]);
	});
});

