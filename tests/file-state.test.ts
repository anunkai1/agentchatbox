import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockSync } from "proper-lockfile";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withFileLock, writeFileAtomic } from "../src/shared/file-state.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "acb-file-state-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("never writes through Pi's existing settings lock and can write after release", () => {
	const file = join(root, "state.json");
	writeFileAtomic(file, '{"old":true}');
	const mutate = vi.fn(() => writeFileAtomic(file, '{"new":true}'));
	const release = lockSync(file, { realpath: false });
	try {
		expect(() => withFileLock(file, mutate, 0)).toThrow(
			expect.objectContaining({ code: "ELOCKED" }),
		);
		expect(mutate).not.toHaveBeenCalled();
		expect(readFileSync(file, "utf8")).toBe('{"old":true}');
	} finally {
		release();
	}
	withFileLock(file, mutate);
	expect(readFileSync(file, "utf8")).toBe('{"new":true}');
	expect(readdirSync(root)).toEqual(["state.json"]);
});

it("keeps durable writes private, creates missing parents and releases locks if the update fails", () => {
	const file = join(root, "private", "receipts", "request.json");
	writeFileAtomic(file, "receipt\n", 0o600, true);
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect(readFileSync(file, "utf8")).toBe("receipt\n");
	expect(() =>
		withFileLock(file, () => {
			throw new Error("fixture failure");
		}),
	).toThrow("fixture failure");
	expect(existsSync(`${file}.lock`)).toBe(false);
	withFileLock(file, () => writeFileAtomic(file, "done\n", 0o600, true));
	expect(readFileSync(file, "utf8")).toBe("done\n");
});
