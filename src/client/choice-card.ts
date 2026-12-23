/** Renders an extension's choice card (see shared/choice-card.ts) above the composer. */
import { CHOICE_CARD_STATUS_KEY, parseChoiceCard } from "../shared/choice-card.js";
import { el } from "./dom.js";
import { services } from "./services.js";
import { state } from "./state.js";

/** The status each container currently shows, so refreshes keep focus and disabled buttons. */
const painted = new WeakMap<HTMLElement, string>();

export function createChoiceCard(): HTMLElement {
	return el("section", { class: "choice-card", id: "choice-card", role: "status", hidden: true });
}

export function refreshChoiceCard(): void {
	const box = document.getElementById("choice-card");
	if (!box) return;
	const status = state.extensionStatusLabels[CHOICE_CARD_STATUS_KEY] ?? "";
	if ((painted.get(box) ?? "") === status) return;
	painted.set(box, status);
	const card = parseChoiceCard(status);
	box.hidden = !card;
	box.replaceChildren();
	if (!card) return;

	const actions = el("div", { class: "choice-card-actions" });
	for (const choice of card.choices) {
		const attrs = { class: `choice-card-btn${choice.primary ? " choice-card-primary" : ""}` };
		const button = choice.href
			? el("a", { ...attrs, href: choice.href })
			: el("button", {
					...attrs,
					type: "button",
					onclick: () => {
						const buttons = actions.querySelectorAll("button");
						for (const other of buttons) other.disabled = true;
						// The extension answers by replacing the card; only a failed send re-enables it.
						if (!services.sendSlashCommand?.(choice.command ?? "")) {
							for (const other of buttons) other.disabled = false;
						}
					},
				});
		button.append(el("strong", {}, choice.label));
		if (choice.hint) button.append(el("span", {}, choice.hint));
		actions.append(button);
	}
	box.append(
		el("strong", { class: "choice-card-title" }, card.title),
		el("p", { class: "choice-card-message" }, card.message),
		actions,
	);
}
