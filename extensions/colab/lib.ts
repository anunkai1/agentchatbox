import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_COLAB_BIN =
	process.env.COLAB_BIN?.trim() || join(homedir(), ".local", "bin", "colab");

export function resolveColabBin(): string {
	return process.env.COLAB_BIN?.trim() || DEFAULT_COLAB_BIN;
}

export const DEFAULT_IDLE_MINUTES = 30;
export const MAX_IDLE_MINUTES = 240;
export const DEFAULT_TASK_TIMEOUT_MS = 20 * 60 * 1000;
export const MAX_TASK_TIMEOUT_MS = 60 * 60 * 1000;
export const PROVISION_TIMEOUT_MS = 3 * 60 * 1000;
export const CONTROL_TIMEOUT_MS = 30 * 1000;

export const GPU_TYPES = ["T4", "L4", "G4", "A100", "H100"] as const;
export const TPU_TYPES = ["v5e1", "v6e1"] as const;
export type GpuType = (typeof GPU_TYPES)[number];
export type TpuType = (typeof TPU_TYPES)[number];

const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UPLOAD_PATH_RE = /^\/uploads\/([A-Za-z0-9][A-Za-z0-9._-]{0,255})$/;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov)$/i;

export interface CommandOutput {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export interface RunCommandOptions {
	stdin?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export type ExecColabFn = (args: string[], options?: RunCommandOptions) => Promise<CommandOutput>;

export interface ColabSessionInfo {
	name: string;
	endpoint: string;
	hardware: string;
	shape: string;
	variant: string;
}

export interface ColabUsageInfo {
	balanceUnits: number | null;
	usageRateHourly: number | null;
	activeAssignments: number | null;
	raw: string;
}

export interface ColabStatusSnapshot {
	usage: ColabUsageInfo;
	sessions: ColabSessionInfo[];
	rawSessions: string;
}

export interface UploadedArtifact {
	remotePath: string;
	localPath: string;
	filename: string;
	url: string;
	bytes: number;
	isVideo: boolean;
}

export function resolveUploadsDir(): string {
	return (
		process.env.ACB_UPLOADS_DIR?.trim() ||
		process.env.UPLOADS_DIR?.trim() ||
		resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "uploads")
	);
}

export function validateSessionName(name: string): string {
	const trimmed = name.trim();
	if (!SESSION_NAME_RE.test(trimmed)) {
		throw new Error(
			`Invalid session name "${name}". Use 1-64 alphanumeric characters, dots, dashes, or underscores.`,
		);
	}
	return trimmed;
}

export function makeEphemeralSessionName(): string {
	return `colab-${randomBytes(3).toString("hex")}`;
}

export function buildUniqueUploadName(remotePath: string, now = new Date()): string {
	const rawBase = basename(remotePath.trim() || "output.bin");
	const ext = extname(rawBase)
		.replace(/[^A-Za-z0-9.]/g, "")
		.slice(0, 16);
	const stemRaw = ext ? rawBase.slice(0, rawBase.length - ext.length) : rawBase;
	const stem = stemRaw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^_+/, "") || "output";
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp =
		`${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
		`${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
	const tag = randomBytes(3).toString("hex");
	const maxStemLen = Math.max(8, 180 - stamp.length - tag.length - ext.length - 8);
	return `colab-${stamp}-${tag}-${stem.slice(0, maxStemLen)}${ext}`;
}

export function resolveLocalInputPath(
	localOrUploadUrl: string,
	uploadsDir = resolveUploadsDir(),
): string {
	const trimmed = localOrUploadUrl.trim();
	let resolved: string;
	if (trimmed.startsWith("/uploads/")) {
		const uploadMatch = UPLOAD_PATH_RE.exec(trimmed);
		if (!uploadMatch) {
			throw new Error(`Invalid /uploads/ path: ${localOrUploadUrl}`);
		}
		resolved = join(uploadsDir, uploadMatch[1]);
	} else {
		resolved = resolve(trimmed);
	}
	if (!existsSync(resolved)) {
		throw new Error(`Input file not found: ${localOrUploadUrl}`);
	}
	const st = statSync(resolved);
	if (!st.isFile()) {
		throw new Error(`Input path is not a regular file: ${localOrUploadUrl}`);
	}
	return resolved;
}

export function isVideoFilename(name: string): boolean {
	return VIDEO_EXT_RE.test(name.trim());
}

export function parseColabUsage(text: string): ColabUsageInfo {
	const balanceMatch = /Current balance:\s*([0-9]+(?:\.[0-9]+)?)\s+compute units/i.exec(text);
	const rateMatch = /Usage rate:\s*([0-9]+(?:\.[0-9]+)?)\s*\/hr/i.exec(text);
	const countMatch = /Active assignments:\s*([0-9]+)/i.exec(text);
	return {
		balanceUnits: balanceMatch ? Number(balanceMatch[1]) : null,
		usageRateHourly: rateMatch ? Number(rateMatch[1]) : null,
		activeAssignments: countMatch ? Number(countMatch[1]) : null,
		raw: text.trim(),
	};
}

export function parseColabSessions(text: string): ColabSessionInfo[] {
	const sessions: ColabSessionInfo[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("[colab] No active sessions")) continue;
		const match =
			/^\[([^\]]+)\]\s+(\S+)\s+\|\s+Hardware:\s+([^|]+?)\s+\|\s+Shape:\s+([^|]+?)\s+\|\s+Variant:\s+(.+?)(?:\s+\|\s+Status:\s+.+)?$/.exec(
				line,
			);
		if (!match) continue;
		sessions.push({
			name: match[1].trim(),
			endpoint: match[2].trim(),
			hardware: match[3].trim(),
			shape: match[4].trim(),
			variant: match[5].trim(),
		});
	}
	return sessions;
}

