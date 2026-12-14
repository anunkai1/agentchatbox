import type { BuiltinProvider } from "@earendil-works/pi-ai/providers/all";

/** Probe preference only. Pi supplies the model catalogue, not this list. */
export const PROVIDER_KEYS = [
	"anthropic",
	"openai",
	"google",
	"xai",
	"groq",
	"cerebras",
	"openrouter",
	"deepseek",
	"mistral",
	"huggingface",
	"fireworks",
	"together",
	"vercel-ai-gateway",
	"zai",
	"kimi-coding",
	"opencode",
	"minimax",
	"venice",
	"antigravity-acp",
	"local",
] as const;

// pickBootProbe tries Pi's model files separately for non-SDK providers.
const NON_SDK_PROVIDERS = new Set(["venice", "antigravity-acp", "local"]);
const SDK_PROVIDER_KEYS = PROVIDER_KEYS.filter((p) => !NON_SDK_PROVIDERS.has(p));

export const SDK_PROVIDERS: ReadonlyArray<BuiltinProvider> =
	SDK_PROVIDER_KEYS as readonly BuiltinProvider[];
