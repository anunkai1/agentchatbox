import {
	normalizeContext,
	type RetryPolicy,
	retryAssistantCall,
	uuidv7,
} from "@earendil-works/pi-ai";
import {
	convertToLlm,
	type ExtensionAPI,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import {
	combineUsage,
	computePromptBudgetBytes,
	FastCompactionError,
	fastSummarize,
	formatFileOperations,
	getConcurrencyForModel,
	mergeFileOps,
	resolveCompactionThinkingLevel,
	SUMMARIZATION_SYSTEM_PROMPT,
	shouldUseFastCompaction,
	stripFileOperationTags,
} from "./lib.js";

const STATUS_KEY = "fast-compaction";

const COMPACTION_RETRY_POLICY: RetryPolicy = {
	enabled: true,
	maxRetries: 2,
	baseDelayMs: 2000,
	maxAgentDelayMs: 15_000,
};

/**
 * Speeds up compaction on large-context models by:
 * 1. Sizing summarization prompts to the model's real context window (1 pass for
 *    most sessions instead of Pi's fixed 96 KB sequential chunks).
 * 2. Using parallel map-reduce when a transcript exceeds the single-pass budget
 *    (or overflows), summarizing balanced chunks concurrently and merging once.
 */
export default function registerFastCompaction(pi: ExtensionAPI): void {
	pi.on("session_before_compact", async (event, ctx) => {
		const model = ctx.model;
		if (!shouldUseFastCompaction(model)) return;

		const {
			firstKeptEntryId,
			messagesToSummarize,
			turnPrefixMessages,
			isSplitTurn,
			tokensBefore,
			previousSummary,
			fileOps,
		} = event.preparation;

		if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return;

		const promptBudgetBytes = computePromptBudgetBytes(model.contextWindow);
		const concurrency = getConcurrencyForModel(model);
		const reasoning = resolveCompactionThinkingLevel(model, pi.getThinkingLevel());
		const cleanedPreviousSummary = previousSummary
			? stripFileOperationTags(previousSummary) || undefined
			: undefined;

		const setStatus = (text: string | undefined) => {
			ctx.ui?.setStatus?.(STATUS_KEY, text);
		};

		const completePrompt = async (prompt: string, signal: AbortSignal) => {
			const context = normalizeContext({
				systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: prompt }],
						timestamp: Date.now(),
					},
				],
			});
			const options = {
				signal,
				cacheRetention: "none" as const,
				sessionId: uuidv7(),
				...(reasoning ? { reasoning } : {}),
			};
			return retryAssistantCall(
				() => ctx.modelRegistry.streamSimple(model, context, options).result(),
				COMPACTION_RETRY_POLICY,
				signal,
			);
		};

		try {
			let summaryBody: string;
			let totalUsage = undefined as ReturnType<typeof combineUsage>;

			if (isSplitTurn && turnPrefixMessages.length > 0) {
				const turnConversation = serializeConversation(convertToLlm(turnPrefixMessages));
				const hasHistory = messagesToSummarize.length > 0;
				const historyConversation = hasHistory
					? serializeConversation(convertToLlm(messagesToSummarize))
					: "";

				if (hasHistory && concurrency > 1) {
					// Run history and split-turn prefix summarization concurrently; abort the sibling on error.
					const shared = new AbortController();
					const onParentAbort = () => shared.abort(event.signal.reason);
					if (event.signal.aborted) shared.abort(event.signal.reason);
					else event.signal.addEventListener("abort", onParentAbort, { once: true });

					try {
						const [historyResult, turnResult] = await Promise.all([
							fastSummarize({
								conversation: historyConversation,
								previousSummary: cleanedPreviousSummary,
								customInstructions: event.customInstructions,
								promptBudgetBytes,
								concurrency: Math.max(1, concurrency - 1),
								mode: "history",
								signal: shared.signal,
								complete: completePrompt,
								onStatus: (text) => setStatus(text),
							}).catch((err) => {
								shared.abort();
								throw err;
							}),
							fastSummarize({
								conversation: turnConversation,
								customInstructions: event.customInstructions,
								promptBudgetBytes,
								concurrency: 1,
								mode: "turn",
								signal: shared.signal,
								complete: completePrompt,
							}).catch((err) => {
								shared.abort();
								throw err;
							}),
						]);
						summaryBody = `${stripFileOperationTags(historyResult.text)}\n\n---\n\n**Turn Context (split turn):**\n\n${stripFileOperationTags(turnResult.text)}`;
						totalUsage = combineUsage(historyResult.usage, turnResult.usage);
					} finally {
						event.signal.removeEventListener("abort", onParentAbort);
					}
				} else {
					let historyText = cleanedPreviousSummary ?? "No prior history.";
					if (hasHistory) {
						const historyResult = await fastSummarize({
							conversation: historyConversation,
							previousSummary: cleanedPreviousSummary,
							customInstructions: event.customInstructions,
							promptBudgetBytes,
							concurrency,
							mode: "history",
							signal: event.signal,
							complete: completePrompt,
							onStatus: (text) => setStatus(text),
						});
						historyText = stripFileOperationTags(historyResult.text);
						totalUsage = combineUsage(totalUsage, historyResult.usage);
					}
					const turnResult = await fastSummarize({
						conversation: turnConversation,
						customInstructions: event.customInstructions,
						promptBudgetBytes,
						concurrency,
						mode: "turn",
						signal: event.signal,
						complete: completePrompt,
						onStatus: hasHistory ? undefined : (text) => setStatus(text),
					});
					summaryBody = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${stripFileOperationTags(turnResult.text)}`;
					totalUsage = combineUsage(totalUsage, turnResult.usage);
				}
			} else {
				const historyConversation = serializeConversation(convertToLlm(messagesToSummarize));
				const result = await fastSummarize({
					conversation: historyConversation,
					previousSummary: cleanedPreviousSummary,
					customInstructions: event.customInstructions,
					promptBudgetBytes,
					concurrency,
					mode: "history",
					signal: event.signal,
					complete: completePrompt,
					onStatus: (text) => setStatus(text),
				});
				summaryBody = stripFileOperationTags(result.text);
				totalUsage = result.usage;
			}

			if (event.signal.aborted) {
				return { cancel: true };
			}

			const { readFiles, modifiedFiles } = mergeFileOps(
				fileOps,
				event.branchEntries,
				previousSummary,
			);
			const summary = `${summaryBody}${formatFileOperations(readFiles, modifiedFiles)}`;

			return {
				compaction: {
					summary,
					firstKeptEntryId,
					tokensBefore,
					...(totalUsage ? { usage: totalUsage } : {}),
					details: { readFiles, modifiedFiles },
				},
			};
		} catch (error) {
			if (event.signal.aborted || (error instanceof FastCompactionError && error.aborted)) {
				return { cancel: true };
			}
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[fast-compaction] falling back to Pi default compaction: ${message}`);
			ctx.ui?.notify?.(`Fast compaction failed (${message}); falling back to default`, "warning");
			return;
		} finally {
			setStatus(undefined);
		}
	});
}