export function formatStatusSnapshot(snap: ColabStatusSnapshot): string {
	const lines: string[] = [];
	if (snap.usage.balanceUnits !== null) {
		const rate =
			snap.usage.usageRateHourly !== null ? `${snap.usage.usageRateHourly.toFixed(2)}/hr` : "?";
		lines.push(
			`Balance: **${snap.usage.balanceUnits.toFixed(2)}** compute units · Usage rate: **${rate}** · Active: **${snap.sessions.length}**`,
		);
	} else if (snap.usage.raw) {
		lines.push(snap.usage.raw);
	}

	if (snap.sessions.length === 0) {
		lines.push("No active Colab runtimes.");
	} else {
		lines.push("");
		for (const s of snap.sessions) {
			lines.push(`- \`${s.name}\` — ${s.hardware} (${s.shape}, ${s.variant}) · \`${s.endpoint}\``);
		}
	}
	return lines.join("\n");
}

export function runColabCli(
	args: string[],
	options: RunCommandOptions = {},
	bin = resolveColabBin(),
): Promise<CommandOutput> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = execFile(
			bin,
			args,
			{
				timeout: options.timeoutMs ?? CONTROL_TIMEOUT_MS,
				maxBuffer: 16 * 1024 * 1024,
				signal: options.signal,
				env: process.env,
			},
			(error, stdout, stderr) => {
				if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
					rejectPromise(new Error(`colab CLI not found at ${bin}`));
					return;
				}
				if (error && (error as { name?: string }).name === "AbortError") {
					rejectPromise(new Error("Colab command aborted"));
					return;
				}
				const exitCode =
					error && typeof (error as { code?: unknown }).code === "number"
						? ((error as { code: number }).code ?? 1)
						: error
							? 1
							: 0;
				resolvePromise({
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
					exitCode,
				});
			},
		);
		if (options.stdin !== undefined && child.stdin) {
			child.stdin.end(options.stdin);
		}
	});
}

function combinedMessage(out: CommandOutput): string {
	return [out.stdout.trim(), out.stderr.trim()].filter(Boolean).join("\n");
}

export async function getColabStatus(
	exec: ExecColabFn = runColabCli,
	signal?: AbortSignal,
): Promise<ColabStatusSnapshot> {
	const [usageRes, sessionsRes] = await Promise.all([
		exec(["usage"], { timeoutMs: CONTROL_TIMEOUT_MS, signal }),
		exec(["sessions"], { timeoutMs: CONTROL_TIMEOUT_MS, signal }),
	]);
	if (usageRes.exitCode !== 0) {
		throw new Error(combinedMessage(usageRes) || `colab usage failed (exit ${usageRes.exitCode})`);
	}
	if (sessionsRes.exitCode !== 0) {
		throw new Error(
			combinedMessage(sessionsRes) || `colab sessions failed (exit ${sessionsRes.exitCode})`,
		);
	}
	const usage = parseColabUsage(usageRes.stdout);
	const sessions = parseColabSessions(sessionsRes.stdout);
	return {
		usage,
		sessions,
		rawSessions: sessionsRes.stdout.trim(),
	};
}

