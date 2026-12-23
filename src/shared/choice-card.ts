/**
 * A question an extension leaves above the composer, published as a status so
 * it survives refreshes and never blocks the chat. Each button sends one of the
 * extension's own slash commands or opens a chat; ACB knows nothing about what
 * is being asked.
 */
export const CHOICE_CARD_STATUS_KEY = "choice-card";

export interface Choice {
	label: string;
	hint?: string;
	primary?: boolean;
	/** Slash command to send, or ... */
	command?: string;
	/** ... a chat to open. */
	href?: string;
}

export interface ChoiceCard {
	title: string;
	message: string;
	choices: Choice[];
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

export function parseChoiceCard(statusText: unknown): ChoiceCard | null {
	if (typeof statusText !== "string") return null;
	try {
		const card = JSON.parse(statusText) as Partial<ChoiceCard> | null;
		if (!card || !isText(card.title) || !isText(card.message)) return null;
		const choices = (Array.isArray(card.choices) ? card.choices : []).filter(
			(choice) =>
				isText(choice?.label) && (/^\/\w/.test(choice.command ?? "") || isChatLink(choice.href)),
		);
		return { title: card.title, message: card.message, choices };
	} catch {
		return null;
	}
}

function isChatLink(href: unknown): boolean {
	return typeof href === "string" && /^\/s\/[A-Za-z0-9][\w.-]*$/.test(href);
}
