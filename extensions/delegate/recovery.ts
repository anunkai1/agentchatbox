/** Startup recovery policy lives with the Pi delegation workflow, not in ACB. */
import { createHash } from "node:crypto";
import { sessionTransportCode } from "../../src/shared/internal-session-error.js";
import { transportStoppedSince } from "../../src/shared/transport-state.js";
import {
	type Delegation,
	delegationsDir,
	listDelegations,
	readDelegation,
	writeDelegation,
} from "./lib.js";

export interface RecoverySnapshot {
	bootId: string;
	sessions: {
		sessionId: string;
		busy?: boolean;
		streaming?: boolean;
		claude?: boolean;
		compaction?: unknown;
	}[];
}
export interface RecoverySubmission {
	bootId: string;
	delivery: "submitted" | "uncertain";
	replayed?: boolean;
}
export interface RecoveryClient {
	snapshot(): Promise<RecoverySnapshot>;
	resume(record: Delegation, requestId: string): Promise<RecoverySubmission>;
	report(record: Delegation): Promise<void>;
}
export function recoveryRequestId(id: string): string {
	return `recovery-${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
}

/** Returns the number waiting on a transient transport/capacity failure. */
export async function recoverWorkers(
	client: RecoveryClient,
	origin: string,
	notify: (record: Delegation) => void,
	{
		dir = delegationsDir(),
		final = false,
		workerId,
		allowSameBoot = false,
	}: { dir?: string; final?: boolean; workerId?: string; allowSameBoot?: boolean } = {},
): Promise<number> {
	const snapshot = await client.snapshot(); // If unavailable, do not infer that workers are dead.
	const sameBootCrash = allowSameBoot && Boolean(workerId);
	const records = workerId
		? (() => {
				const one = readDelegation(workerId, dir);
				return one ? [one] : [];
			})()
		: listDelegations(Infinity, dir);
	let pending = 0;
	for (const record of records) {
		const recovery = record.recovery;
		if (record.status !== "working" || snapshot.sessions.some((s) => s.sessionId === record.id)) {
			continue;
		}
		if (sameBootCrash) {
			if (recovery?.origin && recovery.origin !== origin) continue;
		} else if (
			recovery?.version !== 1 ||
			recovery.origin !== origin ||
			!recovery.startedAt ||
			recovery.bootId === snapshot.bootId
		) {
			continue;
		}

		const finish = async (status: "stopped" | "needs_input", summary: string) => {
			// A human may have reopened or completed it while we waited on transport.
			const state = await client.snapshot();
			const current = readDelegation(record.id, dir);
			if (
				current?.status !== "working" ||
				current.updatedAt !== record.updatedAt ||
				state.sessions.some((s) => s.sessionId === record.id)
			)
				return;
			current.status = status;
			current.summary = summary;
			current.updatedAt = new Date().toISOString();
			if (status !== "stopped") current.reportSeq++;
			writeDelegation(current, dir);
			if (status === "stopped") return;
			notify(current);
			try {
				await client.report(current);
			} catch {
				/* Telegram and the durable record retain the question. */
			}
		};
		try {
			const stopSince = recovery?.startedAt || Date.parse(record.createdAt) || 0;
			if (transportStoppedSince(origin, record.id, stopSince)) {
				await finish(
					"stopped",
					sameBootCrash
						? "Explicitly stopped; not resumed after crash."
						: "Explicitly stopped; not resumed after restart.",
				);
				continue;
			}
			if (sameBootCrash && (!recovery || recovery.version !== 1 || !recovery.startedAt)) {
				await finish(
					"needs_input",
					"The worker process exited unexpectedly before reporting. Inspect its progress and continue manually.",
				);
				continue;
			}
			if (recovery?.waitingForInput) {
				await finish(
					"needs_input",
					sameBootCrash
						? "The worker exited unexpectedly while waiting on a pending approval or input dialog. Reopen this worker and decide how to continue; it was not automatically resumed."
						: "Restart interrupted a pending approval or input dialog. Reopen this worker and decide how to continue; it was not automatically resumed.",
				);
				continue;
			}
			// The stable ID and transport receipt are the claim; no second task
			// ledger or expiring lock can accidentally authorise a duplicate.
			const result = await client.resume(record, recoveryRequestId(record.id));
			const state = await client.snapshot();
			if (result.delivery === "uncertain") {
				await finish(
					"needs_input",
					"Recovery submission has an uncertain outcome. Inspect this worker and continue manually; it was not submitted twice.",
				);
			} else if (
				!state.sessions.some((s) => s.sessionId === record.id) &&
				(result.bootId !== state.bootId || (sameBootCrash && result.replayed === true))
			) {
				await finish(
					"needs_input",
					"The worker was interrupted again after its one automatic recovery attempt. Inspect its progress and continue manually.",
				);
			}
		} catch (error) {
			const code = sessionTransportCode(error);
			if (code === "session_live") continue;
			if (code === "session_stopped") {
				await finish(
					"stopped",
					sameBootCrash
						? "Explicitly stopped; not resumed after crash."
						: "Explicitly stopped; not resumed after restart.",
				);
			} else if (final || code === "session_missing" || code === "receipt_uncertain") {
				await finish(
					"needs_input",
					sameBootCrash
						? "Crash recovery could not safely resume this worker. Check its session and continue manually. No further automatic attempt will be made."
						: "Restart recovery could not safely resume this worker. Check its session and continue manually. No further automatic attempt will be made.",
				);
			} else {
				pending++;
			}
		}
	}
	return pending;
}