export async function startColabSession(
	opts: {
		session: string;
		gpu?: GpuType;
		tpu?: TpuType;
		highMem?: boolean;
		signal?: AbortSignal;
	},
	exec: ExecColabFn = runColabCli,
): Promise<string> {
	const name = validateSessionName(opts.session);
	const args = ["new", "-s", name];
	if (opts.gpu) args.push("--gpu", opts.gpu);
	if (opts.tpu) args.push("--tpu", opts.tpu);
	if (opts.highMem) args.push("--high-mem");

	const res = await exec(args, { timeoutMs: PROVISION_TIMEOUT_MS, signal: opts.signal });
	const msg = combinedMessage(res);
	if (res.exitCode !== 0) {
		throw new Error(msg || `colab new failed (exit ${res.exitCode})`);
	}
	return msg;
}

export async function stopColabSession(
	session: string,
	exec: ExecColabFn = runColabCli,
): Promise<string> {
	const name = validateSessionName(session);
	const res = await exec(["stop", "-s", name], { timeoutMs: CONTROL_TIMEOUT_MS });
	const msg = combinedMessage(res);
	if (res.exitCode !== 0) {
		throw new Error(msg || `colab stop failed (exit ${res.exitCode})`);
	}
	return msg;
}

export async function stopAllColabSessions(exec: ExecColabFn = runColabCli): Promise<string[]> {
	const snap = await getColabStatus(exec);
	const results: string[] = [];
	for (const s of snap.sessions) {
		if (s.name === "?") {
			results.push(
				`Orphan session ${s.endpoint} (${s.hardware}) has no local name; stop it from Colab web UI or inspect ~/.config/colab-cli/sessions.json.`,
			);
			continue;
		}
		results.push(await stopColabSession(s.name, exec));
	}
	return results;
}

export async function execPythonOnColab(
	opts: { session: string; code: string; timeoutMs?: number; signal?: AbortSignal },
	exec: ExecColabFn = runColabCli,
): Promise<CommandOutput> {
	const name = validateSessionName(opts.session);
	const scriptPath = join(
		tmpdir(),
		`colab-job-${process.pid}-${randomBytes(4).toString("hex")}.py`,
	);
	await writeFile(scriptPath, opts.code, { encoding: "utf8", mode: 0o600 });
	try {
		return await exec(["exec", "-s", name, "-f", scriptPath], {
			timeoutMs: opts.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
			signal: opts.signal,
		});
	} finally {
		await rm(scriptPath, { force: true }).catch(() => {});
	}
}

export async function execBashOnColab(
	opts: { session: string; command: string; timeoutMs?: number; signal?: AbortSignal },
	exec: ExecColabFn = runColabCli,
): Promise<CommandOutput> {
	const name = validateSessionName(opts.session);
	return exec(["ssh", "-s", name, "--", "bash", "-s"], {
		stdin: `set -e\n${opts.command}\n`,
		timeoutMs: opts.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
		signal: opts.signal,
	});
}

export async function uploadFileToColab(opts: {
	session: string;
	localPath: string;
	remotePath: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	uploadsDir?: string;
	bin?: string;
}): Promise<{ localPath: string; remotePath: string; bytes: number }> {
	const name = validateSessionName(opts.session);
	const localPath = resolveLocalInputPath(opts.localPath, opts.uploadsDir);
	const bytes = statSync(localPath).size;
	const bin = opts.bin ?? resolveColabBin();

	await new Promise<void>((resolvePromise, rejectPromise) => {
		const child = spawn(
			bin,
			[
				"ssh",
				"-s",
				name,
				"--",
				"sh",
				"-c",
				'mkdir -p "$(dirname "$1")" && exec cat > "$1"',
				"_",
				opts.remotePath,
			],
			{ stdio: ["pipe", "pipe", "pipe"], signal: opts.signal },
		);
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		const stream = createReadStream(localPath);
		let settled = false;
		const finish = (err?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) {
				stream.destroy();
				rejectPromise(err);
			} else {
				resolvePromise();
			}
		};
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			finish(new Error(`Upload timed out for ${localPath}`));
		}, opts.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS);

		child.stdin.on("error", () => {});
		child.on("error", (err) => finish(err));
		child.on("close", (code) => {
			if (code === 0) finish();
			else finish(new Error(stderr.trim() || `Upload failed with exit code ${code}`));
		});
		stream.on("error", (err) => {
			child.kill("SIGTERM");
			finish(err);
		});
		stream.pipe(child.stdin);
	});

	return { localPath, remotePath: opts.remotePath, bytes };
}

