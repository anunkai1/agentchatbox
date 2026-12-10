/**
 * Client-side service registry — a tiny leaf module that breaks the
 * render↔main / render↔voice import cycle.
 *
 * `render.ts` needs to send prompts and request a voice reply / speak —
 * capabilities owned by `main.ts` and `voice.ts`. But `voice.ts` imports
 * `render.ts` statically (for appendError/refreshStatus), so
 * `render.ts` importing either back would form a cycle. Previously this
 * was papered over with ~`import("./main.js").then(...)` /
 * `import("./voice.js").then(...)` dynamic imports.
 *
 * Instead, `main.ts` registers concrete implementations into this object
 * at boot, and `render.ts` calls through `services` (optional-chained, so
 * it's a harmless no-op before boot wires it up — matching the prior
 * hook behavior).
 */

export type RelayChatCommand =
	| { type: "prompt"; text: string }
	| { type: "abort" }
	| { type: "getCapabilities" };

export interface RelayChatBinding {
	send(message: RelayChatCommand): boolean;
	isOpen(): boolean;
	/** Detach controls only; the normal chat and Pi work stay connected. */
	close(): void;
}

export interface ClientServices {
	/** Open a Relay thread on the normal chat connection, without cancelling the old thread. */
	openRelayChat(options: {
		sessionId: string | null;
		onMessage(message: Record<string, unknown>): void;
		onDisconnect(): void;
	}): RelayChatBinding;
	/** Send a slash command / prompt with no local echo (voice-reply / worker actions). */
	sendSlashCommand(text: string): boolean;
	/** Send the composer's contents exactly as pressing Enter would (voice-mode auto-send). */
	submitComposer(): void;
	/** Send a normal user prompt from an inline response action. */
	sendPrompt(text: string): boolean;
	/** Copy text using the browser clipboard with the app fallback. */
	copyText(text: string): Promise<boolean>;
	/** Copy the current session's shareable URL. */
	copyShareLink(): void;
	/** Toggle speak/stop for a spoken-variant button on an assistant message. */
	toggleSpeak(text: string, src: unknown): void;
}

/** Populated by `setServices()` at boot; empty beforehand. */
export const services: Partial<ClientServices> = {};

/** Wire the concrete implementations (called once from main.ts boot). */
export function setServices(s: ClientServices): void {
	Object.assign(services, s);
}
