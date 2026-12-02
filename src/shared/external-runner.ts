/**
 * Shared contract between an external-runner Pi extension (such as
 * `claude-delegate`) and AgentChatBox's server/browser UI.
 *
 * Steady-state configuration and live run progress travel under one status key
 * (`EXTERNAL_RUNNER_STATE_KEY`), while ephemeral live trace steps travel under
 * `EXTERNAL_RUNNER_ACTIVITY_KEY`. Extensions that change Pi's active model via
 * `pi.setModel()` emit `MODEL_SYNC_STATUS_KEY` so the session registry refreshes
 * `get_state` without polling on every unrelated status frame.
 */

export const EXTERNAL_RUNNER_STATE_KEY = "external-runner";
export const EXTERNAL_RUNNER_ACTIVITY_KEY = "external-runner:activity";
export const MODEL_SYNC_STATUS_KEY = "model-sync";

export interface ExternalRunnerModel {
	id: string;
	label: string;
	note?: string;
}

export interface ExternalRunnerState {
	/** Display group / runner name, e.g. "Claude Code". */
	runner: string;
	/** Active sticky model id (null when this chat uses native Pi). */
	active: string | null;
	/** Display label for the active sticky model (null when inactive). */
	activeLabel: string | null;
	/** Default runner model label (used when not sticky). */
	defaultLabel: string;
	/** Current effort/thinking label when active (null when inactive). */
	effort: string | null;
	/** Effort levels the runner accepts after `effortCommand`. */
	effortLevels: string[];
	/** Model id new chats should switch to (null = new chats stay on Pi). */
	newChatDefault: string | null;
	/** Live heartbeat text while a run is in flight (null when idle). */
	progress: string | null;
	/** Selectable models published by this runner. */
	models: ExternalRunnerModel[];
	/** Slash command prefix to activate a model (e.g. "/cc on"). */
	selectCommand: string;
	/** Slash command prefix to exit back to a Pi model (e.g. "/cc off"). */
	exitCommand: string;
	/** Slash command to open the runner's effort picker (e.g. "/claude effort"). */
	effortCommand: string;
	/** Slash command to stop an active run (e.g. "/cc stop"). */
	stopCommand: string;
	/** Slash command prefix to set (`<id>`) or clear (`off`) the new-chat default. */
	defaultCommand: string;
}

export type ExternalRunnerActivity =
	| { t: "thinking"; text: string }
	| { t: "tool"; id: string; name: string; args?: Record<string, unknown> }
	| { t: "tool_end"; id: string; name?: string; text?: string; isError?: boolean; saved?: number };

function isSlashCommand(value: unknown): value is string {
	return typeof value === "string" && /^\/[a-z0-9_-]+(?:\s+[a-z0-9_-]+)*$/i.test(value);
}

export function parseExternalRunnerState(raw: unknown): ExternalRunnerState | null {
	if (typeof raw !== "string" || !raw) return null;
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object") return null;
		if (
			typeof parsed.runner !== "string" ||
			!parsed.runner ||
			typeof parsed.defaultLabel !== "string" ||
			!Array.isArray(parsed.models) ||
			!isSlashCommand(parsed.selectCommand) ||
			!isSlashCommand(parsed.exitCommand) ||
			!isSlashCommand(parsed.effortCommand) ||
			!isSlashCommand(parsed.stopCommand) ||
			!isSlashCommand(parsed.defaultCommand)
		) {
			return null;
		}
		const models: ExternalRunnerModel[] = [];
		for (const item of parsed.models) {
			if (
				item &&
				typeof item === "object" &&
				typeof (item as Record<string, unknown>).id === "string" &&
				/^[a-z0-9_-]+$/i.test((item as Record<string, unknown>).id as string) &&
				typeof (item as Record<string, unknown>).label === "string"
			) {
				const rec = item as Record<string, unknown>;
				models.push({
					id: rec.id as string,
					label: rec.label as string,
					...(typeof rec.note === "string" ? { note: rec.note } : {}),
				});
			}
		}
		return {
			runner: parsed.runner,
			active: typeof parsed.active === "string" && parsed.active ? parsed.active : null,
			activeLabel:
				typeof parsed.activeLabel === "string" && parsed.activeLabel ? parsed.activeLabel : null,
			defaultLabel: parsed.defaultLabel,
			effort: typeof parsed.effort === "string" && parsed.effort ? parsed.effort : null,
			effortLevels: Array.isArray(parsed.effortLevels)
				? parsed.effortLevels.filter(
						(level): level is string => typeof level === "string" && /^[a-z0-9_-]+$/i.test(level),
					)
				: [],
			newChatDefault:
				typeof parsed.newChatDefault === "string" &&
				models.some((model) => model.id === parsed.newChatDefault)
					? parsed.newChatDefault
					: null,
			progress: typeof parsed.progress === "string" && parsed.progress ? parsed.progress : null,
			models,
			selectCommand: parsed.selectCommand,
			exitCommand: parsed.exitCommand,
			effortCommand: parsed.effortCommand,
			stopCommand: parsed.stopCommand,
			defaultCommand: parsed.defaultCommand,
		};
	} catch {
		return null;
	}
}

export function parseExternalRunnerActivity(raw: unknown): ExternalRunnerActivity | null {
	if (typeof raw !== "string" || !raw) return null;
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object") return null;
		if (parsed.t === "thinking" && typeof parsed.text === "string") {
			return { t: "thinking", text: parsed.text };
		}
		if (parsed.t === "tool" && typeof parsed.id === "string" && typeof parsed.name === "string") {
			return {
				t: "tool",
				id: parsed.id,
				name: parsed.name,
				...(parsed.args && typeof parsed.args === "object"
					? { args: parsed.args as Record<string, unknown> }
					: {}),
			};
		}
		if (parsed.t === "tool_end" && typeof parsed.id === "string") {
			return {
				t: "tool_end",
				id: parsed.id,
				...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
				...(typeof parsed.text === "string" ? { text: parsed.text } : {}),
				...(typeof parsed.isError === "boolean" ? { isError: parsed.isError } : {}),
				...(typeof parsed.saved === "number" ? { saved: parsed.saved } : {}),
			};
		}
		return null;
	} catch {
		return null;
	}
}
