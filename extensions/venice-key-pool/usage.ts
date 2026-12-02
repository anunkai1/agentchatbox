import { fetchBalance, formatBalance, markActive, readVeniceKeys } from "./keys.js";
import type { KeyPool } from "./pool.js";

export const NO_KEYS =
	"no Venice keys found: pi's `venice` credential is missing from " +
	"`~/.secrets/llm/pi-auth.json` and `~/.secrets/llm/venice-keys/` is empty.";

/** The `/usage-venice` report: live balance of every pooled key, as one chat note. */
export async function loadVeniceUsage(pool: KeyPool): Promise<string[]> {
	const keys = readVeniceKeys();
	if (keys.length === 0) throw new Error(NO_KEYS);
	const active = pool.candidates()[0]?.label;
	const lines = await Promise.all(
		keys.map(async (key) => {
			const label = markActive(key.label, key.label === active);
			try {
				return formatBalance(label, await fetchBalance(key.key));
			} catch (error) {
				return { text: `${label}: ${(error as Error).message}`, ok: false };
			}
		}),
	);
	const tail = lines.every((line) => line.ok)
		? ""
		: "\n\n_At least one key cannot serve requests._";
	return [`**💰 /usage-venice**\n\n${lines.map((line) => `- ${line.text}`).join("\n")}${tail}`];
}
