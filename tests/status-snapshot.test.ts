import { describe, expect, it } from "vitest";
import { buildStatusSnapshot } from "../src/server/session-registry.js";
import { EXTERNAL_RUNNER_STATE_KEY } from "../src/shared/external-runner.js";

describe("Shed lifecycle projection", () => {
	it("exposes ready transport state without pending sessions", () => {
		const completed = {
			reason: "threshold" as const,
			tokensBefore: 120_000,
			estimatedTokensAfter: 7_000,
			completedAt: 1234,
		};
		const activeExternalRunner = JSON.stringify({
			runner: "Claude Code",
			active: "opus",
			activeLabel: "Opus · high",
			defaultLabel: "Opus · high",
			effort: "high",
			progress: "Opus · working · 5s",
			models: [],
			selectCommand: "/cc on",
			exitCommand: "/cc off",
			effortCommand: "/claude effort",
			effortLevels: ["low", "medium", "high", "xhigh", "max"],
			defaultCommand: "/cc default",
			stopCommand: "/cc stop",
		});
		const entries = new Map([
			[
				"ready-session",
				{
					ready: true,
					init: {
						provider: "local",
						modelId: "qwen",
						thinkingLevel: "high" as const,
						cwd: "/srv/project",
					},
					busy: true,
					streaming: true,
					compaction: { reason: "overflow" as const, startedAt: 1000 },
					lastCompaction: completed,
					statusFrames: new Map<string, Record<string, unknown>>(),
				},
			],
			[
				"claude-session",
				{
					ready: true,
					init: { provider: "venice", modelId: "deepseek", thinkingLevel: "off" as const },
					busy: false,
					streaming: false,
					compaction: null,
					lastCompaction: null,
					statusFrames: new Map<string, Record<string, unknown>>([
						[EXTERNAL_RUNNER_STATE_KEY, { statusText: activeExternalRunner }],
					]),
				},
			],
			[
				"pending-session",
				{
					ready: false,
					init: { provider: "venice", modelId: "pending", thinkingLevel: "off" as const },
					busy: false,
					streaming: false,
					compaction: null,
					lastCompaction: null,
					statusFrames: new Map<string, Record<string, unknown>>(),
				},
			],
		]);

		expect(buildStatusSnapshot(entries)).toEqual([
			{
				sessionId: "ready-session",
				cwd: "/srv/project",
				provider: "local",
				modelId: "qwen",
				busy: true,
				streaming: true,
				compaction: { reason: "overflow", startedAt: 1000 },
				lastCompaction: completed,
				claude: false,
			},
			{
				sessionId: "claude-session",
				cwd: undefined,
				provider: "venice",
				modelId: "deepseek",
				busy: false,
				streaming: false,
				compaction: null,
				lastCompaction: null,
				claude: true,
			},
		]);
	});
});
