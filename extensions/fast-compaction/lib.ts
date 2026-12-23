import {
	type Api,
	type AssistantMessage,
	clampThinkingLevel,
	contentText,
	isContextOverflow,
	type Model,
	type ThinkingLevel,
	type Usage,
} from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const MIN_FAST_COMPACTION_CONTEXT_WINDOW = 100_001;
export const CONTEXT_USAGE_RATIO = 0.7;
export const BYTES_PER_TOKEN = 3;
export const MAX_PROMPT_BYTES = 1_200_000;
export const MIN_CHUNK_BYTES = 8 * 1024;
export const DEFAULT_MAX_CONCURRENCY = 4;
const MAX_SPLIT_DEPTH = 3;
const MAX_REDUCE_DEPTH = 3;
const MAX_CHUNKS = 32;
const SYSTEM_PROMPT_SAFETY_BYTES = 2048;

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

export const CHECKPOINT_HEADINGS = [
	"## Goal",
	"## Constraints & Preferences",
	"## Progress",
	"### Done",
	"### In Progress",
	"### Blocked",
	"## Key Decisions",
	"## Next Steps",
	"## Critical Context",
] as const;

export const TURN_PREFIX_HEADINGS = [
	"## Original Request",
	"## Progress So Far",
	"## Context Needed to Continue",
] as const;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

const CHUNK_MAP_INSTRUCTIONS = `Summarize ONLY this chronological excerpt from a longer conversation so it can be merged with other excerpts into a final context checkpoint.

Capture:
- User goals, requests, constraints, and preferences introduced or updated here
- Completed work, code/config changes, commands run, and test/verification outcomes
- In-progress work, failures, blockers, and unresolved issues
- Key decisions and rationale
- Exact file paths, symbol names, URLs, IDs, and error messages needed to continue

Be concise and factual. Only include what explicitly appears in this excerpt.`;

const BATCH_REDUCE_INSTRUCTIONS = `Consolidate the chronological excerpt summaries above into a single tighter summary preserving every distinct goal, constraint, completed change, in-progress item, blocker, decision, next step, and exact file path, symbol name, or error message. Deduplicate overlapping points without dropping concrete details.`;

const FORMAT_RETRY_REMINDER =
	"IMPORTANT: Include EVERY required markdown heading in exact order, with at least one non-empty line under each heading (write '- (none)' if empty). Keep each section concise so the full summary finishes without truncation.";

export interface FileOps {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export interface SummaryResult {
	text: string;
	usage: Usage | undefined;
}

export type CompletePromptFn = (prompt: string, signal: AbortSignal) => Promise<AssistantMessage>;

export class FastCompactionError extends Error {
	readonly aborted: boolean;
	constructor(message: string, aborted = false) {
		super(message);
		this.name = "FastCompactionError";
		this.aborted = aborted;
	}
}

export function shouldUseFastCompaction(model: Model<Api> | undefined): model is Model<Api> {
	if (!model) return false;
	// Leave single-slot local GPU models to local-qwen-compaction / Pi defaults.
	if (model.provider === "local") return false;
	if (
		!Number.isFinite(model.contextWindow) ||
		model.contextWindow < MIN_FAST_COMPACTION_CONTEXT_WINDOW
	) {
		return false;
	}
	return true;
}

export function computePromptBudgetBytes(contextWindow: number): number {
	const raw = Math.floor(contextWindow * CONTEXT_USAGE_RATIO * BYTES_PER_TOKEN);
	const capped = Math.min(MAX_PROMPT_BYTES, raw);
	const overhead =
		Buffer.byteLength(SUMMARIZATION_SYSTEM_PROMPT, "utf8") + SYSTEM_PROMPT_SAFETY_BYTES;
	return Math.max(MIN_CHUNK_BYTES * 2, capped - overhead);
}

export function getConcurrencyForModel(model: Pick<Model<Api>, "provider">): number {
	// Antigravity ACP caps active process bindings (default 2), so avoid parallel bursts.
	if (model.provider === "antigravity-acp") return 1;
	return DEFAULT_MAX_CONCURRENCY;
}

export function resolveCompactionThinkingLevel(
	model: Model<Api>,
	currentLevel: string | undefined,
): ThinkingLevel | undefined {
	if (!model.reasoning) return undefined;
	if (!currentLevel || currentLevel === "off") return undefined;
	const target = currentLevel === "minimal" ? "minimal" : "low";
	const clamped = clampThinkingLevel(model, target);
	return clamped === "off" ? undefined : clamped;
}

export function combineUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
	if (!a) return b;
	if (!b) return a;
	const reasoning =
		a.reasoning !== undefined || b.reasoning !== undefined
			? (a.reasoning ?? 0) + (b.reasoning ?? 0)
			: undefined;
	const cacheWrite1h =
		a.cacheWrite1h !== undefined || b.cacheWrite1h !== undefined
			? (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0)
			: undefined;
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
		...(reasoning !== undefined ? { reasoning } : {}),
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}

