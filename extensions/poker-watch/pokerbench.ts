import type { Turn } from "./feed.js";

// Mirror poker-helper/train/prep.py and its PokerBench examples.
export const POKERBENCH_SYSTEM =
	"You are reviewing a 6-handed, 100 big blind No Limit Texas Hold'em decision. " +
	"Reply only with a JSON object with an action (fold, check, call, bet or raise). " +
	"For bet or raise also give the numeric size in chips, as a bet or raise-to total. " +
	"For other actions omit size.";

const positions = ["UTG", "HJ", "CO", "BTN", "SB", "BB"];
const streets = ["preflop", "flop", "turn", "river"];
const ranks = "23456789TJQKA";
const rankNames = "Two Three Four Five Six Seven Eight Nine Ten Jack Queen King Ace".split(" ");
const suitNames: Record<string, string> = { s: "Spade", h: "Heart", c: "Club", d: "Diamond" };
const suitSymbols: Record<string, string> = { s: "♠", h: "♥", c: "♣", d: "♦" };

function cardWords(card: string, of: string): string {
	return `${rankNames[ranks.indexOf(card[0])]} ${of} ${suitNames[card[1]]}`;
}

export function displayCards(cards: Turn["cards"]): string {
	return cards.map((card) => `${card[0]}${suitSymbols[card[1]] ?? ""}`).join("");
}

