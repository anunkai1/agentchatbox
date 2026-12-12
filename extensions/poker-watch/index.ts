import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Frame, type StartFeed, startSshFeed, type Turn, WATCH_LIMIT_HOURS } from "./feed.js";
import {
	buildPokerBenchPrompt,
	displayBigBlinds,
	displayCards,
	formatPokerBenchAdvice,
	POKERBENCH_SYSTEM,
} from "./pokerbench.js";

const COACH_PROMPT = `You are a concise No-Limit Hold'em coach reviewing the current private HUD snapshot. Give an advisory suggestion only. Amounts in the snapshot are in cents; when sizing, output the total in dollars. The action line columns are street, position, action, cents added, and total cents on that street. Use position, effective stacks, board and prior action; treat HUD equity and small samples as estimates, not ground truth. Seats with botLike: true show robotic response timing (a clue, not proof). Do not invent cards or table history.
Return exactly two plain-text lines. Line 1: FOLD, CHECK, CALL, ALL-IN, BET $<amount>, or RAISE TO $<amount>. Line 2: one short reason, no heading, no card or hand recap. Use big blinds (BB) for any amounts on this line. No tools.`;

function formatCoachAdvice(text: string, turn: Turn): string | undefined {
	const [rawAction, reason, ...rest] = text
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim());
	const action = rawAction?.toUpperCase();
	const sized = action?.match(/^(BET|RAISE TO) \$(\d+(?:\.\d{1,2})?)$/);
	if (!action || (!sized && !/^(FOLD|CHECK|CALL|ALL-IN)$/.test(action))) return;
	if (!reason || reason.length > 220 || rest.length > 0) return;
	if (action === "CHECK" && turn.spot.toCallCents > 0) return;
	if (action === "CALL" && turn.spot.toCallCents === 0) return;
	let formatted = action;
	if (sized) {
		const size = displayBigBlinds(Math.round(Number(sized[2]) * 100), turn.spot.bigBlindCents);
		if (!size) return;
		formatted = `${sized[1]} ${size}`;
	}
	const cards = displayCards(turn.cards);
	const bots = (turn.spot.seats ?? [])
		.filter((seat) => !seat.hero && seat.botLike)
		.map((seat) => (seat.position ? `${seat.position} Bot?` : "Bot?"));
	const botTag = bots.length ? ` [${bots.join(", ")}]` : "";
	return `**${formatted}.** ${cards}${botTag} — ${reason}`;
}

export default function pokerWatch(pi: ExtensionAPI): void {
	registerPokerWatch(pi, startSshFeed);
}

export function registerPokerWatch(pi: ExtensionAPI, startFeed: StartFeed): void {
	let stop: (() => void) | undefined;
	let state: Frame["state"] | "connecting" = "connecting";
	pi.on("session_shutdown", () => stop?.());

	pi.registerCommand("pokerwatch", {
		description: "Watch the read-only Ignition HUD and post live advice: start | stop | status",
		async handler(args, ctx) {
			const action = args.trim().toLowerCase();
			if (action === "stop") {
				stop?.();
				ctx.ui.notify("Poker watcher stopped.", "info");
				return;
			}
			if (action === "status") {
				ctx.ui.notify(stop ? `Poker watcher on · ${state}` : "Poker watcher off.", "info");
				return;
			}
			if (action !== "start") {
				ctx.ui.notify("Use /pokerwatch start, /pokerwatch stop, or /pokerwatch status.", "info");
				return;
			}
			if (stop) {
				ctx.ui.notify("Poker watcher is already on in this chat.", "info");
				return;
			}
			const model = ctx.model;
			if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) {
				ctx.ui.notify(
					"Select an authenticated Pi model before starting the poker watcher.",
					"warning",
				);
				return;
			}

			const pokerBench = model.provider === "local" && model.id === "qwen4-35b-a3b-ud-q3";
			state = "connecting";
			let closed = false;
			let warned = false;
			let lastFrameAt = 0;
			const seen = new Set<string>();
			const pending = new Map<string, AbortController>();
			const requestAdvice = async (turn: Turn, controller: AbortController) => {
				const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]);
				try {
					const prompt = pokerBench
						? buildPokerBenchPrompt(turn)
						: JSON.stringify({ cards: turn.cards, ...turn.spot });
					if (!prompt) return;
					const reply = await ctx.modelRegistry
						.streamSimple(
							model,
							{
								systemPrompt: pokerBench ? POKERBENCH_SYSTEM : COACH_PROMPT,
								messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
							},
							{
								signal,
								maxTokens: pokerBench ? 48 : 160,
								maxRetries: 0,
								cacheRetention: "none",
								// Omit reasoning: Pi's streamSimple sends thinking disabled.
								...(pokerBench ? { temperature: 0 } : {}),
							},
						)
						.result();
					if (closed || signal.aborted || Date.now() - lastFrameAt > 2300) return;
					if (reply.stopReason === "error") throw new Error("Poker advice generation failed");
					if (reply.stopReason !== "stop") return;
					const text = reply.content
						.map((part) => (part.type === "text" ? part.text : ""))
						.join("");
					const content = pokerBench
						? formatPokerBenchAdvice(text, turn)
						: formatCoachAdvice(text, turn);
					if (!content) return;
					pi.sendMessage(
						{ customType: "note", content, display: true, details: { source: "poker-watch" } },
						{ triggerTurn: false },
					);
				} catch {
					if (!closed && !signal.aborted && !warned) {
						warned = true;
						ctx.ui.notify(
							"Poker watcher could not get advice from the selected model. Skipping that turn.",
							"warning",
						);
					}
				} finally {
					const key = `${turn.table}:${turn.id}`;
					if (pending.get(key) === controller) pending.delete(key);
				}
			};
			const closeFeed = startFeed(
				(frame) => {
					if (closed) return;
					state = frame.state;
					lastFrameAt = Date.now();
					const active = new Map(frame.turns.map((turn) => [`${turn.table}:${turn.id}`, turn]));
					for (const [id, controller] of pending) {
						if (!active.has(id)) {
							pending.delete(id);
							controller.abort();
						}
					}
					for (const [id, turn] of active) {
						if (turn.age > 4000 || seen.has(id)) continue;
						seen.add(id);
						const controller = new AbortController();
						pending.set(id, controller);
						void requestAdvice(turn, controller);
					}
				},
				(reason) => {
					if (closed) return;
					stop?.();
					ctx.ui.notify(`Poker watcher stopped: ${reason}.`, "info");
				},
			);
			stop = () => {
				closed = true;
				stop = undefined;
				closeFeed();
				for (const controller of pending.values()) controller.abort();
				pending.clear();
			};
			ctx.ui.notify(
				`Poker watcher on for up to ${WATCH_LIMIT_HOURS} hours · ${model.id}. Stop with /pokerwatch stop.`,
				"info",
			);
		},
	});
}
