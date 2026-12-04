/** Node-only persistence shared by the transport and its Pi extensions. */
import { randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { lockSync } from "proper-lockfile";

/** Replace bytes atomically. Durable receipts additionally survive a machine restart. */
export function writeFileAtomic(file: string, bytes: string, mode = 0o600, durable = false): void {
	const target = resolve(file);
	const parent = dirname(target);
	const created = mkdirSync(parent, { recursive: true, mode: 0o700 });
	const temporary = `${target}.${randomUUID()}.tmp`;
	const fd = openSync(temporary, "wx", mode);
	try {
		try {
			writeFileSync(fd, bytes);
			if (durable) fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temporary, target);
	} finally {
		rmSync(temporary, { force: true });
	}
	if (!durable) return;
	// Newly created directories are durable only after syncing their parents.
	for (let path = parent; ; path = dirname(path)) {
		const dir = openSync(path, "r");
		try {
			fsyncSync(dir);
		} finally {
			closeSync(dir);
		}
		if (!created || path === dirname(created)) break;
	}
}

/** Use Pi's own lock protocol. Never proceed without ownership. */
export function withFileLock<T>(file: string, fn: () => T, waitMs = 200): T {
	const target = resolve(file);
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	const limit = performance.now() + waitMs;
	let release: () => void;
	for (;;) {
		try {
			release = lockSync(target, { realpath: false });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || performance.now() >= limit) {
				throw error;
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
	}
	try {
		return fn();
	} finally {
		release();
	}
}
