import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanAntigravityLogs } from "../extensions/antigravity-account-pool/cleanup-logs.mjs";

const DAY_MS = 86_400_000;
let dir: string;
let tmp: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "acb-provider-cleanup-"));
	tmp = join(dir, "tmp");
	mkdirSync(tmp);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function file(root: string, name: string, daysAgo: number, now: number) {
	const path = join(root, name);
	writeFileSync(path, "fixture");
	const timestamp = new Date(now - daysAgo * DAY_MS);
	utimesSync(path, timestamp, timestamp);
	return path;
}

describe("provider log maintenance", () => {
	it("expires only owned inactive logs and never removes conversation data", () => {
		const now = Date.now();
		const info = file(tmp, "agy_acp_server.par.fixture.log.INFO.1", 3, now);
		const warning = file(tmp, "agy_acp_server.par.fixture.log.WARNING.1", 8, now);
		const oldWarning = file(tmp, "agy_acp_server.par.fixture.log.WARNING.0", 10, now);
		const active = file(tmp, "agy_acp_server.par.fixture.log.ERROR.1", 3, now);
		const session = file(dir, "conversation.sqlite3", 40, now);
		symlinkSync(active, join(tmp, "agy_acp_server.par.ERROR"));
		symlinkSync(session, join(tmp, "agy_acp_server.par.fake.log.INFO.9"));
		expect(cleanAntigravityLogs(tmp, now)).toBe(2);
		expect(existsSync(info)).toBe(false);
		expect(existsSync(oldWarning)).toBe(false);
		expect(existsSync(active)).toBe(true);
		expect(existsSync(warning)).toBe(true);
		expect(readFileSync(session, "utf8")).toBe("fixture");
	});
});
