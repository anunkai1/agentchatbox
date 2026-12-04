/** Stable error codes for the private session transport and its recovery clients. */
export type SessionTransportCode =
	| "session_live"
	| "session_active"
	| "session_stopped"
	| "session_missing"
	| "receipt_uncertain";

export class SessionTransportError extends Error {
	constructor(
		readonly code: SessionTransportCode,
		message: string,
	) {
		super(message);
	}
}

export function sessionTransportCode(error: unknown): SessionTransportCode | undefined {
	if (!error || typeof error !== "object" || !("code" in error)) return;
	const code = error.code;
	if (
		code === "session_live" ||
		code === "session_active" ||
		code === "session_stopped" ||
		code === "session_missing" ||
		code === "receipt_uncertain"
	)
		return code;
}