export async function downloadFileFromColab(opts: {
	session: string;
	remotePath: string;
	uploadsDir?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	bin?: string;
}): Promise<UploadedArtifact> {
	const name = validateSessionName(opts.session);
	const uploadsDir = opts.uploadsDir ?? resolveUploadsDir();
	await mkdir(uploadsDir, { recursive: true, mode: 0o700 });
	const filename = buildUniqueUploadName(opts.remotePath);
	const localPath = join(uploadsDir, filename);
	const tempPath = join(
		uploadsDir,
		`.tmp-${process.pid}-${randomBytes(4).toString("hex")}-${filename}`,
	);
	const bin = opts.bin ?? resolveColabBin();

	try {
		await new Promise<void>((resolvePromise, rejectPromise) => {
			const child = spawn(
				bin,
				[
					"ssh",
					"-s",
					name,
					"--",
					"sh",
					"-c",
					'test -f "$1" && exec cat "$1"',
					"_",
					opts.remotePath,
				],
				{ stdio: ["ignore", "pipe", "pipe"], signal: opts.signal },
			);
			let stderr = "";
			child.stderr.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			const out = createWriteStream(tempPath, { mode: 0o600 });
			let settled = false;
			const finish = (err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (err) {
					out.destroy();
					rejectPromise(err);
				} else {
					resolvePromise();
				}
			};
			const timer = setTimeout(() => {
				child.kill("SIGTERM");
				finish(new Error(`Download timed out for ${opts.remotePath}`));
			}, opts.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS);

			let exitCode: number | null = null;
			let streamClosed = false;
			const maybeDone = () => {
				if (exitCode === null || !streamClosed) return;
				if (exitCode === 0) finish();
				else
					finish(
						new Error(stderr.trim() || `Download failed for ${opts.remotePath} (exit ${exitCode})`),
					);
			};

			child.on("error", (err) => finish(err));
			child.on("close", (code) => {
				exitCode = code ?? 1;
				maybeDone();
			});
			out.on("error", (err) => {
				child.kill("SIGTERM");
				finish(err);
			});
			out.on("finish", () => {
				streamClosed = true;
				maybeDone();
			});

			child.stdout.pipe(out);
		});

		await rename(tempPath, localPath);
		const st = await stat(localPath);
		return {
			remotePath: opts.remotePath,
			localPath,
			filename,
			url: `/uploads/${filename}`,
			bytes: st.size,
			isVideo: isVideoFilename(filename),
		};
	} catch (err) {
		await rm(tempPath, { force: true }).catch(() => {});
		throw err;
	}
}

export interface ColabActiveOp {
	pid: number;
	startedAt: number;
}

export interface ColabRuntimeLease {
	session: string;
	generation: number;
	idleMinutes: number;
	expiresAt: number | null;
	updatedAt: number;
	activeOps: Record<string, ColabActiveOp>;
}

export interface ColabLeaseStoreOptions {
	dir?: string;
	now?: () => number;
	isPidAlive?: (pid: number) => boolean;
	onWatchdogNeeded?: (dir: string) => void;
}

export interface SweepColabLeasesResult {
	stopped: string[];
	remainingTimedLeases: number;
	nextExpiryAt: number | null;
}

const LEASE_LOCK_STALE_MS = 60_000;
const LEASE_LOCK_TIMEOUT_MS = 65_000;
const ALREADY_STOPPED_RE = /\bnot found\b|no active session|does not exist/i;

