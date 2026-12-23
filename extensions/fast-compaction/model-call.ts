import {
	type Api,
	type AssistantMessage,
	type Model,
	normalizeContext,
	type RetryPolicy,
	retryAssistantCall,
	type ThinkingLevel,
	uuidv7,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SUMMARIZATION_SYSTEM_PROMPT } from "./lib.js";

const RETRY_POLICY: RetryPolicy = {
	enabled: true,
	maxRetries: 2,
	baseDelayMs: 2000,
	maxAgentDelayMs: 15_000,
};

/** One stand-alone summarising request to the chat's own model. */
export function promptModel(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	model: Model<Api>,
	reasoning: ThinkingLevel | undefined,
	prompt: string,
	signal: AbortSignal,
	systemPrompt = SUMMARIZATION_SYSTEM_PROMPT,
): Promise<AssistantMessage> {
	const context = normalizeContext({
		systemPrompt,
		messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
	});
	const options = {
		signal,
		cacheRetention: "none" as const,
		sessionId: uuidv7(),
		...(reasoning ? { reasoning } : {}),
	};
	return retryAssistantCall(
		() => ctx.modelRegistry.streamSimple(model, context, options).result(),
		RETRY_POLICY,
		signal,
	);
}
