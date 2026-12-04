/** At-most-once submission to Pi. A reserved receipt after a crash is deliberately ambiguous. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { SessionTransportError } from "../shared/internal-session-error.js";
import { durableState, readState, transportStateDir } from "../shared/transport-state.js";

export interface PromptReceipt {
	sessionId: string;
	digest: string;
	bootId: string;
	delivery: "uncertain" | "submitted";
	/** True when returned from an already-persisted receipt rather than a fresh submission. */
	replayed?: boolean;
}

export class PromptReceipts {
	private readonly pending = new Map<string, Promise<PromptReceipt>>();
	constructor(
		private readonly origin: string,
		private readonly bootId: string,
	) {}

	/** `prepare` may await readiness; the final checks, reservation and send must not yield. */
	async submit(
		id: string,
		sessionId: string,
		message: string,
		prepare: () => Promise<{ check: () => void; send: () => void }>,
	): Promise<PromptReceipt> {
		const digest = createHash("sha256").update(`${sessionId}\0${message}`).digest("hex");
		const file = join(transportStateDir(this.origin), "requests", `${id}.json`);
		const check = (receipt: PromptReceipt) => {
			if (!receipt.bootId || !["uncertain", "submitted"].includes(receipt.delivery))
				throw new SessionTransportError(
					"receipt_uncertain",
					"invalid prompt receipt; manual inspection required",
				);
			if (receipt.sessionId !== sessionId || receipt.digest !== digest)
				throw new Error("requestId already used for another message");
			return receipt;
		};
		const active = this.pending.get(id);
		if (active) return active.then(check);
		const saved = readState<PromptReceipt>(file);
		if (saved) return Promise.resolve({ ...check(saved), replayed: true });
		const work = (async () => {
			const { check, send } = await prepare();
			check();
			const receipt: PromptReceipt = {
				sessionId,
				digest,
				bootId: this.bootId,
				delivery: "uncertain",
			};
			durableState(file, receipt);
			send();
			receipt.delivery = "submitted";
			durableState(file, receipt);
			return receipt;
		})();
		this.pending.set(id, work);
		void work.finally(() => this.pending.delete(id)).catch(() => {});
		return work;
	}
}
