/** Durable transport receipts, not agent/task policy. Node-only; never bundle into the client. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./file-state.js";

export function transportStateDir(origin: string): string {
	const port = new URL(origin).port || "80";
	return join(
		process.env.ACB_TRANSPORT_STATE_DIR ?? join(homedir(), ".config", "acb", "transport"),
		port,
	);
}

export function readState<T>(file: string): T | null {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error; // Corrupt state is not permission to repeat a delivery.
	}
}

/** Rename plus file/directory fsync: survive process crashes and completed writes across reboot. */
export function durableState(file: string, value: unknown): void {
	writeFileAtomic(file, `${JSON.stringify(value)}\n`, 0o600, true);
}

export function recordTransportStop(origin: string, sessionId: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) return;
	durableState(join(transportStateDir(origin), "stops", `${sessionId}.json`), { at: Date.now() });
}

export function transportStoppedSince(origin: string, sessionId: string, since: number): boolean {
	const stop = readState<{ at: number }>(
		join(transportStateDir(origin), "stops", `${sessionId}.json`),
	);
	return stop !== null && stop.at >= since;
}
