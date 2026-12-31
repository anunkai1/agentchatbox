import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Exercise the actual auto-read gate without booting main.ts's browser application.
const main = readFileSync("src/client/main.ts", "utf8");
const body = main.match(
	/function autoVoiceReply\(entryId: string \| undefined\): void \{([\s\S]*?)\n\}/,
)?.[1];
if (!body) throw new Error("autoVoiceReply not found");

function harness() {
	let active = false;
	let omni = false;
	const state = { voiceMode: "reply", sessionId: "previous-relay", compaction: false };
	const speak = vi.fn(() => true);
	const run = new Function(
		"state",
		"isVoiceTestActive",
		"isOmniOpen",
		"beginPendingVoice",
		"sendPromptHook",
		"document",
		`let sessionSwitch = false; let lastAutoVoiced;
		return (entryId) => { ${body} };`,
	)(state, () => active, () => omni, vi.fn(), speak, { visibilityState: "visible" });
	return {
		run,
		speak,
		setOmni: (value: boolean) => {
			omni = value;
		},
		setActive: (value: boolean) => {
			active = value;
		},
	};
}

describe("Relay and V+ playback ownership", () => {
	it("suppresses V+ while voice owns playback, preventing double speech", () => {
		const h = harness();
		h.setActive(true);
		h.run("first-entry");
		expect(h.speak).not.toHaveBeenCalled();
	});
	it("does not feed the originating chat's V+ playback into Omni", () => {
		const h = harness();
		h.setOmni(true);
		h.run("first-entry");
		expect(h.speak).not.toHaveBeenCalled();
		h.setOmni(false);
		h.run("first-entry");
		expect(h.speak).toHaveBeenCalledExactlyOnceWith("/voice-last long --entry first-entry");
	});
	it("restores V+ after voice ends, without consuming the suppressed entry ID", () => {
		const h = harness();
		h.setActive(true);
		h.run("first-entry");
		h.setActive(false);
		h.run("first-entry");
		h.run("first-entry");
		expect(h.speak).toHaveBeenCalledExactlyOnceWith("/voice-last long --entry first-entry");
	});
	it("does not suppress a reopened historical Relay session", () => {
		const h = harness();
		h.run("second-entry");
		expect(h.speak).toHaveBeenCalledExactlyOnceWith("/voice-last long --entry second-entry");
	});
	it("ties playback ownership to ending/disposal, not the persistent display set", () => {
		const voice = readFileSync("src/client/voice-test.ts", "utf8");
		expect(voice).toMatch(/opened = true;\s*voiceActive = true;/);
		expect(voice).toMatch(
			/const end = \(\) => \{\s*if \(ending\) return;\s*ending = true;\s*voiceActive = false;/,
		);
		expect(voice).toMatch(/dismissed = true;\s*opened = false;/);
		expect(body).not.toContain("relaySessions");
		expect(main).toContain("relaySessions.has(state.sessionId)");
	});
});
