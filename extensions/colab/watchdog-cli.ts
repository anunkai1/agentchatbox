import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	ColabLeaseStore,
	isProcessAlive,
	resolveColabLeasesDir,
	stopColabSession,
	sweepExpiredColabLeases,
} from "./lib.js";

const DEFAULT_POLL_MS = 15_000;
const MIN_POLL_MS = 50;
const MAX_POLL_MS = 60_000;
const WATCHDOG_LOCK_STALE_MS = 120_000;

function resolvePollMs(): number {
	const raw = Number(process.env.ACB_COLAB_WATCHDOG_POLL_MS);
	if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_POLL_MS;
	return Math.max(MIN_POLL_MS, Math.min(Math.round(raw), MAX_POLL_MS));
}

async function readPid(path: string): Promise<number | null> {
	try {
		const pid = Number((await readFile(path, "utf8")).trim());
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

async function tryAcquireWatchdogLock(lockPath: string): Promise<boolean> {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const handle = await open(lockPath, "wx", 0o600);
			try {
				await handle.writeFile(String(process.pid), "utf8");
			} finally {
				await handle.close();
			}
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			try {
				const [ownerPid, st] = await Promise.all([readPid(lockPath), stat(lockPath)]);
				const deadOwner = ownerPid !== null && !isProcessAlive(ownerPid);
				const stale = Date.now() - st.mtimeMs > WATCHDOG_LOCK_STALE_MS;
				if (deadOwner || stale) {
					await rm(lockPath, { force: true }).catch(() => {});
					continue;
				}
				return false;
			} catch (statErr) {
				if ((statErr as NodeJS.ErrnoException).code === "ENOENT") continue;
				return false;
			}
		}
	}
	return false;
}

async function releaseOwnedFile(path: string): Promise<void> {
	const owner = await readPid(path);
	if (owner === process.pid) {
		await rm(path, { force: true }).catch(() => {});
	}
}

async function main(): Promise<void> {
	const dir = resolveColabLeasesDir();
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const lockPath = join(dir, ".watchdog.lock");
	const pidPath = join(dir, ".watchdog.pid");

	if (!(await tryAcquireWatchdogLock(lockPath))) {
		return;
	}

	let stopping = false;
	const cleanup = async () => {
		await releaseOwnedFile(pidPath);
		await releaseOwnedFile(lockPath);
	};

	const onSignal = () => {
		stopping = true;
	};
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);

	try {
		await writeFile(pidPath, String(process.pid), { encoding: "utf8", mode: 0o600 });
		const store = new ColabLeaseStore({ dir });
		const pollMs = resolvePollMs();

		while (!stopping) {
			const res = await sweepExpiredColabLeases(store, (name) => stopColabSession(name));
			if (res.remainingTimedLeases === 0) {
				// Dekker handoff: clear pid/lock first, then re-check for any lease written concurrently.
				await cleanup();
				const leases = await store.list();
				const hasTimed = leases.some((l) => l.idleMinutes > 0 && l.expiresAt !== null);
				if (!hasTimed || stopping) {
					return;
				}
				if (!(await tryAcquireWatchdogLock(lockPath))) {
					return;
				}
				await writeFile(pidPath, String(process.pid), { encoding: "utf8", mode: 0o600 });
				continue;
			}

			let sleepMs = pollMs;
			if (res.nextExpiryAt !== null) {
				const untilExpiry = res.nextExpiryAt - Date.now() + 25;
				sleepMs = Math.max(MIN_POLL_MS, Math.min(pollMs, untilExpiry));
			}
			await new Promise((r) => setTimeout(r, sleepMs));
		}
	} finally {
		await cleanup();
	}
}

main().catch(() => {
	process.exitCode = 1;
});