/**
 * Split UTF-8 text into balanced chunks <= maxChunkBytes, preferring paragraph
 * ("\n\n") then line ("\n") boundaries and never splitting a UTF-8 code point.
 */
export function splitConversationChunks(text: string, maxChunkBytes: number): string[] {
	const limit = Math.max(MIN_CHUNK_BYTES, Math.floor(maxChunkBytes));
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= limit) return [text];

	const numChunks = Math.ceil(buf.length / limit);
	const targetBytes = Math.ceil(buf.length / numChunks);
	const chunks: string[] = [];
	let offset = 0;

	while (offset < buf.length) {
		const remaining = buf.length - offset;
		if (remaining <= limit) {
			chunks.push(buf.subarray(offset).toString("utf8"));
			break;
		}
		const hardEnd = offset + limit;
		const idealEnd = Math.min(hardEnd, offset + targetBytes);
		const minEnd = offset + Math.max(1, Math.floor(targetBytes * 0.5));
		let end = findBoundary(buf, minEnd, idealEnd, hardEnd, "\n\n");
		if (end === -1) end = findBoundary(buf, minEnd, idealEnd, hardEnd, "\n");
		if (end === -1) {
			end = idealEnd;
			while (end > offset && (buf[end] & 0xc0) === 0x80) end--;
			if (end <= offset) {
				end = hardEnd;
				while (end > offset && (buf[end] & 0xc0) === 0x80) end--;
				if (end <= offset) end = Math.min(buf.length, offset + 4);
			}
		}
		chunks.push(buf.subarray(offset, end).toString("utf8"));
		offset = end;
	}

	return chunks;
}

function findBoundary(
	buf: Buffer,
	minEnd: number,
	idealEnd: number,
	hardEnd: number,
	delimiter: string,
): number {
	const needle = Buffer.from(delimiter, "utf8");
	// Prefer a delimiter near idealEnd: search backwards from idealEnd first, then forwards up to hardEnd.
	const backIdx = buf.lastIndexOf(needle, idealEnd - needle.length);
	const backPos = backIdx >= minEnd ? backIdx + needle.length : -1;
	const fwdIdx = buf.indexOf(needle, idealEnd);
	const fwdPos = fwdIdx !== -1 && fwdIdx + needle.length <= hardEnd ? fwdIdx + needle.length : -1;

	if (backPos !== -1 && fwdPos !== -1) {
		return idealEnd - backPos <= fwdPos - idealEnd ? backPos : fwdPos;
	}
	return backPos !== -1 ? backPos : fwdPos;
}

export function extractFileTagPaths(summary: string | undefined): {
	readFiles: string[];
	modifiedFiles: string[];
} {
	if (!summary) return { readFiles: [], modifiedFiles: [] };
	const readFiles: string[] = [];
	const modifiedFiles: string[] = [];
	const parseBlock = (tag: string, target: string[]) => {
		const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
		for (const match of summary.matchAll(re)) {
			for (const line of match[1].split(/\r?\n/)) {
				const trimmed = line.trim();
				if (trimmed) target.push(trimmed);
			}
		}
	};
	parseBlock("read-files", readFiles);
	parseBlock("modified-files", modifiedFiles);
	return { readFiles, modifiedFiles };
}

