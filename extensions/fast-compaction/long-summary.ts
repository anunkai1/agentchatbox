import type { Api, Model } from "@earendil-works/pi-ai";
import {
	convertToLlm,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionEntry,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import {
	CHOICE_CARD_STATUS_KEY,
	type Choice,
	type ChoiceCard,
} from "../../src/shared/choice-card.js";
import type { ThinkingLevel } from "../../src/shared/thinking.js";
import { AcbSessions, chatLink, readDelegation } from "../delegate/lib.js";
import {
	CHECKPOINT_HEADINGS,
	computePromptBudgetBytes,
	extractFileTagPaths,
	formatFileOperations,
	MAX_CARRIED_FILES,
	resolveCompactionThinkingLevel,
	stripFileOperationTags,
	validateSummaryResponse,
} from "./lib.js";
import { promptModel } from "./model-call.js";

/** Summary length, in characters, at which the owner is asked what to do. */
export const LONG_SUMMARY_CHARS = 48_000;
/** After "Keep going", ask again once it has grown by this much. */
export const ASK_AGAIN_GROWTH_CHARS = 25_000;
/** Pi's backup summariser fails somewhere above 96 KB; warn a little earlier. */
export const BACKUP_LIMIT_WARNING_CHARS = 85_000;

/** Saved in the chat: a shorter version of one compaction's summary. */
const SHORTENED_ENTRY = "summary-shortened";
/** Saved in the chat: do not ask again below this length. */
const KEEP_GOING_ENTRY = "summary-keep-going";

const HANDOVER_SYSTEM_PROMPT =
	"You write handover notes that let a new chat carry on someone's work. Do NOT continue the conversation or answer questions in it. ONLY output the handover.";

const HANDOVER_INSTRUCTIONS = `Write a handover so a brand-new chat, which has seen none of the conversation above, can carry on.

Use these headings:
## What we're doing
## Decided so far
## Done
## What's next
## Good to know

Use short, plain sentences that a non-programmer can check. Keep every rule or preference the owner gave that still applies, anything not finished or not verified, and the exact file paths, names, links, numbers and error messages the next chat needs. Leave out finished detail that no longer matters. Stay under 8,000 characters.`;

const SHORTEN_INSTRUCTIONS = `The summary above has grown too long. Rewrite it in at most 16,000 characters.

Keep, in this order of importance: the owner's rules and preferences, unfinished work and next steps, decisions and their reasons, and exact paths, names, IDs and error messages still needed. Merge or drop finished steps and detail that no longer matters. Do not add anything new.

Use exactly these markdown headings, in this order, with at least one line under each ("- (none)" if empty):
${CHECKPOINT_HEADINGS.join("\n")}`;

interface CurrentSummary {
	compactionId: string;
	/** What the model is sent: the shortened version when there is one. */
	text: string;
	shortened: boolean;
	askAgainAt: number;
}

/** Everything is derived from the saved chat, so it survives restarts and forks. */
export function currentSummary(branch: readonly SessionEntry[]): CurrentSummary | null {
	const compaction = branch.filter((entry) => entry.type === "compaction").at(-1);
	if (!compaction) return null;
	const index = branch.indexOf(compaction);

	let shortened: string | undefined;
	let askAgainAt: number | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom") continue;
		const data = entry.data as
			| { compactionId?: unknown; summary?: unknown; askAgainAt?: unknown }
			| undefined;
		if (entry.customType === SHORTENED_ENTRY) {
			if (data?.compactionId === compaction.id && typeof data.summary === "string")
				shortened ??= data.summary;
			askAgainAt ??= LONG_SUMMARY_CHARS; // Shortening ends an earlier "Keep going".
		} else if (entry.customType === KEEP_GOING_ENTRY && typeof data?.askAgainAt === "number") {
			askAgainAt ??= data.askAgainAt;
		}
		if (askAgainAt !== undefined && i < index) break;
	}
	return {
		compactionId: compaction.id,
		text: shortened ?? compaction.summary,
		shortened: shortened !== undefined,
		askAgainAt: askAgainAt ?? LONG_SUMMARY_CHARS,
	};
}

