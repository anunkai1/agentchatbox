/**
 * venice-key-pool — pi extension
 *
 * Makes a second Venice account a transparent fallback instead of a manual
 * key swap. Two parts:
 *
 *  - `KeyPool` (pool.ts) remembers, in one small file shared by every pi
 *    process, which key Venice refused and until when. A refusal is held until
 *    the next 10:00 Brisbane reset, because that is when Venice's daily DIEM
 *    allowance is topped up again — the primary key is therefore preferred by
 *    default and returns by itself each morning.
 *  - a fetch wrapper (installed below) swaps the Authorization header on
 *    `api.venice.ai` requests and, when Venice answers 401/402/429, replays the
 *    identical request with the next key. Pi only ever sees the successful
 *    response, so a drained key costs nothing visible and no lost turn.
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