export function stripFileOperationTags(summary: string): string {
	return summary
		.replace(/\s*<read-files>[\s\S]*?<\/read-files>\s*/g, "\n\n")
		.replace(/\s*<modified-files>[\s\S]*?<\/modified-files>\s*/g, "\n\n")
		.trim();
}

/** Newest paths each carried file list keeps; older ones stay in the saved chat. */
export const MAX_CARRIED_FILES = 60;

/** Both lists run oldest to newest, so the cap drops the files touched longest ago. */
export function mergeFileOps(
	baseOps: FileOps,
	branchEntries: readonly SessionEntry[],
	previousSummary?: string,
): { readFiles: string[]; modifiedFiles: string[] } {
	const read = new Set<string>();
	const modified = new Set<string>();
	const add = (target: Set<string>, paths: Iterable<unknown>) => {
		for (const value of paths) {
			const path = typeof value === "string" ? value.trim() : "";
			if (!path) continue;
			target.delete(path); // Re-adding moves it to the newest end.
			target.add(path);
		}
	};

	const fromTags = extractFileTagPaths(previousSummary);
	add(read, fromTags.readFiles);
	add(modified, fromTags.modifiedFiles);

	// Pi skips previous compaction details when fromHook is true; carry them forward here.
	const previous = branchEntries.filter((entry) => entry.type === "compaction").at(-1);
	const details = previous?.details as
		| { readFiles?: unknown; modifiedFiles?: unknown }
		| null
		| undefined;
	if (Array.isArray(details?.readFiles)) add(read, details.readFiles);
	if (Array.isArray(details?.modifiedFiles)) add(modified, details.modifiedFiles);

	add(read, baseOps.read);
	add(modified, baseOps.written);
	add(modified, baseOps.edited);

	return {
		readFiles: [...read].filter((path) => !modified.has(path)).slice(-MAX_CARRIED_FILES),
		modifiedFiles: [...modified].slice(-MAX_CARRIED_FILES),
	};
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) {
		sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	}
	if (modifiedFiles.length > 0) {
		sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	}
	return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

type ValidationResult =
	| { ok: true; text: string }
	| { ok: false; kind: "overflow" | "length" | "aborted" | "error" | "invalid"; message: string };