export function resolveColabLeasesDir(): string {
	return (
		process.env.ACB_COLAB_LEASES_DIR?.trim() || join(homedir(), ".config", "acb", "colab-leases")
	);
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function normalizeIdleMinutes(minutes: number): number {
	if (!Number.isFinite(minutes) || minutes <= 0) return 0;
	return Math.min(minutes, MAX_IDLE_MINUTES);
}

function parseLeaseJson(raw: string, fallbackSession: string): ColabRuntimeLease | null {
	try {
		const parsed = JSON.parse(raw) as Partial<ColabRuntimeLease>;
		if (!parsed || typeof parsed !== "object") return null;
		const session =
			typeof parsed.session === "string" && SESSION_NAME_RE.test(parsed.session)
				? parsed.session
				: fallbackSession;
		const generation =
			typeof parsed.generation === "number" && Number.isFinite(parsed.generation)
				? parsed.generation
				: 0;
		const idleMinutes =
			typeof parsed.idleMinutes === "number" && Number.isFinite(parsed.idleMinutes)
				? normalizeIdleMinutes(parsed.idleMinutes)
				: 0;
		const expiresAt =
			typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
				? parsed.expiresAt
				: null;
		const updatedAt =
			typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
				? parsed.updatedAt
				: 0;
		const activeOps: Record<string, ColabActiveOp> = {};
		if (parsed.activeOps && typeof parsed.activeOps === "object") {
			for (const [opId, op] of Object.entries(parsed.activeOps)) {
				if (
					op &&
					typeof op === "object" &&
					typeof op.pid === "number" &&
					Number.isInteger(op.pid) &&
					op.pid > 0 &&
					typeof op.startedAt === "number" &&
					Number.isFinite(op.startedAt)
				) {
					activeOps[opId] = { pid: op.pid, startedAt: op.startedAt };
				}
			}
		}
		return { session, generation, idleMinutes, expiresAt, updatedAt, activeOps };
	} catch {
		return null;
	}
}

async function readLockOwnerPid(lockPath: string): Promise<number | null> {
	try {
		const text = (await readFile(lockPath, "utf8")).trim();
		const pid = Number(text);
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

async function withSessionLock<T>(dir: string, session: string, fn: () => Promise<T>): Promise<T> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const lockPath = join(dir, `.${session}.lock`);
	const deadline = Date.now() + LEASE_LOCK_TIMEOUT_MS;

	while (true) {
		try {
			const handle = await open(lockPath, "wx", 0o600);
			try {
				await handle.writeFile(String(process.pid), "utf8");
			} finally {
				await handle.close();
			}
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			// Break stale locks left behind by dead processes or ancient timestamps.
			try {
				const [ownerPid, st] = await Promise.all([readLockOwnerPid(lockPath), stat(lockPath)]);
				const deadOwner = ownerPid !== null && !isProcessAlive(ownerPid);
				const expiredLock = Date.now() - st.mtimeMs > LEASE_LOCK_STALE_MS;
				if (deadOwner || expiredLock) {
					await rm(lockPath, { force: true }).catch(() => {});
					continue;
				}
			} catch (statErr) {
				if ((statErr as NodeJS.ErrnoException).code === "ENOENT") continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring Colab lease lock for '${session}'`);
			}
			await new Promise((r) => setTimeout(r, 25));
		}
	}

	try {
		return await fn();
	} finally {
		await rm(lockPath, { force: true }).catch(() => {});
	}
}

export class ColabLeaseStore {
	private readonly explicitDir?: string;
	private readonly now: () => number;
	private readonly isPidAlive: (pid: number) => boolean;
	private readonly onWatchdogNeeded?: (dir: string) => void;

	constructor(options: ColabLeaseStoreOptions = {}) {
		this.explicitDir = options.dir;
		this.now = options.now ?? (() => Date.now());
		this.isPidAlive = options.isPidAlive ?? isProcessAlive;
		this.onWatchdogNeeded = options.onWatchdogNeeded;
	}

	get dir(): string {
		return this.explicitDir ?? resolveColabLeasesDir();
	}

	private leasePath(session: string): string {
		return join(this.dir, `${session}.json`);
	}

	private pruneActiveOps(activeOps: Record<string, ColabActiveOp>): {
		pruned: Record<string, ColabActiveOp>;
		changed: boolean;
	} {
		const pruned: Record<string, ColabActiveOp> = {};
		let changed = false;
		for (const [opId, op] of Object.entries(activeOps)) {
			if (this.isPidAlive(op.pid)) {
				pruned[opId] = op;
			} else {
				changed = true;
			}
		}
		return { pruned, changed };
	}

	private async readRaw(session: string): Promise<ColabRuntimeLease | null> {
		try {
			const raw = await readFile(this.leasePath(session), "utf8");
			return parseLeaseJson(raw, session);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
			return null;
		}
	}

	private async writeAtomic(lease: ColabRuntimeLease): Promise<void> {
		const dir = this.dir;
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const tempPath = join(
			dir,
			`.tmp-${process.pid}-${randomBytes(4).toString("hex")}-${lease.session}.json`,
		);
		try {
			await writeFile(tempPath, JSON.stringify(lease), { encoding: "utf8", mode: 0o600 });
			await rename(tempPath, this.leasePath(lease.session));
		} catch (err) {
			await rm(tempPath, { force: true }).catch(() => {});
			throw err;
		}
	}

	async get(session: string): Promise<ColabRuntimeLease | null> {
		const name = validateSessionName(session);
		return this.readRaw(name);
	}

	async list(): Promise<ColabRuntimeLease[]> {
		let entries: string[];
		try {
			entries = await readdir(this.dir);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
		const leases: ColabRuntimeLease[] = [];
		for (const entry of entries) {
			if (entry.startsWith(".") || !entry.endsWith(".json")) continue;
			const session = entry.slice(0, -".json".length);
			if (!SESSION_NAME_RE.test(session)) continue;
			const lease = await this.readRaw(session);
			if (lease) leases.push(lease);
		}
		return leases;
	}

	async schedule(session: string, idleMinutes?: number): Promise<ColabRuntimeLease> {
		const name = validateSessionName(session);
		const dir = this.dir;
		const lease = await withSessionLock(dir, name, async () => {
			const existing = await this.readRaw(name);
			const { pruned } = this.pruneActiveOps(existing?.activeOps ?? {});
			const mins = normalizeIdleMinutes(
				idleMinutes !== undefined ? idleMinutes : (existing?.idleMinutes ?? DEFAULT_IDLE_MINUTES),
			);
			const nowMs = this.now();
			const updated: ColabRuntimeLease = {
				session: name,
				generation: (existing?.generation ?? 0) + 1,
				idleMinutes: mins,
				expiresAt: mins > 0 ? nowMs + mins * 60_000 : null,
				updatedAt: nowMs,
				activeOps: pruned,
			};
			await this.writeAtomic(updated);
			return updated;
		});
		if (lease.idleMinutes > 0) {
			this.onWatchdogNeeded?.(dir);
		}
		return lease;
	}

	async acquireOp(session: string, pid = process.pid): Promise<string> {
		const name = validateSessionName(session);
		const dir = this.dir;
		const opId = `${pid}-${randomBytes(4).toString("hex")}`;
		const lease = await withSessionLock(dir, name, async () => {
			const existing = await this.readRaw(name);
			const { pruned } = this.pruneActiveOps(existing?.activeOps ?? {});
			const nowMs = this.now();
			const mins = existing ? existing.idleMinutes : DEFAULT_IDLE_MINUTES;
			pruned[opId] = { pid, startedAt: nowMs };
			const updated: ColabRuntimeLease = {
				session: name,
				generation: (existing?.generation ?? 0) + 1,
				idleMinutes: mins,
				expiresAt: existing ? existing.expiresAt : mins > 0 ? nowMs + mins * 60_000 : null,
				updatedAt: nowMs,
				activeOps: pruned,
			};
			await this.writeAtomic(updated);
			return updated;
		});
		if (lease.idleMinutes > 0) {
			this.onWatchdogNeeded?.(dir);
		}
		return opId;
	}

	async releaseOp(
		session: string,
		opId: string,
		idleMinutes?: number,
	): Promise<ColabRuntimeLease | null> {
		const name = validateSessionName(session);
		const dir = this.dir;
		const lease = await withSessionLock(dir, name, async () => {
			const existing = await this.readRaw(name);
			if (!existing) return null;
			const nextOps = { ...existing.activeOps };
			delete nextOps[opId];
			const { pruned } = this.pruneActiveOps(nextOps);
			const mins = normalizeIdleMinutes(
				idleMinutes !== undefined ? idleMinutes : existing.idleMinutes,
			);
			const nowMs = this.now();
			const updated: ColabRuntimeLease = {
				session: name,
				generation: existing.generation + 1,
				idleMinutes: mins,
				expiresAt: mins > 0 ? nowMs + mins * 60_000 : null,
				updatedAt: nowMs,
				activeOps: pruned,
			};
			await this.writeAtomic(updated);
			return updated;
		});
		if (lease && lease.idleMinutes > 0) {
			this.onWatchdogNeeded?.(dir);
		}
		return lease;
	}

	async clear(session: string): Promise<void> {
		const name = validateSessionName(session);
		await withSessionLock(this.dir, name, async () => {
			await rm(this.leasePath(name), { force: true });
		});
	}

	async clearAll(): Promise<void> {
		const leases = await this.list();
		for (const lease of leases) {
			await this.clear(lease.session);
		}
	}

	async sweepSession(
		session: string,
		stopSession: (session: string) => Promise<unknown>,
		nowMs = this.now(),
	): Promise<{ stopped: boolean; timed: boolean; nextExpiryAt: number | null }> {
		const name = validateSessionName(session);
		return withSessionLock(this.dir, name, async () => {
			const lease = await this.readRaw(name);
			if (!lease) return { stopped: false, timed: false, nextExpiryAt: null };
			const { pruned, changed } = this.pruneActiveOps(lease.activeOps);
			if (changed) {
				await this.writeAtomic({ ...lease, activeOps: pruned });
			}
			if (lease.idleMinutes <= 0 || lease.expiresAt === null) {
				return { stopped: false, timed: false, nextExpiryAt: null };
			}
			if (Object.keys(pruned).length > 0) {
				return { stopped: false, timed: true, nextExpiryAt: null };
			}
			if (lease.expiresAt > nowMs) {
				return { stopped: false, timed: true, nextExpiryAt: lease.expiresAt };
			}

			try {
				await stopSession(name);
				await rm(this.leasePath(name), { force: true });
				return { stopped: true, timed: false, nextExpiryAt: null };
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (ALREADY_STOPPED_RE.test(msg)) {
					await rm(this.leasePath(name), { force: true });
					return { stopped: false, timed: false, nextExpiryAt: null };
				}
				return { stopped: false, timed: true, nextExpiryAt: null };
			}
		});
	}
}

export async function sweepExpiredColabLeases(
	store: ColabLeaseStore,
	stopSession: (session: string) => Promise<unknown>,
	nowMs?: number,
): Promise<SweepColabLeasesResult> {
	const leases = await store.list();
	const stopped: string[] = [];
	let remainingTimedLeases = 0;
	let nextExpiryAt: number | null = null;

	for (const lease of leases) {
		const outcome = await store.sweepSession(lease.session, stopSession, nowMs);
		if (outcome.stopped) stopped.push(lease.session);
		if (outcome.timed) remainingTimedLeases++;
		if (outcome.nextExpiryAt !== null) {
			nextExpiryAt =
				nextExpiryAt === null ? outcome.nextExpiryAt : Math.min(nextExpiryAt, outcome.nextExpiryAt);
		}
	}

	return { stopped, remainingTimedLeases, nextExpiryAt };
}

export function ensureColabWatchdog(
	dir = resolveColabLeasesDir(),
	options: { env?: NodeJS.ProcessEnv } = {},
): void {
	const pidPath = join(dir, ".watchdog.pid");
	if (existsSync(pidPath)) {
		try {
			const pid = Number(readFileSync(pidPath, "utf8").trim());
			if (isProcessAlive(pid)) return;
		} catch {
			// Fall through and spawn a watchdog.
		}
	}

	const watchdogScript = resolve(dirname(fileURLToPath(import.meta.url)), "watchdog.mjs");
	const child = spawn(process.execPath, [watchdogScript], {
		detached: true,
		stdio: "ignore",
		env: {
			...process.env,
			...options.env,
			ACB_COLAB_LEASES_DIR: dir,
		},
	});
	child.unref();
}
