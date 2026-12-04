// Provider-owned housekeeping. ACP conversation data is not disposable:
// a Pi transcript does not prove ACP can resume without its own session files.
import { lstatSync, readdirSync, readlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const day = 24 * 60 * 60 * 1000;
const logName = /^agy_acp_server\.par\..+\.log\.(INFO|WARNING|ERROR)\./;
const levels = ["INFO", "WARNING", "ERROR"];

export function cleanAntigravityLogs(tmpDir = "/tmp", now = Date.now()) {
	const protectedLogs = new Set();
	for (const level of levels) {
		try {
			protectedLogs.add(resolve(tmpDir, readlinkSync(join(tmpDir, `agy_acp_server.par.${level}`))));
		} catch (error) {
			if (!["ENOENT", "EINVAL"].includes(error.code)) throw error;
		}
	}
	let removed = 0;
	for (const name of readdirSync(tmpDir)) {
		const severity = logName.exec(name)?.[1];
		if (!severity) continue;
		const file = resolve(tmpDir, name);
		if (protectedLogs.has(file)) continue;
		try {
			const metadata = lstatSync(file);
			if (!metadata.isFile() || metadata.uid !== process.getuid()) continue;
			const age = severity === "WARNING" ? 9 * day : 2 * day;
			if (metadata.mtimeMs >= now - age) continue;
			unlinkSync(file);
			removed++;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	return removed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const removed = cleanAntigravityLogs();
	console.log(`Retired ${removed} inactive Antigravity log files; no session history was touched.`);
}