export function validateSummaryResponse(
	response: AssistantMessage,
	label: string,
	requiredHeadings?: readonly string[],
): ValidationResult {
	if (response.stopReason === "error") {
		const message = `${label} failed: ${response.errorMessage || "Unknown error"}`;
		return { ok: false, kind: isContextOverflow(response) ? "overflow" : "error", message };
	}
	if (response.stopReason === "aborted") {
		return { ok: false, kind: "aborted", message: `${label} cancelled` };
	}
	if (response.stopReason === "length") {
		return {
			ok: false,
			kind: "length",
			message: `${label} failed: generation hit the token cap and the summary is incomplete`,
		};
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		return { ok: false, kind: "invalid", message: `${label} attempted to call a tool` };
	}
	const text = contentText(response.content).trim();
	if (!text) {
		return {
			ok: false,
			kind: "invalid",
			message: `${label} failed: model returned an empty summary`,
		};
	}
	const opening = text.replace(/^#{1,6}[^\n]*\n/gm, "").trimStart();
	if (
		/^(?:(?:I|we)\s+(?:cannot|can't|could not|couldn't|am unable to|are unable to)|cannot|unable to)\s+(?:produce|provide|create|generate|complete|summari[sz]e)\b/i.test(
			opening,
		) ||
		/^(?:I'm sorry|I am sorry|Sorry)[,.:\s]+(?:but\s+)?(?:I\s+)?(?:cannot|can't|am unable to)\b/i.test(
			opening,
		)
	) {
		return {
			ok: false,
			kind: "invalid",
			message: `${label} failed: model refused to produce a summary`,
		};
	}

	if (requiredHeadings && requiredHeadings.length > 0) {
		const lines = text.replace(/```[^\n]*\n[\s\S]*?```|~~~[^\n]*\n[\s\S]*?~~~/g, "").split(/\r?\n/);
		let previousHeading = -1;
		for (const heading of requiredHeadings) {
			const index = lines.findIndex((line) => line.trim().replace(/\s+#+$/, "") === heading);
			const following = lines.slice(index + 1);
			const level = heading.indexOf(" ");
			const nextHeading = following.findIndex((line) => {
				const match = /^(#{1,6})\s/.exec(line.trim());
				return match !== null && match[1].length <= level;
			});
			const body = nextHeading < 0 ? following : following.slice(0, nextHeading);
			if (
				index <= previousHeading ||
				!body.some((line) => line.trim() && !/^#/.test(line.trim()))
			) {
				return {
					ok: false,
					kind: "invalid",
					message: `${label} failed: missing or empty required section ${heading}`,
				};
			}
			previousHeading = index;
		}
	}

	return { ok: true, text };
}

function buildSinglePassPrompt(
	conversation: string,
	previousSummary: string | undefined,
	customInstructions: string | undefined,
	mode: "history" | "turn",
	extraReminder?: string,
): string {
	const focus = [customInstructions?.trim(), extraReminder].filter(Boolean).join("\n\n");
	if (mode === "turn") {
		return `# Conversation\n${conversation}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}${focus ? `\n\nAdditional focus: ${focus}` : ""}`;
	}
	const instructions = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	return `<conversation>\n${conversation}\n</conversation>\n\n${previousSummary ? `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n` : ""}${instructions}${focus ? `\n\nAdditional focus: ${focus}` : ""}`;
}

function buildChunkMapPrompt(
	chunk: string,
	partIndex: number,
	totalParts: number,
	customInstructions: string | undefined,
	extraReminder?: string,
): string {
	const focus = [customInstructions?.trim(), extraReminder].filter(Boolean).join("\n\n");
	return `<conversation-excerpt part="${partIndex}" of="${totalParts}">\n${chunk}\n</conversation-excerpt>\n\n${CHUNK_MAP_INSTRUCTIONS}${focus ? `\n\nAdditional focus: ${focus}` : ""}`;
}

function formatExcerptBlock(notes: readonly string[]): string {
	return notes
		.map((note, idx) => `### Part ${idx + 1} of ${notes.length}\n${note.trim()}`)
		.join("\n\n");
}

function buildBatchReducePrompt(
	notes: readonly string[],
	customInstructions: string | undefined,
): string {
	const focus = customInstructions?.trim();
	return `<conversation-excerpts>\n${formatExcerptBlock(notes)}\n</conversation-excerpts>\n\n${BATCH_REDUCE_INSTRUCTIONS}${focus ? `\n\nAdditional focus: ${focus}` : ""}`;
}

function buildFinalReducePrompt(
	notes: readonly string[],
	previousSummary: string | undefined,
	customInstructions: string | undefined,
	mode: "history" | "turn",
	extraReminder?: string,
): string {
	const excerpts = formatExcerptBlock(notes);
	const focus = [customInstructions?.trim(), extraReminder].filter(Boolean).join("\n\n");
	if (mode === "turn") {
		return `# Chronological Summaries of Earlier Turn Messages\n${excerpts}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}${focus ? `\n\nAdditional focus: ${focus}` : ""}`;
	}
	const instructions = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	return `<conversation-excerpts>\n${excerpts}\n</conversation-excerpts>\n\n${previousSummary ? `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n` : ""}The chronological excerpts above summarize NEW conversation messages${previousSummary ? " to incorporate into <previous-summary>" : ""}.\n\n${instructions}${focus ? `\n\nAdditional focus: ${focus}` : ""}`;
}

function createLimiter(maxConcurrency: number) {
	const limit = Math.max(1, Math.floor(maxConcurrency));
	let active = 0;
	const queue: Array<() => void> = [];

	return async function schedule<T>(fn: () => Promise<T>): Promise<T> {
		if (active >= limit) {
			await new Promise<void>((resolve) => queue.push(resolve));
		}
		active++;
		try {
			return await fn();
		} finally {
			active--;
			const next = queue.shift();
			if (next) next();
		}
	};
}

function createLinkedController(signal: AbortSignal): {
	controller: AbortController;
	dispose: () => void;
} {
	const controller = new AbortController();
	if (signal.aborted) {
		controller.abort(signal.reason);
		return { controller, dispose: () => {} };
	}
	const onAbort = () => controller.abort(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	return {
		controller,
		dispose: () => signal.removeEventListener("abort", onAbort),
	};
}

function groupNotesByBudget(notes: readonly string[], maxBatchBytes: number): string[][] {
	const groups: string[][] = [];
	let current: string[] = [];
	let currentBytes = 0;
	for (const note of notes) {
		const noteBytes = Buffer.byteLength(note, "utf8") + 32;
		if (current.length > 0 && currentBytes + noteBytes > maxBatchBytes) {
			groups.push(current);
			current = [note];
			currentBytes = noteBytes;
		} else {
			current.push(note);
			currentBytes += noteBytes;
		}
	}
	if (current.length > 0) groups.push(current);
	// Guarantee progress: if every group has length 1, pair them up.
	if (groups.length >= notes.length && notes.length > 1) {
		const paired: string[][] = [];
		for (let i = 0; i < notes.length; i += 2) {
			paired.push(notes.slice(i, i + 2));
		}
		return paired;
	}
	return groups;
}

export interface FastSummarizeOptions {
	conversation: string;
	previousSummary?: string;
	customInstructions?: string;
	promptBudgetBytes: number;
	concurrency: number;
	mode: "history" | "turn";
	signal: AbortSignal;
	complete: CompletePromptFn;
	onStatus?: (status: string) => void;
}

/**
 * Context-aware single-pass + parallel map-reduce summarizer.
 * Uses a single call whenever the serialized transcript fits in the model's real
 * context budget, and otherwise maps balanced chunks in parallel then merges once.
 */
export async function fastSummarize(options: FastSummarizeOptions): Promise<SummaryResult> {
	const {
		conversation,
		previousSummary,
		customInstructions,
		promptBudgetBytes,
		concurrency,
		mode,
		signal,
		complete,
		onStatus,
	} = options;

	const requiredHeadings = mode === "turn" ? TURN_PREFIX_HEADINGS : CHECKPOINT_HEADINGS;
	const label = mode === "turn" ? "Turn prefix summarization" : "Summarization";
	const { controller, dispose } = createLinkedController(signal);
	const schedule = createLimiter(concurrency);
	let totalUsage: Usage | undefined;

	const callModel = async (prompt: string): Promise<AssistantMessage> => {
		if (controller.signal.aborted) {
			throw new FastCompactionError(`${label} cancelled`, true);
		}
		return schedule(async () => {
			if (controller.signal.aborted) {
				throw new FastCompactionError(`${label} cancelled`, true);
			}
			try {
				const response = await complete(prompt, controller.signal);
				totalUsage = combineUsage(totalUsage, response.usage);
				return response;
			} catch (err) {
				controller.abort();
				throw err;
			}
		});
	};

	const mapChunkRecursive = async (
		chunk: string,
		partIndex: number,
		totalParts: number,
		depth: number,
	): Promise<string> => {
		const prompt = buildChunkMapPrompt(chunk, partIndex, totalParts, customInstructions);
		const response = await callModel(prompt);
		const check = validateSummaryResponse(response, `${label} chunk ${partIndex}/${totalParts}`);
		if (check.ok) return check.text;

		if (check.kind === "aborted" || controller.signal.aborted) {
			throw new FastCompactionError(check.message, true);
		}
		if (check.kind === "error") {
			controller.abort();
			throw new FastCompactionError(check.message, false);
		}
		const chunkBytes = Buffer.byteLength(chunk, "utf8");
		if (
			(check.kind === "overflow" || check.kind === "length") &&
			depth < MAX_SPLIT_DEPTH &&
			chunkBytes >= MIN_CHUNK_BYTES * 2
		) {
			const halves = splitConversationChunks(chunk, Math.floor(chunkBytes / 2));
			if (halves.length > 1) {
				const subNotes = await Promise.all(
					halves.map((half, idx) => mapChunkRecursive(half, idx + 1, halves.length, depth + 1)),
				);
				return subNotes.join("\n\n");
			}
		}
		if (check.kind === "invalid") {
			const retryPrompt = buildChunkMapPrompt(
				chunk,
				partIndex,
				totalParts,
				customInstructions,
				"Output ONLY the concise factual excerpt summary (do not call tools or refuse).",
			);
			const retryResponse = await callModel(retryPrompt);
			const retryCheck = validateSummaryResponse(
				retryResponse,
				`${label} chunk ${partIndex}/${totalParts}`,
			);
			if (retryCheck.ok) return retryCheck.text;
			if (retryCheck.kind === "aborted" || controller.signal.aborted) {
				throw new FastCompactionError(retryCheck.message, true);
			}
			controller.abort();
			throw new FastCompactionError(retryCheck.message, false);
		}
		controller.abort();
		throw new FastCompactionError(check.message, false);
	};

	const reduceNoteBatches = async (
		notes: string[],
		maxReduceBytes: number,
		depth: number,
	): Promise<string[]> => {
		if (notes.length <= 1 || depth >= MAX_REDUCE_DEPTH) return notes;
		const batchOverhead = Buffer.byteLength(buildBatchReducePrompt([], customInstructions), "utf8");
		const batchLimit = Math.max(MIN_CHUNK_BYTES, maxReduceBytes - batchOverhead);
		const groups = groupNotesByBudget(notes, batchLimit);
		onStatus?.(`compacting (reducing ${notes.length} chunks → ${groups.length})`);
		const reduced = await Promise.all(
			groups.map(async (group, idx) => {
				if (group.length === 1) return group[0];
				const prompt = buildBatchReducePrompt(group, customInstructions);
				const response = await callModel(prompt);
				const check = validateSummaryResponse(
					response,
					`${label} reduce ${idx + 1}/${groups.length}`,
				);
				if (check.ok) return check.text;
				if (check.kind === "aborted" || controller.signal.aborted) {
					throw new FastCompactionError(check.message, true);
				}
				controller.abort();
				throw new FastCompactionError(check.message, false);
			}),
		);
		return reduced;
	};

	const runMapReduce = async (chunkBudgetBytes: number): Promise<string> => {
		const mapOverhead = Buffer.byteLength(
			buildChunkMapPrompt("", 1, MAX_CHUNKS, customInstructions),
			"utf8",
		);
		const maxChunkBytes = Math.max(MIN_CHUNK_BYTES, chunkBudgetBytes - mapOverhead);
		const chunks = splitConversationChunks(conversation, maxChunkBytes);
		if (chunks.length > MAX_CHUNKS) {
			throw new FastCompactionError(
				`${label} failed: conversation requires ${chunks.length} chunks (limit ${MAX_CHUNKS})`,
			);
		}

		let completed = 0;
		const reportMapProgress = () => {
			onStatus?.(
				chunks.length === 1
					? "compacting (single pass)"
					: `compacting (${completed}/${chunks.length} chunks${concurrency > 1 ? " in parallel" : ""})`,
			);
		};
		reportMapProgress();

		let notes = await Promise.all(
			chunks.map(async (chunk, idx) => {
				const note = await mapChunkRecursive(chunk, idx + 1, chunks.length, 0);
				completed++;
				reportMapProgress();
				return note;
			}),
		);

		let effectivePrevious = previousSummary;
		for (let reduceDepth = 0; reduceDepth < MAX_REDUCE_DEPTH; reduceDepth++) {
			const candidate = buildFinalReducePrompt(notes, effectivePrevious, customInstructions, mode);
			if (Buffer.byteLength(candidate, "utf8") <= promptBudgetBytes) break;
			if (notes.length > 1) {
				notes = await reduceNoteBatches(notes, promptBudgetBytes, reduceDepth);
				continue;
			}
			// Only one note remains but previousSummary + note still exceeds promptBudgetBytes:
			// condense the oversized previousSummary first so the final merge fits.
			if (
				effectivePrevious &&
				Buffer.byteLength(effectivePrevious, "utf8") > Math.floor(promptBudgetBytes * 0.4)
			) {
				onStatus?.("compacting (condensing previous summary)");
				const condensePrompt = buildBatchReducePrompt([effectivePrevious], customInstructions);
				const condenseRes = await callModel(condensePrompt);
				const condenseCheck = validateSummaryResponse(condenseRes, `${label} condense`);
				if (!condenseCheck.ok) {
					if (condenseCheck.kind === "aborted" || controller.signal.aborted) {
						throw new FastCompactionError(condenseCheck.message, true);
					}
					throw new FastCompactionError(condenseCheck.message, false);
				}
				effectivePrevious = condenseCheck.text;
			} else {
				break;
			}
		}

		onStatus?.(`compacting (merging ${notes.length} chunk${notes.length === 1 ? "" : "s"})`);
		const finalPrompt = buildFinalReducePrompt(notes, effectivePrevious, customInstructions, mode);
		const finalResponse = await callModel(finalPrompt);
		const finalCheck = validateSummaryResponse(finalResponse, label, requiredHeadings);
		if (finalCheck.ok) return finalCheck.text;

		if (finalCheck.kind === "aborted" || controller.signal.aborted) {
			throw new FastCompactionError(finalCheck.message, true);
		}
		if (finalCheck.kind === "overflow" && notes.length > 1) {
			const tightened = await reduceNoteBatches(notes, Math.floor(promptBudgetBytes / 2), 0);
			const retryPrompt = buildFinalReducePrompt(
				tightened,
				effectivePrevious,
				customInstructions,
				mode,
				FORMAT_RETRY_REMINDER,
			);
			const retryRes = await callModel(retryPrompt);
			const retryCheck = validateSummaryResponse(retryRes, label, requiredHeadings);
			if (retryCheck.ok) return retryCheck.text;
			throw new FastCompactionError(
				retryCheck.message,
				retryCheck.kind === "aborted" || controller.signal.aborted,
			);
		}
		if (finalCheck.kind === "length" || finalCheck.kind === "invalid") {
			const retryPrompt = buildFinalReducePrompt(
				notes,
				effectivePrevious,
				customInstructions,
				mode,
				FORMAT_RETRY_REMINDER,
			);
			const retryRes = await callModel(retryPrompt);
			const retryCheck = validateSummaryResponse(retryRes, label, requiredHeadings);
			if (retryCheck.ok) return retryCheck.text;
			throw new FastCompactionError(
				retryCheck.message,
				retryCheck.kind === "aborted" || controller.signal.aborted,
			);
		}
		throw new FastCompactionError(finalCheck.message, false);
	};

	try {
		const singlePassPrompt = buildSinglePassPrompt(
			conversation,
			previousSummary,
			customInstructions,
			mode,
		);
		const singlePassBytes = Buffer.byteLength(singlePassPrompt, "utf8");

		if (singlePassBytes <= promptBudgetBytes) {
			onStatus?.("compacting (single pass)");
			const response = await callModel(singlePassPrompt);
			const check = validateSummaryResponse(response, label, requiredHeadings);
			if (check.ok) {
				return { text: check.text, usage: totalUsage };
			}
			if (check.kind === "aborted" || controller.signal.aborted) {
				throw new FastCompactionError(check.message, true);
			}
			if (check.kind === "error") {
				throw new FastCompactionError(check.message, false);
			}
			const conversationBytes = Buffer.byteLength(conversation, "utf8");
			if (conversationBytes >= MIN_CHUNK_BYTES * 2) {
				// Single pass overflowed, hit token cap, or missed required headings:
				// fall back to parallel map-reduce with halved chunk budget.
				const halvedBudget = Math.max(
					MIN_CHUNK_BYTES * 2,
					Math.floor(Math.min(promptBudgetBytes, singlePassBytes) / 2),
				);
				const text = await runMapReduce(halvedBudget);
				return { text, usage: totalUsage };
			}
			// Tiny conversation: retry single pass once with explicit heading/conciseness reminder.
			const retryPrompt = buildSinglePassPrompt(
				conversation,
				previousSummary,
				customInstructions,
				mode,
				FORMAT_RETRY_REMINDER,
			);
			const retryRes = await callModel(retryPrompt);
			const retryCheck = validateSummaryResponse(retryRes, label, requiredHeadings);
			if (retryCheck.ok) {
				return { text: retryCheck.text, usage: totalUsage };
			}
			throw new FastCompactionError(
				retryCheck.message,
				retryCheck.kind === "aborted" || controller.signal.aborted,
			);
		}

		const text = await runMapReduce(promptBudgetBytes);
		return { text, usage: totalUsage };
	} finally {
		dispose();
	}
}
