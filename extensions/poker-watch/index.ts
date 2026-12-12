import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Frame, type StartFeed, startSshFeed, type Turn, WATCH_LIMIT_HOURS } from "./feed.js";
import {
	buildPokerBenchPrompt,
	displayBigBlinds,
	displayCards,
	formatPokerBenchAdvice,
	POKERBENCH_SYSTEM,
	parsePokerBenchAdvice,
} from "./pokerbench.js";

const COACH_PROMPT = `You are a concise No-Limit Hold'em coach reviewing the current private HUD snapshot. Give an advisory suggestion only. Amounts in the snapshot are in cents; when sizing, output the total in dollars. The action line columns are street, position, action, cents added, and total cents on that street. Use position, effective stacks, board and prior action; treat HUD equity and small samples as estimates, not ground truth. Seats with botLike: true show robotic response timing (a clue, not proof). Do not invent cards or table history.
Return exactly two plain-text lines. Line 1: FOLD, CHECK, CALL, ALL-IN, BET $<amount>, or RAISE TO $<amount>. Line 2: one short reason, no heading, no card or hand recap. Use big blinds (BB) for any amounts on this line. No tools.`;

const HYBRID_PROMPT = `${COACH_PROMPT}\nThe qwenRecommendation field is a local poker model's suggested action, with any size stated as a total in BB. Weigh it against the snapshot; agree or override it based on the hand. Give your own single final action and the main reason for it. Do not repeat the other recommendation.`;
const POKER_PROVIDER = "local";
const POKER_MODEL = "qwen4-35b-a3b-ud-q3";
const ADVICE_BUDGET_MS = 6500;
const WATCH_COMMANDS = ["start", "start hybrid", "stop", "status"];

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
	let route = "";
	pi.on("session_shutdown", () => stop?.());

	pi.registerCommand("pokerwatch", {
		description: "Live poker advice: start | start hybrid (Qwen then cloud) | stop | status",
		getArgumentCompletions: (prefix) =>
			WATCH_COMMANDS.filter((command) => command.startsWith(prefix)).map((command) => ({
				value: command,
				label: command,
			})),
		async handler(args, ctx) {
			const action = args.trim().toLowerCase().replace(/\s+/g, " ");
			if (action === "stop") {
				stop?.();
				ctx.ui.notify("Poker watcher stopped.", "info");
				return;
			}
			if (action === "status") {
				ctx.ui.notify(
					stop ? `Poker watcher on · ${state} · ${route}` : "Poker watcher off.",
					"info",
				);
				return;
			}
			const hybrid = action === "start hybrid";
			if (action !== "start" && !hybrid) {
				ctx.ui.notify("Use /pokerwatch start, start hybrid, stop, or status.", "info");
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

			if (hybrid && model.provider === POKER_PROVIDER) {
				ctx.ui.notify("Select a cloud model before starting /pokerwatch start hybrid.", "warning");
				return;
			}
			const primary = hybrid ? ctx.modelRegistry.find(POKER_PROVIDER, POKER_MODEL) : model;
			if (!primary || (hybrid && !ctx.modelRegistry.hasConfiguredAuth(primary))) {
				ctx.ui.notify("Hybrid mode needs the configured Server4 Qwen poker model.", "warning");
				return;
			}
			const pokerBench = primary.provider === POKER_PROVIDER && primary.id === POKER_MODEL;
			route = hybrid ? `Hybrid: Qwen Poker → ${model.id}` : model.id;
			state = "connecting";
			let closed = false;
			let warned = false;
			let lastFrameAt = 0;
			const seen = new Set<string>();
			const pending = new Map<string, AbortController>();
			const ask = async (
				target: typeof primary,
				turn: Turn,
				signal: AbortSignal,
				local: boolean,
				qwenRecommendation?: string,
			) => {
				const prompt = local
					? buildPokerBenchPrompt(turn)
					: JSON.stringify({ cards: turn.cards, ...turn.spot, qwenRecommendation });
				if (!prompt) return;
				const reply = await ctx.modelRegistry
					.streamSimple(
						target,
						{
							systemPrompt: local
								? POKERBENCH_SYSTEM
								: qwenRecommendation
									? HYBRID_PROMPT
									: COACH_PROMPT,
							messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
						},
						{
							signal,
							maxTokens: local ? 48 : 160,
							maxRetries: 0,
							cacheRetention: "none",
							// Omit reasoning: Pi's streamSimple sends thinking disabled.
							...(local ? { temperature: 0 } : {}),
						},
					)
					.result();
				if (signal.aborted) return;
				if (reply.stopReason === "error") throw new Error("Poker advice generation failed");
				if (reply.stopReason !== "stop") return;
				return reply.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			};
			const requestAdvice = async (turn: Turn, controller: AbortController) => {
				const key = `${turn.table}:${turn.id}`;
				const deadline = new AbortController();
				const signal = AbortSignal.any([controller.signal, deadline.signal]);
				const relevant = () =>
					!closed &&
					!controller.signal.aborted &&
					pending.get(key) === controller &&
					Date.now() - lastFrameAt <= 2300;
				const publish = (content?: string) => {
					if (!content || !relevant()) return;
					pending.delete(key);
					pi.sendMessage(
						{ customType: "note", content, display: true, details: { source: "poker-watch" } },
						{ triggerTurn: false },
					);
				};
				let fallback: string | undefined;
				// One deadline for both requests. Send the fallback even if the provider is slow to abort.
				const timer = setTimeout(() => {
					deadline.abort();
					publish(fallback);
					if (pending.get(key) === controller) pending.delete(key);
				}, ADVICE_BUDGET_MS);
				timer.unref();
				try {
					const text = await ask(primary, turn, signal, pokerBench);
					if (!text || signal.aborted || !relevant()) return;
					if (hybrid) {
						const local = parsePokerBenchAdvice(text, turn);
						if (!local) return;
						fallback = `**${local.action}.** ${displayCards(turn.cards)} — Qwen only`;
						const reviewed = await ask(model, turn, signal, false, local.action);
						if (!signal.aborted)
							publish((reviewed && formatCoachAdvice(reviewed, turn)) || fallback);
					} else {
						publish(
							pokerBench ? formatPokerBenchAdvice(text, turn) : formatCoachAdvice(text, turn),
						);
					}
				} catch {
					if (!signal.aborted && relevant()) {
						if (fallback) publish(fallback);
						else if (!warned) {
							warned = true;
							ctx.ui.notify(
								hybrid
									? "Poker watcher could not get Qwen advice. Check that Server4 is running the poker model."
									: "Poker watcher could not get advice from the selected model. Skipping that turn.",
								"warning",
							);
						}
					}
				} finally {
					clearTimeout(timer);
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
				`Poker watcher on for up to ${WATCH_LIMIT_HOURS} hours · ${route}. Stop with /pokerwatch stop.`,
				"info",
			);
		},
	});
}