function roughly(chars: number): string {
	return (Math.round(chars / 1000) * 1000).toLocaleString("en-AU");
}

export function longSummaryCard(chars: number, contextWindow: number | undefined): ChoiceCard {
	// Pi's own estimate: about four characters per token.
	const share = contextWindow ? Math.round((chars / 4 / contextWindow) * 100) : 0;
	const size = `about ${roughly(chars)} characters${share >= 3 ? `, or ${share}% of this AI's memory` : ""}`;
	return {
		title: "This chat's summary is getting long",
		message: `It's now ${size}. It's re-sent with every message, so each one uses more of your allowance.${
			chars >= BACKUP_LIMIT_WARNING_CHARS
				? " It's also near the size where the backup way of summarising stops working, so it's best not to leave it."
				: ""
		}`,
		choices: [
			{
				label: "Start a fresh chat (recommended)",
				hint: "I write a short handover and you check it first. This chat stays saved.",
				command: "/summary fresh",
				primary: true,
			},
			{
				label: "Shorten the summary here",
				hint: "Stay in this chat. Some older detail drops out, but you can say what to keep.",
				command: "/summary shorten",
			},
			{
				label: "Keep going",
				hint: "Nothing changes. I'll ask again if it gets much longer.",
				command: "/summary keep",
			},
		],
	};
}

const HANDOVER_CHOICES: Choice[] = [
	{
		label: "Start the new chat",
		hint: "It begins with this handover.",
		command: "/summary start",
		primary: true,
	},
	{
		label: "Change something",
		hint: "Tell me what to add or fix.",
		command: "/summary change",
	},
	{ label: "Stay here", hint: "Forget the handover.", command: "/summary back" },
];

/**
 * Compaction carries the old summary forward, so it only ever grows. Rather
 * than silently dropping detail, ask the owner once it gets long: move to a
 * fresh chat, shorten it here, or keep going.
 */
