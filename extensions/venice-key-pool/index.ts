/**
 * venice-key-pool — pi extension
 *
 * Makes a second Venice account a transparent fallback instead of a manual
 * key swap. Two parts:
 *
 *  - `KeyPool` (pool.ts) remembers, in one small file shared by every pi
 *    process, which key Venice refused and until when. Only 402 waits for the
 *    next 10:00 Brisbane DIEM reset; 401/403 and 429 cool down briefly.
 *  - a fetch wrapper swaps the Authorization header on `api.venice.ai` and
 *    tries the next key on 401/402/403/429. Pinned video requests instead use
 *    the exact key that queued the job and never fail over.
 *
 * `/venice-keys` reports the pool's own state (who is active, who is refused,
 * until when). The live balances are `/usage-venice`, registered with the other
 * allowance commands by plan-usage (see usage.ts here).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatPoolStatus, installVeniceFetch, KeyPool } from "./pool.js";
import { NO_KEYS } from "./usage.js";

export default function registerVeniceKeyPool(pi: ExtensionAPI): void {
	const pool = new KeyPool();
	// Installed once per process; a /reload restores the previous fetch first.
	const restoreFetch = installVeniceFetch(pool);

	pi.on("session_shutdown", (event) => {
		if (event.reason === "reload") restoreFetch();
	});

	const note = (content: string) =>
		pi.sendMessage({ customType: "note", content, display: true }, { triggerTurn: false });

	pi.registerCommand("venice-keys", {
		description: "Show which Venice key the pool is using and why",
		handler: async () => {
			const lines = formatPoolStatus(pool);
			if (lines.length === 0) {
				note(`**🔑 /venice-keys** — ${NO_KEYS}`);
				return;
			}
			note(`**🔑 /venice-keys**\n\n${lines.map((line) => `- ${line}`).join("\n")}`);
		},
	});
}