function list(items: string[]): string {
	return items.length <= 1
		? (items[0] ?? "")
		: `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function isAmount(amount: unknown): amount is number {
	return typeof amount === "number" && Number.isFinite(amount) && amount >= 0;
}

export function displayBigBlinds(cents: number, bigBlindCents?: number): string | undefined {
	if (!Number.isSafeInteger(cents) || cents <= 0 || !bigBlindCents || !isAmount(bigBlindCents))
		return;
	return `${Number((cents / bigBlindCents).toFixed(2))} BB`;
}

export function buildPokerBenchPrompt({ cards, spot }: Turn): string | undefined {
	const { bigBlindCents, smallBlindCents, potCents, street, position } = spot;
	if (!bigBlindCents || !isAmount(bigBlindCents) || !isAmount(potCents) || !position || !street)
		return;
	const board = spot.board ?? [];
	const streetIndex = streets.indexOf(street);
	if (
		streetIndex < 0 ||
		!positions.includes(position) ||
		board.length !== [0, 3, 4, 5][streetIndex] ||
		[...cards, ...board].some((card) => !/^[2-9TJQKA][cdhs]$/.test(card))
	)
		return;

	const chips = (cents: number) => (cents / bigBlindCents).toFixed(2).replace(/0$/, "");
	const opponents = spot.seats?.filter((seat) => !seat.hero) ?? [];
	// The most the hero can still win or lose: the smaller of their own stack and the
	// deepest opponent's. This street's bets count, so facing an all-in isn't "0 chips".
	const stackOf = (seat?: (typeof opponents)[number]) =>
		isAmount(seat?.remainingCents) ? [seat.remainingCents + (seat.streetBetCents ?? 0)] : [];
	const heroStack = stackOf(spot.seats?.find((seat) => seat.hero));
	const opponentStacks = opponents.flatMap(stackOf);
	const effectiveStack = opponentStacks.length
		? Math.min(...heroStack, Math.max(...opponentStacks))
		: undefined;
	const stack = effectiveStack === undefined ? "unknown" : `${chips(effectiveStack)} chips`;
	const short =
		effectiveStack !== undefined && effectiveStack < 80 * bigBlindCents
			? " This is a short stack, below 100 chips."
			: "";
	const holding = `[${cards.map((card) => cardWords(card, "of")).join(" and ")}]`;
	const history = spot.actionLine ?? [];
	const actionProse = (onStreet: string) =>
		history
			.filter(([s]) => s === onStreet)
			.flatMap(([, pos, action, , total]) => {
				if (!positions.includes(pos)) return [];
				switch (action) {
					case "BET":
					case "RAISE":
						return isAmount(total) ? [`${pos} ${action.toLowerCase()} ${chips(total)} chips`] : [];
					case "ALLIN":
					case "ALLIN_RAISE":
						return [`${pos} all in`];
					case "FOLD":
					case "CALL":
					case "CHECK":
						return [`${pos} ${action.toLowerCase()}`];
					default:
						return [];
				}
			});
	const preflop = list(actionProse("preflop")) || "there has been no action yet";
	const stillIn = opponents
		.map((seat) => seat.position)
		.filter(
			(pos): pos is string =>
				!!pos &&
				positions.includes(pos) &&
				!history.some(([s, actor]) => s === "preflop" && actor === pos),
		);
	const unmentioned = stillIn.length
		? ` ${list(stillIn)} ${stillIn.length === 1 ? "is" : "are"} still in the hand.`
		: "";
	const folds = " Assume that all other players not mentioned folded.";
	const lines = [
		"You are a specialist in playing 6-handed No Limit Texas Holdem. The following will be a game scenario and you need to make the optimal decision.",
		"",
		"Here is a game summary:",
		"",
		`The small blind is ${isAmount(smallBlindCents) ? chips(smallBlindCents) : "0.5"} chips and the big blind is 1 chips. The effective stack is ${stack}.${short}`,
		`The player positions involved in this game are ${positions.join(", ")}.`,
		`In this hand, your position is ${position}, and your holding is ${holding}.`,
		`Before the flop, ${preflop}.${unmentioned}${folds}`,
	];
	for (const [i, next] of streets.slice(1, streetIndex + 1).entries()) {
		const newCards = i === 0 ? board.slice(0, 3) : board.slice(i + 2, i + 3);
		const actions = list(actionProse(next));
		lines.push(
			`The ${next} comes ${list(newCards.map((card) => cardWords(card, "Of")))}${actions ? `, then ${actions}` : ""}.`,
		);
	}
	lines.push(
		"",
		"Now it is your turn to make a move.",
		`To remind you, the current pot size is ${chips(potCents)} chips, and your holding is ${holding}.`,
		"",
		"Decide on an action based on the strength of your hand on this board, your position, and actions before you. Do not explain your answer.",
		"Your optimal action is:",
	);
	return lines.join("\n");
}

// Find the end of the first object, without mistaking quoted braces for nesting.
function firstObject(text: string): string | undefined {
	const start = text.indexOf("{");
	if (start < 0) return;
	let depth = 0;
	for (const token of text.slice(start).matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}]/g)) {
		if (token[0] === "{") depth++;
		if (token[0] === "}" && --depth === 0) return text.slice(start, start + token.index + 1);
	}
}

export function parsePokerBenchAdvice(
	text: string,
	{ spot }: Turn,
): { action: string; extra?: string } | undefined {
	const raw = text.trim();
	const unfenced = (raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1] ?? raw).trim();
	const object = firstObject(unfenced);
	if (!object) return;
	let reply: Record<string, unknown>;
	try {
		reply = JSON.parse(object);
	} catch {
		return;
	}
	const { action, size } = reply;
	let formatted: string;
	let bareKeys = 1;
	switch (action) {
		case "fold":
		case "check":
		case "call":
			if (action === "check" && spot.toCallCents > 0) return;
			if (action === "call" && spot.toCallCents === 0) return;
			formatted = action.toUpperCase();
			break;
		case "bet":
		case "raise": {
			const bb = spot.bigBlindCents;
			if (!bb || !size || !isAmount(size)) return;
			const totalCents = Math.round(size * bb);
			const heroBet = spot.seats?.find((seat) => seat.hero)?.streetBetCents ?? 0;
			// toCall is the extra amount owed; the model sizes to a street total.
			const callTo = spot.toCallCents + heroBet;
			const total = displayBigBlinds(totalCents, bb);
			if (!total || totalCents < callTo) return;
			formatted = `${action === "bet" ? "BET" : "RAISE TO"} ${total}`;
			bareKeys = 2;
			break;
		}
		default:
			return;
	}
	const extra = unfenced !== object || Object.keys(reply).length > bareKeys;
	return { action: formatted, ...(extra ? { extra: raw } : {}) };
}

export function formatPokerBenchAdvice(text: string, turn: Turn): string | undefined {
	const advice = parsePokerBenchAdvice(text, turn);
	if (!advice) return;
	return `**${advice.action}.** ${displayCards(turn.cards)}${advice.extra ? `\n\n${advice.extra}` : ""}`;
}