export default function registerLongSummary(pi: ExtensionAPI, acb = new AcbSessions()): void {
	let handover: string | null = null;
	let working = false;
	let revision = 0;

	/** `rev` makes every publication distinct, so the browser re-enables its buttons. */
	const publish = (ctx: ExtensionContext, card: ChoiceCard | null) =>
		ctx.ui.setStatus(
			CHOICE_CARD_STATUS_KEY,
			card ? JSON.stringify({ ...card, rev: ++revision }) : undefined,
		);

	const summaryOf = (ctx: ExtensionContext) => currentSummary(ctx.sessionManager.getBranch());

	/** Show whatever the chat's saved state calls for. */
	const refresh = (ctx: ExtensionContext, asked = false) => {
		// Only ACB draws the card, and nobody is watching a worker's chat.
		if (working || !acb.available || readDelegation(ctx.sessionManager.getSessionId())) return;
		if (handover) {
			publish(ctx, {
				title: "Your handover is ready",
				message: "It's the last message in this chat. Have a read, then choose.",
				choices: HANDOVER_CHOICES,
			});
			return;
		}
		const summary = summaryOf(ctx);
		const chars = summary?.text.length ?? 0;
		const show = summary && (asked || chars > summary.askAgainAt);
		publish(ctx, show ? longSummaryCard(chars, ctx.model?.contextWindow) : null);
	};

	const requireModel = (ctx: ExtensionContext): Model<Api> => {
		if (!ctx.model) throw new Error("choose a model for this chat first");
		return ctx.model;
	};

	const keepGoing = (ctx: ExtensionContext) => {
		const chars = summaryOf(ctx)?.text.length ?? 0;
		pi.appendEntry(KEEP_GOING_ENTRY, {
			askAgainAt: Math.max(LONG_SUMMARY_CHARS, chars + ASK_AGAIN_GROWTH_CHARS),
		});
	};

	const ask = async (
		ctx: ExtensionContext,
		prompt: string,
		label: string,
		headings?: readonly string[],
		systemPrompt?: string,
	): Promise<string> => {
		const model = requireModel(ctx);
		const reasoning = resolveCompactionThinkingLevel(model, pi.getThinkingLevel());
		const signal = AbortSignal.timeout(10 * 60_000);
		const response = await promptModel(ctx, model, reasoning, prompt, signal, systemPrompt);
		const check = validateSummaryResponse(response, label, headings);
		if (!check.ok) throw new Error(check.message);
		return check.text;
	};

	async function writeHandover(ctx: ExtensionCommandContext, change?: string): Promise<void> {
		publish(ctx, {
			title: "Writing your handover…",
			message: "This usually takes under a minute. If a reply is still running, it finishes first.",
			choices: [],
		});
		await ctx.waitForIdle();
		const short = summaryOf(ctx);
		const messages = ctx.sessionManager
			.buildSessionProjection()
			.messages.map((message) =>
				message.role === "compactionSummary" && short
					? { ...message, summary: short.text }
					: message,
			);
		// The summary comes first and the latest work last: trim only the middle.
		const budget = Math.floor(computePromptBudgetBytes(requireModel(ctx).contextWindow) / 3);
		const conversation = trimMiddle(serializeConversation(convertToLlm(messages)), budget);
		const prompt = [
			`<conversation>\n${conversation}\n</conversation>`,
			HANDOVER_INSTRUCTIONS,
			...(change && handover
				? [
						`You already wrote this handover:\n<handover>\n${handover}\n</handover>\n\nThe owner wants this changed:\n${change}\n\nOutput the full corrected handover.`,
					]
				: []),
		].join("\n\n");
		handover = await ask(ctx, prompt, "Handover", undefined, HANDOVER_SYSTEM_PROMPT);
		pi.sendMessage(
			{
				customType: "note",
				content: `**Handover for the new chat**\n\n${handover}`,
				display: true,
			},
			{ triggerTurn: false },
		);
	}

	async function startFreshChat(ctx: ExtensionCommandContext): Promise<string> {
		if (!handover) throw new Error("the handover is gone; choose “Start a fresh chat” again");
		const model = requireModel(ctx);
		const choice = {
			provider: model.provider,
			modelId: model.id,
			thinkingLevel: pi.getThinkingLevel() as ThinkingLevel,
		};
		const title = pi.getSessionName() ?? "the earlier chat";
		const file = ctx.sessionManager.getSessionFile();
		const id = await acb.create(ctx.cwd, choice);
		await acb.prompt(
			id,
			[
				`This chat carries on from ${chatLink(title, ctx.sessionManager.getSessionId())}. I have checked this handover from it:`,
				handover,
				`${file ? `The full earlier chat is saved at ${file} if you need a detail from it. ` : ""}Don't start any work yet. Reply in a line or two that you're ready and what's next, then wait for me.`,
			].join("\n\n"),
			choice,
		);
		handover = null;
		keepGoing(ctx); // The owner has moved on; don't keep asking in this chat.
		pi.sendMessage(
			{
				customType: "note",
				content: `➡️ This work carries on in ${chatLink("the new chat", id)}.`,
				display: true,
			},
			{ triggerTurn: false },
		);
		return id;
	}

	async function shorten(ctx: ExtensionCommandContext): Promise<void> {
		const keep = await ctx.ui.input(
			"Is there anything I must keep? Leave it empty if not.",
			"e.g. the supplier prices and the delivery date",
			{ timeout: 10 * 60_000 },
		);
		if (keep === undefined) return;
		publish(ctx, {
			title: "Shortening the summary…",
			message: "This usually takes under a minute. You can keep reading.",
			choices: [],
		});
		const before = summaryOf(ctx);
		if (!before) throw new Error("this chat has no summary yet");
		const prompt = [
			`<summary>\n${stripFileOperationTags(before.text)}\n</summary>`,
			SHORTEN_INSTRUCTIONS,
			...(keep.trim() ? [`The owner says this must be kept in full:\n${keep.trim()}`] : []),
		].join("\n\n");
		const body = await ask(ctx, prompt, "Shortening", CHECKPOINT_HEADINGS);
		const files = extractFileTagPaths(before.text);
		const summary = `${stripFileOperationTags(body)}${formatFileOperations(
			files.readFiles.slice(-MAX_CARRIED_FILES),
			files.modifiedFiles.slice(-MAX_CARRIED_FILES),
		)}`;
		if (summary.length >= before.text.length) throw new Error("the new version was no shorter");
		if (summaryOf(ctx)?.compactionId !== before.compactionId)
			throw new Error("the chat was summarised again in the meantime; please try once more");
		pi.appendEntry(SHORTENED_ENTRY, { compactionId: before.compactionId, summary });
		ctx.ui.notify(
			`Summary shortened from about ${roughly(before.text.length)} to ${roughly(summary.length)} characters. The full version is still saved in this chat's file.`,
			"info",
		);
	}

	pi.registerCommand("summary", {
		description: "Long chat? Start a fresh one with a handover, or shorten this chat's summary",
		handler: async (args, ctx) => {
			if (!acb.available) {
				ctx.ui.notify("/summary only works in ACB chats", "warning");
				return;
			}
			if (working) return;
			const action = args.trim();
			let opened: string | undefined;
			working = true;
			try {
				if (action === "fresh") await writeHandover(ctx);
				else if (action === "start") opened = await startFreshChat(ctx);
				else if (action === "shorten") await shorten(ctx);
				else if (action === "keep") keepGoing(ctx);
				else if (action === "back") handover = null;
				else if (action === "change") {
					const change = await ctx.ui.input(
						"What should I add or fix in the handover?",
						"e.g. mention that the invoice is still unpaid",
						{ timeout: 10 * 60_000 },
					);
					if (change?.trim()) await writeHandover(ctx, change.trim());
				} else if (!summaryOf(ctx)) {
					ctx.ui.notify("This chat is still short enough that it has no summary.", "info");
				}
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`That didn't work: ${reason}`, "error");
			} finally {
				working = false;
			}
			if (opened) {
				publish(ctx, {
					title: "Your new chat is ready",
					message: "It has the handover. This chat stays here if you need to look back.",
					choices: [
						{ label: "Open the new chat", href: `/s/${opened}`, primary: true },
						{ label: "Close this message", command: "/summary keep" },
					],
				});
			} else refresh(ctx, action === "");
		},
	});

	pi.on("session_start", (_event, ctx) => refresh(ctx));
	pi.on("session_compact", (_event, ctx) => refresh(ctx));

	// The saved summary is never rewritten; the shorter one is used in its place.
	pi.on("context", (event, ctx) => {
		const summary = summaryOf(ctx);
		if (!summary?.shortened) return;
		return {
			messages: event.messages.map((message) =>
				message.role === "compactionSummary" ? { ...message, summary: summary.text } : message,
			),
		};
	});
	pi.on("session_before_compact", (event, ctx) => {
		const summary = summaryOf(ctx);
		if (summary?.shortened) event.preparation.previousSummary = summary.text;
	});
}

/** Fit text into a byte budget, keeping its start and its (larger) end. */
export function trimMiddle(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return text;
	const head = Math.floor(maxBytes * 0.4);
	const decode = (part: Buffer) => part.toString("utf8").replace(/^\uFFFD+|\uFFFD+$/g, "");
	return `${decode(bytes.subarray(0, head))}\n\n[… middle left out …]\n\n${decode(bytes.subarray(bytes.length - (maxBytes - head)))}`;
}
