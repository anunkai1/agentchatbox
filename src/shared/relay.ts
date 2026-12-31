/** Model-free wire types. Relay's policy/state live in the Pi extension. */
export const RELAY_MESSAGE = "acb-relay";
export const OMNI_STATUS = "acb-omni-call";
export interface OmniConfig {
	system_prompt: string;
	tools: unknown[];
}
export interface OmniAttachment {
	url: string;
	kind: "photo" | "video";
	filename: string;
	mimeType: string;
}
export interface RelayJob {
	id: string;
	title: string;
	status: string;
	updatedAt: string;
	summary?: string;
}
export type RelayEvent =
	| {
			kind: "ready";
			omni?: OmniConfig;
			model: string;
			thinkingLevel?: string;
			workerModel: { provider: string; modelId: string; thinkingLevel: string };
	  }
	| { kind: "voice_context"; id: string; user?: string; heard?: string }
	| { kind: "voice_pending"; id: string }
	| { kind: "voice_result"; id: string; text: string; error?: boolean; report?: boolean }
	| { kind: "job"; job: RelayJob | null; uncertain: boolean }
	| { kind: "error"; text: string };
