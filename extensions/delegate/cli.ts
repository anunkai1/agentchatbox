/**
 * Delegation for Claude Code, which cannot call pi tools. claude-delegate runs
 * Claude Code with this chat's ids in its environment (ACB_CHAT_ID,
 * ACB_CHAT_MODEL, ACB_CHAT_THINKING, ACB_CLAUDE_MODE) next to ACB's internal
 * token, so these commands act for the chat exactly like the pi tools do.
 *
 * Run with `node cli.mjs …`: the launcher loads TypeScript through local tsx.
 */
import { readFileSync } from "node:fs";
import { readModelThinking } from "../../src/server/model-thinking.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "../../src/shared/thinking.ts";
import { DELEGATION_MODES, parseDelegationMode } from "../claude-delegate/lib.ts";
import { defaultRouting, retryQuotaFailure, startRoutedWorker, usageReport } from "./dispatch.ts";
import {
	AcbSessions,
	BRIEF_GUIDANCE,
	chatLink,
	cwdGuidance,
	DELEGATE_CLI_PATH,
	DISPATCH_GUIDANCE,
	formatStatusList,
	listDelegations,
	type ModelChoice,
	messageWorker,
	workerLabel,
} from "./lib.ts";
import { TASK_SIZES } from "./routing.ts";

const CLI = `node ${DELEGATE_CLI_PATH}`;
const CLAUDE_MODES = DELEGATION_MODES.join("|");
const THINKING_LIST = THINKING_LEVELS.join("|");

const HELP = `Delegate work to worker chats (ordinary ACB chats that report back here).

  ${CLI} start --title "<short title>" --cwd <folder> [--model ${CLAUDE_MODES}|<provider/model>] [--thinking ${THINKING_LIST}] [--size ${TASK_SIZES.join("|")}] < brief
  ${CLI} message <worker id> < message
  ${CLI} status [words]
  ${CLI} usage                 plan allowances, the coordinator's own allowance and running workers (read-only)
  ${CLI} retry <worker id>     re-run one worker that failed on a quota/balance refusal, once, through routing

start: without --model, plan allowances are checked first (see usage): in /cc chats the Claude Code route must have allowance, otherwise ACB's default model is kept while it has allowance, else a model with adequate allowance in both windows is chosen and reported. If none has enough, nothing starts. A named --model is honoured or refused, never replaced. --size says how big the task is (default medium). --thinking sets a Pi worker's thinking level (Claude Code workers use their saved per-model effort).
--${cwdGuidance()}
After starting, give the owner the link and end your turn: a one-line summary with a link back to the worker arrives here when it finishes.

${DISPATCH_GUIDANCE.join("\n").replaceAll("delegate_status", "status").replaceAll("delegate_message", "message")}

Brief: ${BRIEF_GUIDANCE}`;

function env(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set: this only works inside an ACB chat`);
	return value;
}

function chatModel(): ModelChoice {
	const [provider, ...rest] = env("ACB_CHAT_MODEL").split("/");
	return {
		provider,
		modelId: rest.join("/"),
		thinkingLevel: process.env.ACB_CHAT_THINKING ?? "medium",
	};
}

function option(args: string[], name: string): string | undefined {
	const at = args.indexOf(name);
	return at >= 0 ? args[at + 1] : undefined;
}

function parseThinking(raw: string): ThinkingLevel | undefined {
	const value = raw.trim().toLowerCase();
	return THINKING_LEVELS.find((level) => level === value);
}

async function main(args: string[]): Promise<string> {
	const acb = new AcbSessions();
	switch (args[0]) {
		case "start": {
			const title = option(args, "--title");
			const cwd = option(args, "--cwd");
			const task = readFileSync(0, "utf8").trim();
			if (!title || !cwd || !task) throw new Error(`usage: ${CLI} start --title … --cwd … < brief`);
			const model = option(args, "--model");
			const requestedClaude = model ? parseDelegationMode(model) : undefined;
			if (
				args.includes("--model") &&
				(!model || (!requestedClaude && !/^[^/\s]+\/[^/\s](?:\S*[^/\s])?$/u.test(model)))
			) {
				throw new Error(`--model must be ${CLAUDE_MODES} or provider/model (no default fallback)`);
			}
			const thinkingArg = option(args, "--thinking");
			const thinking = thinkingArg ? parseThinking(thinkingArg) : undefined;
			if (args.includes("--thinking") && !thinking) {
				throw new Error(`--thinking must be one of: ${THINKING_LIST}`);
			}
			const parentModel = chatModel();
			const claude = model ? requestedClaude : process.env.ACB_CLAUDE_MODE || undefined;
			if (claude && thinking) {
				throw new Error(
					"--thinking only applies to Pi models (provider/model); Claude Code workers use their saved per-model effort",
				);
			}
			const sizeArg = option(args, "--size");
			const size = TASK_SIZES.find((entry) => entry === sizeArg);
			if (args.includes("--size") && !size) {
				throw new Error(`--size must be one of: ${TASK_SIZES.join(", ")}`);
			}
			const [provider, ...rest] = (model && !claude ? model : "").split("/");
			const modelId = rest.join("/");
			const explicitModel: ModelChoice | undefined =
				provider && modelId
					? {
							provider,
							modelId,
							thinkingLevel:
								thinking ?? readModelThinking(provider, modelId) ?? parentModel.thinkingLevel,
						}
					: undefined;
			const outcome = await startRoutedWorker(acb, defaultRouting(), {
				title,
				task,
				cwd,
				parentSessionId: env("ACB_CHAT_ID"),
				parentModel,
				explicit: claude ? { claude } : explicitModel ? { model: explicitModel } : undefined,
				defaultModel: (await acb.defaultModel()) ?? parentModel,
				thinking: !claude && !explicitModel ? thinking : undefined,
				size,
			});
			const { record } = outcome;
			if (!record) throw new Error(outcome.text);
			return `Worker started: ${chatLink(record.title, record.id)} in ${record.cwd} (${workerLabel(record)}). Worker id: ${record.id}\n${outcome.text}`;
		}
		case "message": {
			const message = readFileSync(0, "utf8").trim();
			if (!args[1] || !message) throw new Error(`usage: ${CLI} message <worker id> < message`);
			const record = await messageWorker(acb, args[1], message);
			return `Sent to ${chatLink(record.title, record.id)}.`;
		}
		case "status": {
			const query = args.slice(1).join(" ");
			const records = listDelegations(10, undefined, query ? { query } : {});
			return `${formatStatusList(records)}\n\n${records.map((r) => `${r.id}  ${r.title}`).join("\n")}`;
		}
		case "usage": {
			const now = Date.now() / 1000;
			return JSON.stringify(usageReport(await defaultRouting().snapshot(), now), null, 2);
		}
		case "retry": {
			if (!args[1]) throw new Error(`usage: ${CLI} retry <worker id>`);
			const outcome = await retryQuotaFailure(
				acb,
				defaultRouting(),
				args[1],
				(await acb.defaultModel()) ?? chatModel(),
			);
			if (!outcome.record) throw new Error(outcome.text);
			return `Re-run started: ${chatLink(outcome.record.title, outcome.record.id)}. Worker id: ${outcome.record.id}\n${outcome.text}`;
		}
		default:
			return HELP;
	}
}

main(process.argv.slice(2)).then(
	(out) => console.log(out),
	(error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	},
);
