import { describe, expect, it } from "vitest";
import { pendingReplyText, voiceableReplyStamp } from "../src/client/voice-pending.js";

describe("pendingReplyText", () => {
	it("plays the variant the pending request asked for", () => {
		expect(
			pendingReplyText({ variant: "medium", entryId: "a" }, { medium: " spoken ", entryId: "a" }),
		).toBe("spoken");
	});

	it("stays silent when nothing is pending (cancelled, or voice mode off)", () => {
		expect(
			pendingReplyText({ variant: null, entryId: null }, { long: "words", entryId: "a" }),
		).toBeNull();
	});

	it("ignores a reply carrying a different variant", () => {
		expect(
			pendingReplyText({ variant: "short", entryId: "a" }, { long: "words", entryId: "a" }),
		).toBeNull();
		expect(
			pendingReplyText({ variant: "short", entryId: "a" }, { short: "  ", entryId: "a" }),
		).toBeNull();
	});

	it("never autoplays a variant for a different entry or a legacy unaddressed result", () => {
		const pending = { variant: "long", entryId: "a" } as const;
		expect(pendingReplyText(pending, { long: "different answer", entryId: "b" })).toBeNull();
		expect(pendingReplyText(pending, { long: "legacy" })).toBeNull();
	});
});

describe("voiceableReplyStamp", () => {
	const reply = (extra: object = {}) => ({
		role: "assistant",
		timestamp: 42,
		content: [{ type: "text", text: "hello" }],
		...extra,
	});

	it("returns the last assistant reply's timestamp", () => {
		expect(voiceableReplyStamp([{ role: "user" }, reply()])).toBe(42);
	});

	it("returns null for errored, aborted or text-less replies", () => {
		expect(voiceableReplyStamp([reply({ stopReason: "error" })])).toBeNull();
		expect(voiceableReplyStamp([reply({ stopReason: "aborted" })])).toBeNull();
		expect(voiceableReplyStamp([reply({ content: [{ type: "text", text: "  " }] })])).toBeNull();
		expect(voiceableReplyStamp("nope")).toBeNull();
	});
});
