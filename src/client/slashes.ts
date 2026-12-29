/**
 * Slash commands and the modal dialogs that back them.
 *
 *   /model, /think             →  open picker
 *   /clear, /new               →  start a new chat
 *   /sessions, /resume         →  open the sessions list
 *   /copy, /export, /name, ... →  small text operations
 *
 * Each slash handler is a switch case in `handleSlash`. Pickers live as
 * standalone functions so they can be invoked from the header buttons
 * as well as the slash menu.
 */

import type { SessionSummary, ThinkingLevel } from "../shared/protocol.js";
import { THINKING_LEVELS } from "../shared/thinking.js";
import { openChatFind } from "./chat-find.js";
import { copyText } from "./clipboard.js";
import { $, el, escapeHtml, mountModal } from "./dom.js";
import { EYE_OFF_ICON } from "./icons.js";
import { modelKey, readHiddenModels, saveHiddenModels, visibleModels } from "./model-visibility.js";
import { effectiveEnterToSend, savePlaybackSpeed, saveSessionPrefs } from "./prefs.js";
import {
	appendError,
	appendNode,
	autoSize,
	openProjectEditor,
	refreshChatSurface,
	refreshStatus,
	syncDisplayPreferences,
	syncInputWritingAttrs,
	toggleCapabilitiesPopover,
} from "./render.js";
import { services } from "./services.js";
import {
	activeChatModelLabel,
	defaultModelForNewChats,
	externalRunner,
	GLOBAL_PROJECT_ID,
	hasLocalAiExtension,
	isActivePiModel,
	isServer4Model,
	localAiModelLabel,
	type ModelOption,
	refreshCurrentModelLabel,
	state,
} from "./state.js";
import { THEME_LABELS, type ThemePreference } from "./theme.js";
import { shareableSessionUrl } from "./url.js";
import { nextVoiceMode, VOICE_MODE_LABELS } from "./voice-mode.js";
import { openRelay, openRelayTrial, openVoiceTest } from "./voice-test.js";

/**
 * Small helper for the slash command's help/session/copy messages.
 * Hoisted here (not at the bottom of the file as it used to be) so
 * forward readers can find the helper when they hit the first
 * call site in `handleSlash`.
 */
function el_pre(text: string): HTMLPreElement {
	const node = document.createElement("pre");
	node.className = "help";
	node.textContent = text;
	return node;
}

export const SLASH_COMMANDS: Record<string, string> = {
	// Core
	compact: "compact the context now (summarize older turns): /compact [instructions]",
	model: "open the model picker",
	models: "show all models & services in use (display-only overview)",
	think: "set a model-supported thinking level: /think off|minimal|low|medium|high|xhigh|max",
	clear: "start a new chat (alias: /new)",
	new: "start a new chat (alias: /clear)",
	sessions: "open the sessions list (alias: /resume)",
	resume: "open the sessions list (alias: /sessions)",
	help: "show this help",
	cost: "show session token/cost totals",
	abort: "abort the current run",
	// Session meta
	name: "rename the current session: /name <name>",
	session: "show session info (id, model, thinking, tokens, cost)",
	// Output
	copy: "copy the last assistant message to the clipboard",
	link: "copy a shareable link to this chat (alias: /share)",
	share: "copy a shareable link to this chat (alias: /link)",
	export: "download the current session as an HTML file",
	// Reference
	hotkeys: "show keyboard shortcuts",
	changelog: "show recent commits to this repo",
	// Misc
	reload: "reload the page (re-pick up any server-side changes)",
	quit: "close the tab",
	// Transport-only alias. pi's acb-workflows input handler owns behavior.
	websearch: "search the web and summarise: /websearch <query>",
	project: "start a new chat in a project: /project <name|id>",
	voicetest: "open the isolated tool-free ZONOS3-Mini conversation test",
	relaytrial: "trial A: isolated streaming Pi voice with ZONOS3-Mini",
	relay: "open the resumable Relay voice coordinator with ZONOS3-Mini: /relay [new]",
};

interface CommandPaletteEntry {
	name: string;
	description: string;
	category: string;
	order: number;
}

const COMMAND_CATEGORIES = ["Core", "Sessions", "Tools", "Output", "Reference", "Extensions"];
let commandPalette: HTMLElement | null = null;
let commandPaletteInput: HTMLTextAreaElement | null = null;
let commandPaletteOutsideClick: ((event: PointerEvent) => void) | null = null;
let commandPaletteEntries: CommandPaletteEntry[] = [];
let commandPaletteFiltered: CommandPaletteEntry[] = [];
let commandPaletteSelected = 0;

function commandCategory(name: string): string {
	if (["model", "models", "think", "abort"].includes(name)) return "Core";
	if (["clear", "new", "sessions", "resume", "name", "session", "project"].includes(name))
		return "Sessions";
	if (name === "websearch") return "Tools";
	if (["copy", "link", "share", "export"].includes(name)) return "Output";
	return "Reference";
}

export function getCommandPaletteEntries(): CommandPaletteEntry[] {
	const entries: CommandPaletteEntry[] = Object.entries(SLASH_COMMANDS).map(
		([name, description], order) => ({
			name,
			description,
			category: commandCategory(name),
			order,
		}),
	);
	const names = new Set(entries.map((entry) => entry.name));
	for (const command of state.capabilities ?? []) {
		if (command.source === "skill" || names.has(command.name)) continue;
		// ACB presents the familiar /websearch alias; /research is the
		// collision-free pi command it transports to, not a second UI entry.
		if (command.name === "research" && names.has("websearch")) continue;
		entries.push({
			name: command.name,
			description: command.description || "Extension command",
			category: ["research", "fetch", "codesearch"].includes(command.name) ? "Tools" : "Extensions",
			order: entries.length,
		});
		names.add(command.name);
	}
	return entries.sort((a, b) => {
		const categoryDelta =
			COMMAND_CATEGORIES.indexOf(a.category) - COMMAND_CATEGORIES.indexOf(b.category);
		return categoryDelta || a.order - b.order;
	});
}

function closeCommandPalette(): void {
	if (commandPaletteInput) {
		commandPaletteInput.setAttribute("aria-expanded", "false");
		commandPaletteInput.removeAttribute("aria-controls");
	}
	if (commandPaletteOutsideClick) {
		document.removeEventListener("pointerdown", commandPaletteOutsideClick);
	}
	commandPalette?.remove();
	commandPalette = null;
	commandPaletteInput = null;
	commandPaletteOutsideClick = null;
	commandPaletteFiltered = [];
	commandPaletteSelected = 0;
}

export function closeSlashMenu(): void {
	closeCommandPalette();
}

function refreshCommandPaletteSelection(): void {
	if (!commandPalette) return;
	const rows = commandPalette.querySelectorAll<HTMLElement>("[data-command-index]");
	rows.forEach((row) => {
		const active = Number(row.dataset.commandIndex) === commandPaletteSelected;
		row.classList.toggle("active", active);
		row.setAttribute("aria-selected", String(active));
	});
	rows[commandPaletteSelected]?.scrollIntoView({ block: "nearest" });
}

function chooseCommand(entry: CommandPaletteEntry): void {
	const input = commandPaletteInput;
	if (!input) return;
	const needsArgument = /<[^>]+>/.test(entry.description);
	input.value = `/${entry.name}${needsArgument ? " " : ""}`;
	input.focus();
	input.setSelectionRange(input.value.length, input.value.length);
	input.dispatchEvent(new Event("input", { bubbles: true }));
	closeCommandPalette();
}

function renderCommandPalette(): void {
	const input = commandPaletteInput;
	if (!input) return;
	const raw = input.value.slice(1);
	const query = raw.toLowerCase();
	commandPaletteEntries = getCommandPaletteEntries();
	commandPaletteFiltered = commandPaletteEntries.filter(
		(entry) =>
			!query ||
			entry.name.toLowerCase().includes(query) ||
			entry.description.toLowerCase().includes(query),
	);
	commandPaletteSelected = Math.min(
		commandPaletteSelected,
		Math.max(0, commandPaletteFiltered.length - 1),
	);

	if (!commandPalette) {
		const composer = document.getElementById("composer");
		if (!composer) return;
		commandPalette = el("div", {
			class: "command-palette",
			id: "command-palette",
			role: "listbox",
			"aria-label": "Slash commands",
		});
		composer.append(commandPalette);
		input.setAttribute("aria-expanded", "true");
		input.setAttribute("aria-controls", "command-palette");
		commandPaletteOutsideClick = (event: PointerEvent) => {
			const target = event.target as Node | null;
			if (target && !commandPalette?.contains(target) && target !== commandPaletteInput) {
				closeCommandPalette();
			}
		};
		document.addEventListener("pointerdown", commandPaletteOutsideClick);
	}

	const palette = commandPalette;
	if (!palette) return;
	palette.replaceChildren();
	if (commandPaletteFiltered.length === 0) {
		palette.append(el("div", { class: "command-palette-empty" }, "No matching commands"));
		return;
	}

	let lastCategory = "";
	commandPaletteFiltered.forEach((entry, index) => {
		if (entry.category !== lastCategory) {
			lastCategory = entry.category;
			palette.append(el("div", { class: "command-palette-category" }, entry.category));
		}
		const row = el("button", {
			class: `command-palette-item${index === commandPaletteSelected ? " active" : ""}`,
			type: "button",
			role: "option",
			"aria-selected": String(index === commandPaletteSelected),
		});
		row.dataset.commandIndex = String(index);
		row.append(
			el("span", { class: "command-palette-name" }, `/${entry.name}`),
			el("span", { class: "command-palette-description" }, entry.description),
		);
		row.addEventListener("mouseenter", () => {
			commandPaletteSelected = index;
			refreshCommandPaletteSelection();
		});
		row.addEventListener("click", () => chooseCommand(entry));
		palette.append(row);
	});
}

export function handleSlashMenuKeydown(event: KeyboardEvent): boolean {
	if (!commandPalette || commandPaletteInput !== event.currentTarget) return false;
	if (event.key === "Escape") {
		event.preventDefault();
		closeCommandPalette();
		return true;
	}
	if (event.key === "ArrowDown" || event.key === "ArrowUp") {
		event.preventDefault();
		if (commandPaletteFiltered.length === 0) return true;
		const direction = event.key === "ArrowDown" ? 1 : -1;
		commandPaletteSelected =
			(commandPaletteSelected + direction + commandPaletteFiltered.length) %
			commandPaletteFiltered.length;
		refreshCommandPaletteSelection();
		return true;
	}
	if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
		if (commandPaletteFiltered.length === 0) return false;
		event.preventDefault();
		chooseCommand(commandPaletteFiltered[commandPaletteSelected]);
		return true;
	}
	return false;
}

export function showSlashMenu(): void {
	const input = $<HTMLTextAreaElement>("#input");
	const value = input.value;
	// Arguments belong in the composer, not in the command picker. Keep the
	// palette open while choosing a command name, then let it disappear once
	// the user types a space and starts entering arguments.
	if (!value.startsWith("/") || /\s/.test(value.slice(1))) {
		closeCommandPalette();
		return;
	}
	if (commandPaletteInput !== input) {
		closeCommandPalette();
		commandPaletteInput = input;
		commandPaletteSelected = 0;
	}
	renderCommandPalette();
}

export function isKnownSlash(s: string): boolean {
	const cmd = s.replace(/^\//, "").split(/\s+/)[0]?.toLowerCase() ?? "";
	return (
		cmd in SLASH_COMMANDS ||
		(state.capabilities ?? []).some(
			(entry) => entry.name.toLowerCase() === cmd && entry.source !== "skill",
		)
	);
}

/**
 * Dependency for slash commands that need to ask the server to switch
 * model/thinking. main.ts wires this at boot.
 */
export interface ChatControls {
	setModel(modelId: string, provider: string): void;
	switchClaudeRoute(command: string): boolean;
	setThinking(level: ThinkingLevel): void;
	abort(): void;
	/** Compact the context now (pi aborts any in-flight run first). */
	compact(customInstructions?: string): void;
	/** Start a new session in a project (defaults to Global when omitted). */
	newSession(projectId?: string): void;
	resumeSession(sessionId: string): void;
	listSessions(): void;
	renameSession(name: string): void;
	/**
	 * Update a project's metadata/defaults. Used by the model picker's
	 * star button to set (or clear) the Global project's default model
	 * for new chats. Mirrors chatClient.updateProject — pure transport.
	 */
	updateProject(input: {
		id: string;
		defaultModelId?: string | null;
		defaultProvider?: string | null;
		defaultThinkingLevel?: ThinkingLevel | null;
	}): void;
}
let chatControls: ChatControls | null = null;
export function setChatControls(c: ChatControls): void {
	chatControls = c;
}

/**
 * Reset the renderer cache + cost counters after a different session becomes
 * ready. Until then the previous view and its draft remain intact.
 */
function resetChatState(): void {
	state.title = "New chat";
	state.messages = [];
	state.history = [];
	state.historyIdx = null;
	state.uploadedImages.clear();
	state.uploadedFiles.clear();
	state.costTotal = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	state.contextUsage = null;
	state.contextWarned = false;
	const input = document.querySelector<HTMLTextAreaElement>("#input");
	if (input) {
		input.value = "";
		syncInputWritingAttrs(input);
		autoSize();
	}
	closeSlashMenu();
	refreshChatSurface();
}

/** Main resets the view only after the replacement session is ready. */
export { resetChatState };

export function handleSlash(arg: string): void {
	// `arg` is the slash body with the leading "/" already stripped (for
	// input-based invocations) OR a bare command name (for header-button
	// invocations like handleSlash("clear")).
	const parts = (arg || "").split(/\s+/);
	const cmd = (parts[0] || "").toLowerCase();
	const rest = parts.slice(1).join(" ");

	switch (cmd) {
		case "model":
			openModelPicker();
			break;
		case "relay": {
			const tokens = rest.trim().toLowerCase().split(/\s+/).filter(Boolean);
			const newIndex = tokens.indexOf("new");
			const forceNew = newIndex !== -1;
			if (forceNew) tokens.splice(newIndex, 1);
			if (
				tokens.length > 1 ||
				tokens.some((t) => !["zonos3", "zonos", "zonos3-mini"].includes(t))
			) {
				appendError(
					"Relay only uses ZONOS3-Mini. Use /relay to resume or /relay new to start fresh.",
				);
				return;
			}
			openRelay(forceNew);
			return;
		}
		case "relaytrial":
		case "voicetest": {
			const engine = rest.trim().toLowerCase();
			if (engine && !["zonos3", "zonos", "zonos3-mini"].includes(engine)) {
				appendError(`/${cmd} only uses ZONOS3-Mini. Use /${cmd} without an engine argument.`);
				return;
			}
			// UI only: the separate Pi session owns all conversation/model behaviour.
			if (cmd === "relaytrial") openRelayTrial();
			else openVoiceTest();
			return;
		}
		case "models":
			openModelsPanel();
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		case "websearch":
			// Preserve the friendly legacy alias, but route it to the collision-free
			// /research command. The acb-workflows pi extension owns validation,
			// prompt construction, and delivery.
			services.sendSlashCommand?.(`/research${rest ? ` ${rest}` : ""}`);
			break;
		case "think": {
			if (externalRunner()?.active) {
				openThinkPicker();
				break;
			}
			const requested = (THINKING_LEVELS as readonly string[]).includes(rest)
				? (rest as ThinkingLevel)
				: null;
			if (requested && currentModelThinkingLevels().includes(requested) && chatControls) {
				chatControls.setThinking(requested);
				state.currentThinking = requested;
				$<HTMLTextAreaElement>("#input").value = "";
				refreshStatus();
			} else {
				openThinkPicker();
			}
			break;
		}
		case "clear":
			if (confirm("Start a new chat? Current conversation will be saved.")) {
				// Server-side: `pi` already auto-saves on every event, so
				// there's no local "save the prior session" step. We just
				// ask the server to start a new one (in Global by default).
				chatControls?.newSession();
			}
			break;
		case "sessions":
			$<HTMLTextAreaElement>("#input").value = "";
			void openSessionsDialog();
			break;
		case "help":
			appendNode(
				el_pre(
					"Slash commands:\n" +
						getCommandPaletteEntries()
							.map(({ name, description }) => `  /${name.padEnd(8)} ${description}`)
							.join("\n"),
				),
			);
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		case "cost": {
			const c = state.costTotal;
			appendNode(
				el_pre(
					`Session totals:\n  in:  ${c.input.toLocaleString()} tok\n  out: ${c.output.toLocaleString()} tok\n  cache read: ${c.cacheRead.toLocaleString()} tok\n  cache write: ${c.cacheWrite.toLocaleString()} tok\n  cost: $${c.cost.toFixed(6)}`,
				),
			);
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		case "abort":
			chatControls?.abort();
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		case "compact": {
			// Manual compaction through pi's native `compact` RPC — the
			// status bar shows "Saving chat summary" while it runs, and a
			// before→after chip lands in the scrollback on compaction_end.
			chatControls?.compact(rest.trim() || undefined);
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		// --- New commands: aliases first, then actions. ---
		case "new":
			// Alias for /clear.
			handleSlash("clear");
			return;
		case "project": {
			// Start a new chat in a named project. Matches by id first, then
			// by case-insensitive name. No arg opens the project editor.
			const q = rest.trim().toLowerCase();
			if (!q) {
				openProjectEditor();
				$<HTMLTextAreaElement>("#input").value = "";
				return;
			}
			const match =
				state.projects.find((p) => p.id === rest.trim()) ??
				state.projects.find((p) => p.name.toLowerCase() === q);
			if (!match) {
				appendError(
					`No project named "${rest.trim()}". Projects: ${
						state.projects.map((p) => p.name).join(", ") || "(none yet)"
					}`,
				);
			} else if (confirm(`Start a new chat in "${match.name}"?`)) {
				chatControls?.newSession(match.id);
			}
			$<HTMLTextAreaElement>("#input").value = "";
			return;
		}
		case "resume":
			// If a session id is provided (e.g. from the sidebar), resume
			// that session directly. Otherwise open the sessions picker.
			if (rest.trim()) {
				chatControls?.resumeSession(rest.trim());
			} else {
				handleSlash("sessions");
			}
			return;
		case "name": {
			const newName = rest.trim();
			if (!newName) {
				appendError("usage: /name <name>");
			} else {
				state.title = newName.slice(0, 60);
				$<HTMLSpanElement>("#title").textContent = state.title;
				chatControls?.renameSession(newName.slice(0, 60));
			}
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		case "session": {
			const c = state.costTotal;
			const link = shareableSessionUrl(state.sessionId);
			const info =
				`Session info:\n` +
				`  title:     ${state.title}\n` +
				`  id:        ${state.sessionId ?? "(none)"}\n` +
				`  model:     ${state.currentModelId ?? "(unknown)"}\n` +
				`  provider:  ${state.currentProvider ?? "(unknown)"}\n` +
				`  thinking:  ${state.currentThinking}\n` +
				`  messages:  ${state.messages.length}\n` +
				`  in:        ${c.input.toLocaleString()} tok\n` +
				`  out:       ${c.output.toLocaleString()} tok\n` +
				`  cache r/w: ${c.cacheRead.toLocaleString()} / ${c.cacheWrite.toLocaleString()} tok\n` +
				`  cost:      $${c.cost.toFixed(6)}` +
				(link ? `\n  link:      ${link}` : "");
			appendNode(el_pre(info));
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		case "copy": {
			for (let i = state.messages.length - 1; i >= 0; i--) {
				const m = state.messages[i];
				if (m.kind === "assistant" && m.text.trim()) {
					// Fire-and-forget; copyToClipboard now awaits the
					// clipboard.writeText promise so a permission denial
					// surfaces correctly. We don't block the slash
					// command on it.
					void copyText(m.text).then((ok) => {
						if (ok) appendNode(el_pre("Copied last assistant message to clipboard."));
						else appendError("clipboard access denied");
					});
					break;
				}
			}
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		case "link":
		case "share": {
			const url = shareableSessionUrl(state.sessionId);
			if (!url) {
				appendError("no session yet — send a message first");
			} else {
				void copyText(url).then((ok) => {
					if (ok) appendNode(el_pre(`Copied chat link to clipboard:\n  ${url}`));
					else appendError("clipboard access denied");
				});
			}
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		case "export":
			exportSessionAsHtml();
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		case "hotkeys": {
			const enterDesc = effectiveEnterToSend()
				? "send message (Shift+Enter for newline; configurable in Settings)"
				: "newline in input (⌘/Ctrl+Enter to send; configurable in Settings)";
			const text =
				`Keyboard shortcuts:\n` +
				`  ⌘/Ctrl+K        quick switcher (chats, models, actions, /commands)\n` +
				`  ⌘/Ctrl+B        toggle sidebar\n` +
				`  Esc             stop streaming / close open modal\n` +
				`  Enter           ${enterDesc}\n` +
				`  ⌘/Ctrl+Enter    always send message\n` +
				`  /               open slash menu (in empty input or via / button)\n` +
				`  Alt+↑ / Alt+↓   recall previous / next user message\n` +
				`  /model          switch model\n` +
				`  /think <level>  set thinking level`;
			appendNode(el_pre(text));
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		case "changelog": {
			interface Commit {
				hash: string;
				date: string;
				subject: string;
			}
			interface Changelog {
				commits?: Commit[];
			}
			void fetch("/api/changelog?limit=20")
				.then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
				.then((data: Changelog) => {
					const lines = (data.commits ?? []).map(
						(c) => `  ${c.hash}  ${c.date.slice(0, 10)}  ${c.subject}`,
					);
					appendNode(el_pre(`Recent commits:\n${lines.join("\n") || "  (none)"}`));
				})
				.catch((e) =>
					appendError(`changelog failed: ${e instanceof Error ? e.message : String(e)}`),
				);
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		}
		case "reload":
			location.reload();
			return;
		case "quit":
			try {
				window.close();
			} catch {
				/* ignore */
			}
			$<HTMLTextAreaElement>("#input").value = "";
			break;
		default: {
			// Dynamically loaded extension/prompt commands are owned by pi.
			// ACB only forwards the command; it does not interpret it.
			const dynamic = (state.capabilities ?? []).some(
				(entry) => entry.name.toLowerCase() === cmd && entry.source !== "skill",
			);
			if (dynamic) {
				services.sendSlashCommand?.(`/${arg}`);
				$<HTMLTextAreaElement>("#input").value = "";
			} else {
				// Unknown commands remain ordinary prompts.
				refreshStatus();
			}
			break;
		}
	}
}

interface ModalRefs {
	overlay: HTMLDivElement;
	box: HTMLDivElement;
}
function openModal(title: string, extraClass?: string): ModalRefs {
	const overlay = el("div", { class: "modal-overlay" });
	const box = el("div", { class: "modal-box" });
	if (extraClass) box.classList.add(extraClass);
	box.append(el("h3", { text: title }));
	mountModal(overlay, box, { label: title });
	return { overlay, box };
}

/** Give custom picker rows native-like keyboard activation. */
function makeKeyboardClickable(element: HTMLElement, activate: () => void): void {
	element.tabIndex = 0;
	if (!element.hasAttribute("role")) element.setAttribute("role", "button");
	element.addEventListener("click", activate);
	element.addEventListener("keydown", (event) => {
		if (event.target !== element || (event.key !== "Enter" && event.key !== " ")) return;
		event.preventDefault();
		activate();
	});
}

// ---------------------------------------------------------------------------
// Picker dialogs
// ---------------------------------------------------------------------------
/** The extension owns the options and active state for an external runner. */
function externalRunnerPickerOptions(): {
	group: string | null;
	models: (ModelOption & { note?: string })[];
	active: string | null;
	selectCommand: string | null;
} {
	const runner = externalRunner();
	if (!runner) return { group: null, models: [], active: null, selectCommand: null };
	return {
		group: runner.runner,
		active: runner.active,
		selectCommand: runner.selectCommand,
		models: runner.models.map((model) => ({
			id: model.id,
			provider: runner.runner,
			name: model.label,
			...(model.note ? { note: model.note } : {}),
		})),
	};
}

/** Picker rows for the external runner's models (e.g. Claude Code). */
function runnerModelOptions(): (ModelOption & { note?: string })[] {
	return externalRunnerPickerOptions().models;
}

function isRunnerModel(m: ModelOption): boolean {
	const runner = externalRunner();
	return !!runner && m.provider === runner.runner;
}

/**
 * The default the picker stars: the runner's new-chat model when one is set
 * (new chats switch to it after starting), otherwise the Pi default.
 */
function pickerDefault(): { id: string; provider: string } | null {
	const runner = externalRunner();
	if (runner?.newChatDefault) return { id: runner.newChatDefault, provider: runner.runner };
	return defaultModelForNewChats();
}

function localAiSummary(): string {
	return (
		state.extensionStatusLabels["local-ai-activity"] ??
		state.extensionStatusLabels["local-ai"] ??
		"Checking…"
	);
}

export function refreshLocalAiDisplay(): void {
	for (const node of document.querySelectorAll<HTMLElement>("[data-local-ai-model]")) {
		node.textContent = localAiModelLabel(node.dataset.localAiModel ?? "");
	}
	const summary = document.querySelector("[data-local-ai-summary]");
	if (summary) summary.textContent = localAiSummary();
}

export function refreshVisibleLocalAi(): void {
	if (document.hidden || state.connectionStatus !== "open" || !hasLocalAiExtension()) return;
	if (
		(!externalRunner()?.active && isServer4Model(state.currentProvider)) ||
		document.querySelector("[data-local-ai-model], [data-local-ai-summary]")
	) {
		services.sendSlashCommand?.("/localai report");
	}
}

function modelNameNode(tag: "div" | "span", className: string, model: ModelOption): HTMLElement {
	const local = hasLocalAiExtension() && isServer4Model(model.provider);
	const node = el(tag, { class: className });
	if (local)
		node.append(el("span", { "data-local-ai-model": model.id }, localAiModelLabel(model.id)));
	else node.textContent = model.name ?? model.id;
	return node;
}

export function openModelPicker(): void {
	const runner = externalRunnerPickerOptions();
	const catalogue = new Map(
		[...runner.models, ...state.availableModels].map((m) => [modelKey(m), m]),
	);
	let hidden = readHiddenModels();
	let lastHidden: string | undefined;
	// Pinned models are shortcuts at the top, not replacements for their
	// entries in the complete, alphabetically sorted provider lists.
	const groups = new Map<string, (ModelOption & { note?: string })[]>();
	const pinned = [...runner.models, ...state.availableModels].filter(isPinnedModel);
	if (pinned.length) groups.set("__pinned__", pinned);
	if (runner.group && runner.models.length) groups.set(runner.group, runner.models);
	const isActive = (m: ModelOption) =>
		runner.group !== null && m.provider === runner.group
			? m.id === runner.active
			: isActivePiModel(m);
	for (const m of state.availableModels) {
		const list = groups.get(m.provider) ?? [];
		list.push(m);
		groups.set(m.provider, list);
	}
	for (const [, list] of groups) {
		list.sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id));
	}

	const { overlay, box } = openModal("Choose model", "model-picker-box");

	// Optional filter box: typing here narrows models across ALL
	// providers. When non-empty, every group whose rows survive the
	// filter is force-expanded; otherwise each group respects its
	// collapsed/expanded state (defaulting to collapsed, except the
	// group containing the current model).
	const filterInput = el("input", {
		type: "search",
		class: "model-filter-input",
		placeholder: "Filter models…",
		"aria-label": "Filter models",
		autocomplete: "off",
	}) as HTMLInputElement;
	const status = el("span", { role: "status", "aria-atomic": "true" });
	const undo = el(
		"button",
		{ class: "model-visibility-btn", type: "button", hidden: true },
		"Undo",
	);
	const hiddenSummary = el("summary");
	const hiddenList = el("div");
	const hiddenPanel = el("details", { class: "model-hidden-panel" }, hiddenSummary, hiddenList);
	box.append(
		filterInput,
		el("div", { class: "model-visibility-notice" }, status, undo),
		hiddenPanel,
	);

	// Build one <div class="model-group"> per provider: a clickable
	// header (toggles the rows below it) followed by a rows container.
	// We keep references so the filter handler can show/hide rows and
	// expand/collapse groups.
	type GroupRefs = {
		group: HTMLElement;
		header: HTMLElement;
		title: HTMLElement;
		label: string;
		activeTag: HTMLElement | null;
		rows: HTMLElement;
		all: ModelOption[];
		raw: HTMLElement[];
		expanded?: boolean;
	};
	const groupRefs: GroupRefs[] = [];

	const setExpanded = (g: GroupRefs, expanded: boolean) => {
		g.header.classList.toggle("collapsed", !expanded);
		g.header.setAttribute("aria-expanded", String(expanded));
		g.rows.classList.toggle("hidden", !expanded);
	};

	for (const [provider, models] of groups) {
		const isPinnedGroup = provider === "__pinned__";
		const active = models.find(isActive);
		const label = isPinnedGroup ? "♥ Pinned" : provider;
		const headerLabel = el("span", {
			class: `model-group-title${isPinnedGroup ? " model-group-title-pinned" : ""}`,
		});
		const activeTag = active ? modelNameNode("span", "model-group-active", active) : null;

		const header = el("div", {
			class: "model-group-header",
			role: "button",
			"aria-label": `${isPinnedGroup ? "Pinned" : provider} models`,
		});
		header.append(el("span", { class: "model-group-twisty" }, "▾"));
		header.append(headerLabel);
		if (activeTag) header.append(activeTag);

		const rows = el("div", { class: "model-group-rows" });
		const raw: HTMLElement[] = [];
		// The user's configured default for new chats (from the Global
		// project). A row whose model matches this gets a filled ★ star
		// button + a "default" badge; every other row gets an ☆ that,
		// when clicked, makes THAT model the default (persisted server-side
		// via updateProject, so every new tab picks it up).
		const currentDefault = pickerDefault();
		for (const m of models) {
			const runnerRow = isRunnerModel(m);
			const row = el("div", { class: "model-row" });
			row.dataset.modelId = m.id;
			row.dataset.modelProvider = m.provider;
			const info = el("button", { class: "model-row-info", type: "button" });
			if (isActive(m)) {
				row.classList.add("active");
				info.setAttribute("aria-current", "true");
			}
			const choose = () => {
				if (selectModel(m)) overlay.remove();
			};
			info.addEventListener("click", choose);
			// Preserve clicks in the row's padding without nesting interactive controls.
			row.addEventListener("click", (event) => {
				if (event.target === row) choose();
			});
			const main = modelNameNode("span", "model-name", m);
			if (m.reasoning) {
				main.append(
					el("span", { class: "model-badge", title: "Supports extended thinking" }, "thinking"),
				);
			}
			const isDefault =
				!!currentDefault && currentDefault.id === m.id && currentDefault.provider === m.provider;
			if (isDefault) {
				main.append(
					el(
						"span",
						{ class: "model-badge model-badge-default", title: "Default for new chats" },
						"default",
					),
				);
			}
			info.append(main);
			const subtitle = runnerRow
				? isPinnedGroup
					? m.provider
					: m.note
				: m.id === m.name
					? ""
					: m.id;
			if (subtitle) info.append(el("span", { class: "model-provider" }, subtitle));
			row.append(info);
			rows.append(row);
			raw.push(row);

			// Star button: set / clear the Global default for new chats.
			// stopPropagation so the row click (which switches the live
			// session) doesn't also fire.
			const star = el(
				"button",
				{
					class: `model-default-btn${isDefault ? " is-default" : ""}`,
					type: "button",
					title: isDefault
						? "Default for new chats — click to clear"
						: "Set as default for new chats",
					"aria-label": isDefault
						? `Clear ${m.name ?? m.id} as the default model`
						: `Set ${m.name ?? m.id} as the default model`,
				},
				isDefault ? "★" : "☆",
			);
			star.addEventListener("click", (ev) => {
				ev.stopPropagation();
				toggleDefaultModel(box, m);
			});
			row.append(star);

			// Hearted models are personal quick-pins. They are stored in this
			// browser and shown in their own group at the top of the picker.
			const pinned = isPinnedModel(m);
			const heart = el(
				"button",
				{
					class: `model-pin-btn${pinned ? " is-pinned" : ""}`,
					type: "button",
					title: pinned ? "Unpin model" : "Pin model to the top",
					"aria-label": pinned ? `Unpin ${m.name ?? m.id}` : `Pin ${m.name ?? m.id} to the top`,
				},
				pinned ? "♥" : "♡",
			);
			heart.addEventListener("click", (ev) => {
				ev.stopPropagation();
				togglePinnedModel(box, m);
			});
			const hide = el("button", {
				class: "model-hide-btn",
				type: "button",
				title: "Hide from picker",
				"aria-label": `Hide ${m.name ?? m.id} from picker (${m.provider})`,
				html: EYE_OFF_ICON,
			});
			hide.addEventListener("click", () => hideModel(m));
			row.append(heart, hide);
		}

		const group = el("div", { class: "model-group" });
		group.append(header, rows);
		box.append(group);

		const refs: GroupRefs = {
			group,
			header,
			title: headerLabel,
			label,
			activeTag,
			rows,
			all: models,
			raw,
		};
		groupRefs.push(refs);
		makeKeyboardClickable(header, () => {
			if (filterInput.value.trim()) return;
			refs.expanded = header.classList.contains("collapsed");
			setExpanded(refs, refs.expanded);
		});
	}

	const empty = el("p", { class: "modal-hint" });
	box.append(empty);
	const applyFilter = () => {
		const q = filterInput.value.trim().toLowerCase();
		let anyOffered = false;
		let anyMatch = false;
		for (const g of groupRefs) {
			let offered = 0;
			let matches = 0;
			for (let i = 0; i < g.all.length; i++) {
				const m = g.all[i];
				const row = g.raw[i];
				const shown = !hidden.has(modelKey(m));
				if (shown) offered++;
				if (g.activeTag && isActive(m)) g.activeTag.hidden = !shown;
				const name = (
					row.querySelector("[data-local-ai-model]")?.textContent ??
					m.name ??
					m.id
				).toLowerCase();
				const match =
					shown &&
					(!q ||
						name.includes(q) ||
						m.id.toLowerCase().includes(q) ||
						m.provider.toLowerCase().includes(q));
				row.classList.toggle("hidden", !match);
				if (match) matches++;
			}
			g.title.textContent = `${g.label} · ${offered}`;
			g.group.classList.toggle("hidden", matches === 0);
			setExpanded(g, q ? matches > 0 : (g.expanded ?? Boolean(g.activeTag && !g.activeTag.hidden)));
			anyOffered ||= offered > 0;
			anyMatch ||= matches > 0;
		}
		empty.hidden = anyMatch;
		empty.textContent = !catalogue.size
			? "No models are available right now."
			: !anyOffered
				? "All available models are hidden. Restore them under Hidden models."
				: "No models match your search.";
	};

	function refreshHiddenList(): void {
		hiddenSummary.textContent = `Hidden models (${hidden.size})`;
		hiddenList.replaceChildren(
			el(
				"p",
				{ class: "modal-hint" },
				hidden.size
					? "Hidden in this browser only. Restoring an unavailable model won’t make it available."
					: "Nothing hidden. Use the crossed-out eye next to a model to hide it in this browser.",
			),
		);
		if (!hidden.size) return;
		const list = el("ul", { class: "model-hidden-list", role: "list" });
		for (const [key, entry] of hidden) {
			const model = catalogue.get(key);
			const name = model?.name ?? entry.name ?? entry.id;
			const restore = el(
				"button",
				{
					class: "model-visibility-btn",
					type: "button",
					"aria-label": `Restore ${name} (${entry.provider})`,
				},
				"Restore",
			);
			restore.addEventListener("click", () => {
				const index = [...list.querySelectorAll("button")].indexOf(restore);
				if (restoreModels(key)) {
					const buttons = hiddenList.querySelectorAll<HTMLButtonElement>("li button");
					(buttons[Math.min(index, buttons.length - 1)] ?? hiddenSummary).focus();
				}
			});
			list.append(
				el(
					"li",
					{ class: "model-hidden-row" },
					el(
						"div",
						{},
						el("div", { class: "model-name" }, name),
						el(
							"div",
							{ class: "model-provider" },
							`${entry.provider} · ${entry.id}${model ? "" : " · Unavailable"}`,
						),
					),
					restore,
				),
			);
		}
		hiddenList.append(
			list,
			el("button", {
				class: "model-visibility-btn",
				type: "button",
				text: "Restore all",
				onclick: () => {
					if (restoreModels()) hiddenSummary.focus();
				},
			}),
		);
	}

	function saveVisibility(next: typeof hidden, message: string, undoKey?: string): boolean {
		if (!saveHiddenModels(next)) {
			status.textContent = "Could not save model visibility in this browser.";
			return false;
		}
		hidden = next;
		lastHidden = undoKey;
		undo.hidden = !undoKey;
		status.textContent = message;
		refreshHiddenList();
		applyFilter();
		return true;
	}

	function hideModel(m: ModelOption): void {
		const next = readHiddenModels();
		const { provider, id, name } = m;
		const key = modelKey(m);
		next.set(key, { provider, id, name });
		const d = pickerDefault();
		const isDefault =
			(d && modelKey(d) === key) ||
			state.projects.some((p) => p.defaultProvider === provider && p.defaultModelId === id);
		const message = `${name ?? id} hidden from picker.${isDefault ? " Still used as a default for new chats." : ""}`;
		if (saveVisibility(next, message, key)) undo.focus();
	}

	function restoreModels(key?: string): boolean {
		const next = readHiddenModels();
		const model = key ? (next.get(key) ?? hidden.get(key)) : undefined;
		if (key) next.delete(key);
		else next.clear();
		const message = model
			? `${model.name ?? model.id} is no longer hidden.`
			: "No models are hidden now.";
		return saveVisibility(next, message);
	}

	undo.addEventListener("click", () => {
		if (lastHidden && restoreModels(lastHidden)) filterInput.focus();
	});
	refreshHiddenList();
	applyFilter();
	filterInput.addEventListener("input", applyFilter);
	// Autofocus so you can just start typing.
	setTimeout(() => filterInput.focus(), 0);

	refreshVisibleLocalAi();

	// Footer hint: explains the star affordance + names the current
	// default so the user can see at a glance what new tabs will load.
	box.append(renderDefaultFooter());

	box.append(
		el("button", {
			class: "btn",
			text: "Close",
			onclick: () => overlay.remove(),
		}),
	);
}

/**
 * Update displayed model optimistically so the picker feels instant,
 * while marking the model as "pending" so the server's next `ready`
 * event confirms it (see onReady in boot()).
 */
export function selectModel(m: ModelOption): boolean {
	if (!chatControls) return false;
	const runner = externalRunner();
	if (runner && m.provider === runner.runner) {
		return chatControls.switchClaudeRoute(`${runner.selectCommand} ${m.id}`);
	}
	if (runner?.active) {
		return chatControls.switchClaudeRoute(`${runner.exitCommand} ${m.provider}/${m.id}`);
	}
	state.currentModelId = m.id;
	state.currentProvider = m.provider;
	refreshCurrentModelLabel();
	state.pendingModelSet = m.id;
	chatControls.setModel(m.id, m.provider);
	refreshStatus();
	return true;
}

/**
 * Quick picker for pinned models (opened from the status-bar model button).
 * Falls back to the full model picker when no models are pinned yet, and
 * offers a "Browse models…" action to jump to the full picker.
 */
export function openPinnedModelPicker(): void {
	if (externalRunner()?.active || state.availableModels.length === 0) {
		openModelPicker();
		return;
	}
	const pinned = visibleModels([...runnerModelOptions(), ...state.availableModels])
		.filter(isPinnedModel)
		.sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id));
	if (pinned.length === 0) {
		openModelPicker();
		return;
	}
	const { overlay, box } = openModal("♥ Pinned models", "model-picker-box");
	box.append(
		el("p", {
			class: "modal-hint",
			text: "Quick-pick models you hearted (♥) in the model picker.",
		}),
	);
	const currentDefault = pickerDefault();
	for (const m of pinned) {
		const row = el("div", { class: "model-row" });
		row.dataset.modelId = m.id;
		row.dataset.modelProvider = m.provider;
		const info = el("div", { class: "model-row-info" });
		const main = modelNameNode("div", "model-name", m);
		if (m.reasoning) {
			main.append(
				el("span", { class: "model-badge", title: "Supports extended thinking" }, "thinking"),
			);
		}
		const isDefault =
			!!currentDefault && currentDefault.id === m.id && currentDefault.provider === m.provider;
		if (isDefault) {
			main.append(
				el(
					"span",
					{ class: "model-badge model-badge-default", title: "Default for new chats" },
					"default",
				),
			);
		}
		info.append(main);
		info.append(
			el(
				"div",
				{ class: "model-provider" },
				m.id === m.name ? m.provider : `${m.provider} · ${m.id}`,
			),
		);
		row.append(info);
		if (isActivePiModel(m)) row.classList.add("active");
		makeKeyboardClickable(row, () => {
			if (selectModel(m)) overlay.remove();
		});
		box.append(row);
	}
	const actions = el("div", { class: "dialog-actions" });
	actions.append(
		el("button", {
			class: "btn",
			type: "button",
			text: "Browse models…",
			onclick: () => {
				overlay.remove();
				openModelPicker();
			},
		}),
		el("button", {
			class: "btn",
			type: "button",
			text: "Close",
			onclick: () => overlay.remove(),
		}),
	);
	box.append(actions);
	refreshVisibleLocalAi();
}

/**
 * Toggle the Global project's default model for new chats. Setting a
 * new default persists `defaultModelId`/`defaultProvider` (plus the
 * current thinking level) server-side via updateProject, so every
 * brand-new tab picks it up at spawn time (see resolveInitDefaults in
 * chat.ts). Clicking the star on the already-default model CLEARS the
 * default (new tabs then fall back to the first available model).
 *
 * We optimistically mutate `state.projects` so the picker updates
 * instantly, then refresh every row's star + badge to match. The
 * server's authoritative projects rebroadcast lands later and matches.
 */
function toggleDefaultModel(box: HTMLElement, m: ModelOption): void {
	const cur = pickerDefault();
	const clearing = !!cur && cur.id === m.id && cur.provider === m.provider;
	const runner = externalRunner();
	if (runner && (isRunnerModel(m) || runner.newChatDefault)) {
		// The runner extension owns its new-chat default and confirms the change
		// with a toast and a fresh status; reopen the picker to see it.
		const pick = isRunnerModel(m) && !clearing ? m.id : "off";
		services.sendSlashCommand?.(`${runner.defaultCommand} ${pick}`);
		if (isRunnerModel(m)) {
			box.closest(".modal-overlay")?.remove();
			return;
		}
	}
	const global = state.projects.find((p) => p.id === GLOBAL_PROJECT_ID);
	if (global) {
		global.defaultModelId = clearing ? null : m.id;
		global.defaultProvider = clearing ? null : m.provider;
		global.defaultThinkingLevel = clearing ? null : state.currentThinking;
	}
	chatControls?.updateProject({
		id: GLOBAL_PROJECT_ID,
		defaultModelId: clearing ? null : m.id,
		defaultProvider: clearing ? null : m.provider,
		defaultThinkingLevel: clearing ? null : state.currentThinking,
	});
	refreshDefaultStars(box);
	// The footer names the current default — rebuild it too.
	const footer = box.querySelector(".model-default-footer");
	// Any runner default was just cleared, so the Pi default is the one to show.
	if (footer) footer.replaceWith(renderDefaultFooter(defaultModelForNewChats()));
}

// Keep browser-local pins even if a model is temporarily unavailable.
// Only available models are displayed; there is no limit on saved pins.
const PINNED_MODELS_KEY = "acb-pinned-models-v1";
type PinnedModel = { id: string; provider: string };
function getPinnedModels(): PinnedModel[] {
	try {
		const raw = JSON.parse(localStorage.getItem(PINNED_MODELS_KEY) ?? "[]");
		return Array.isArray(raw)
			? raw.filter((m) => m && typeof m.id === "string" && typeof m.provider === "string")
			: [];
	} catch {
		return [];
	}
}
function isPinnedModel(m: ModelOption): boolean {
	return getPinnedModels().some((p) => p.id === m.id && p.provider === m.provider);
}
function togglePinnedModel(box: HTMLElement, m: ModelOption): void {
	const pins = getPinnedModels();
	const index = pins.findIndex((p) => p.id === m.id && p.provider === m.provider);
	if (index >= 0) pins.splice(index, 1);
	else pins.push({ id: m.id, provider: m.provider });
	localStorage.setItem(PINNED_MODELS_KEY, JSON.stringify(pins));
	box.closest(".modal-overlay")?.remove();
	openModelPicker();
}

/**
 * Walk every `.model-row` in the picker and resync its star button +
 * "default" badge to the current Global default. Called after a toggle.
 * Rows carry their model id/provider on dataset so this stays O(rows)
 * with no closure bookkeeping.
 */
function refreshDefaultStars(box: HTMLElement): void {
	const d = defaultModelForNewChats();
	const rows = box.querySelectorAll<HTMLElement>(".model-row");
	for (const row of rows) {
		const mid = row.dataset.modelId ?? "";
		const mprov = row.dataset.modelProvider ?? "";
		const isDefault = !!d && d.id === mid && d.provider === mprov;
		const btn = row.querySelector<HTMLButtonElement>(".model-default-btn");
		if (btn) {
			btn.textContent = isDefault ? "★" : "☆";
			btn.classList.toggle("is-default", isDefault);
			btn.title = isDefault
				? "Default for new chats — click to clear"
				: "Set as default for new chats";
			btn.setAttribute(
				"aria-label",
				isDefault ? `Clear ${mid} as the default model` : `Set ${mid} as the default model`,
			);
		}
		const name = row.querySelector<HTMLElement>(".model-name");
		const badge = name?.querySelector<HTMLElement>(".model-badge-default");
		if (isDefault && !badge && name) {
			name.append(
				el(
					"span",
					{ class: "model-badge model-badge-default", title: "Default for new chats" },
					"default",
				),
			);
		} else if (!isDefault && badge) {
			badge.remove();
		}
	}
}

/**
 * Footer line naming the current default model for new chats (or
 * "none" if unset). Pure render — rebuilt by toggleDefaultModel so the
 * name tracks the latest pick without a full picker rebuild.
 */
function renderDefaultFooter(d = pickerDefault()): HTMLElement {
	const label = d
		? ([...runnerModelOptions(), ...state.availableModels].find(
				(m) => m.id === d.id && m.provider === d.provider,
			)?.name ?? d.id)
		: "none";
	const footer = el("div", { class: "model-default-footer" });
	footer.append(
		el("span", { class: "model-default-footer-star" }, "★"),
		el(
			"span",
			{ class: "model-default-footer-text" },
			`Default for new tabs: ${label}. Click a ☆ to change it.`,
		),
	);
	return footer;
}

function currentModelThinkingLevels(): ThinkingLevel[] {
	const model = state.availableModels.find(
		(m) => m.id === state.currentModelId && m.provider === state.currentProvider,
	);
	if (model?.thinkingLevels?.length) return model.thinkingLevels;
	if (model?.reasoning === false) return ["off"];

	// The model has no level metadata (or is not in the list yet): offer the
	// standard five levels rather than guessing that xhigh/max are supported.
	return ["off", "minimal", "low", "medium", "high"];
}

export function openThinkPicker(): void {
	const runner = externalRunner()?.active ? externalRunner() : null;
	if (runner && runner.effortLevels.length === 0) {
		services.sendSlashCommand?.(runner.effortCommand);
		return;
	}
	// Claude Code (an external runner) gets the same picker; its extension
	// owns and applies the level.
	const levels: string[] = runner ? runner.effortLevels : currentModelThinkingLevels();
	const current = runner ? runner.effort : state.currentThinking;
	const { overlay, box } = openModal("Thinking level");
	for (const lvl of levels) {
		const row = el("div", { class: "model-row" });
		row.append(el("div", { class: "model-name" }, lvl));
		if (lvl === current) row.classList.add("active");
		makeKeyboardClickable(row, () => {
			if (runner) services.sendSlashCommand?.(`${runner.effortCommand} ${lvl}`);
			else {
				chatControls?.setThinking(lvl as ThinkingLevel);
				state.currentThinking = lvl as ThinkingLevel;
				refreshStatus();
			}
			overlay.remove();
		});
		box.append(row);
	}
	box.append(
		el("button", {
			class: "btn",
			text: "Close",
			onclick: () => overlay.remove(),
		}),
	);
}

export function openSpeedPicker(): void {
	const speeds = [1, 1.25, 1.4];
	const { overlay, box } = openModal("TTS speech speed");
	for (const rate of speeds) {
		const row = el("div", { class: "model-row" });
		row.append(el("div", { class: "model-name" }, `${rate}×`));
		if (rate === 1) row.append(el("div", { class: "model-provider" }, "(normal)"));
		if (rate === state.ttsSpeed) row.classList.add("active");
		makeKeyboardClickable(row, () => {
			state.ttsSpeed = rate;
			savePlaybackSpeed();
			overlay.remove();
			refreshStatus();
		});
		box.append(row);
	}
	box.append(
		el("button", {
			class: "btn",
			text: "Close",
			onclick: () => overlay.remove(),
		}),
	);
}

export function openThemePicker(): void {
	const options: { id: ThemePreference; desc: string }[] = [
		{ id: "black", desc: "True OLED black background (default)" },
		{ id: "dark", desc: "Soft charcoal dark surface" },
		{ id: "light", desc: "Clean daylight surface" },
		{ id: "system", desc: "Match your device light / dark setting" },
	];
	const { overlay, box } = openModal("Theme");
	for (const opt of options) {
		const row = el("div", { class: "model-row" });
		const info = el("div", { class: "model-row-info" });
		info.append(
			el("div", { class: "model-name" }, THEME_LABELS[opt.id]),
			el("div", { class: "model-provider" }, opt.desc),
		);
		row.append(info);
		if (opt.id === state.theme) row.classList.add("active");
		makeKeyboardClickable(row, () => {
			state.theme = opt.id;
			saveSessionPrefs();
			syncDisplayPreferences();
			overlay.remove();
		});
		box.append(row);
	}
	box.append(
		el("button", {
			class: "btn",
			type: "button",
			text: "Close",
			onclick: () => overlay.remove(),
		}),
	);
}

export function openCompactDialog(): void {
	const { overlay, box } = openModal("Compact context");
	const cu = state.contextUsage;
	const usageText =
		cu && cu.contextWindow > 0 && cu.tokens !== null
			? `Current context: ${Math.round(cu.tokens / 1000)}k / ${Math.round(cu.contextWindow / 1000)}k tokens (${Math.round(cu.percent ?? (cu.tokens / cu.contextWindow) * 100)}%).`
			: "Summarise earlier turns in this chat to free up context window space.";
	box.append(el("p", { class: "modal-hint", text: usageText }));

	const instructionsInput = el("input", {
		type: "text",
		class: "model-filter-input",
		placeholder: "Compact instructions (e.g. keep API decisions)…",
		"aria-label": "Compact instructions",
		autocomplete: "off",
	}) as HTMLInputElement;
	box.append(instructionsInput);

	const runCompact = () => {
		if (state.isStreaming) {
			appendError("Wait for the current reply to finish (or stop it) before compacting.");
			return;
		}
		const instructions = instructionsInput.value.trim() || undefined;
		overlay.remove();
		chatControls?.compact(instructions);
	};

	instructionsInput.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			runCompact();
		}
	});

	const actions = el("div", { class: "dialog-actions" });
	actions.append(
		el("button", {
			class: "btn primary",
			type: "button",
			text: "Compact now",
			disabled: state.isStreaming ? "disabled" : null,
			onclick: runCompact,
		}),
		el("button", {
			class: "btn",
			type: "button",
			text: "Cancel",
			onclick: () => overlay.remove(),
		}),
	);
	box.append(actions);
	if (state.isStreaming) {
		box.append(
			el("p", {
				class: "modal-hint",
				text: "Compaction is available once the current reply finishes.",
			}),
		);
	}
}

export async function openSessionsDialog(): Promise<void> {
	// The actual list is delivered asynchronously via the WS
	// `onSessionsUpdated` callback (set up in main.ts). The picker
	// modal opens immediately; the rows are filled in when the server
	// replies. If the server doesn't reply within 3s, we show an
	// error so the user isn't staring at a forever-empty modal.
	chatControls?.listSessions();
	const { overlay, box } = openModal("Sessions");
	const content = el("div", { class: "sessions-dialog-content" });
	content.append(el("p", { class: "muted", text: "Loading sessions…" }));
	box.append(content);
	// Save only the content region so an async refresh cannot erase the
	// dialog heading, accessible label, or standard close button.
	pendingSessionsBox = content;
	pendingSessionsOverlay = overlay;
	setTimeout(() => {
		if (pendingSessionsBox === content) {
			content.innerHTML = "";
			content.append(
				el("p", {
					class: "muted",
					text: "No saved sessions (or server didn't reply).",
				}),
			);
		}
	}, 3000);
}

// Module-scope: the box the listener should fill. Set when
// openSessionsDialog opens the modal, cleared when filled.
let pendingSessionsBox: HTMLDivElement | null = null;
let pendingSessionsOverlay: HTMLDivElement | null = null;

/**
 * Called by main.ts's `onSessionsUpdated` listener to render the
 * server's reply into the currently-open picker modal. Idempotent
 * and self-clearing: subsequent calls with no modal open are a
 * no-op (the list was probably triggered by code other than the
 * picker, e.g. /name showing the active session).
 */
export function renderSessionsIntoPicker(sessions: SessionSummary[]): void {
	if (!pendingSessionsBox || !pendingSessionsOverlay) return;
	const box = pendingSessionsBox;
	const overlay = pendingSessionsOverlay;
	pendingSessionsBox = null;
	pendingSessionsOverlay = null;
	box.innerHTML = "";
	if (sessions.length === 0) {
		box.append(el("p", { class: "muted", text: "No saved sessions yet." }));
	} else {
		for (const s of sessions) {
			const row = el("div", { class: "session-row" });
			row.append(el("div", { class: "session-title" }, s.title));
			const meta = `${s.messageCount} msgs · ${new Date(s.createdAt).toLocaleString()}`;
			row.append(el("div", { class: "session-meta" }, meta));
			makeKeyboardClickable(row, () => {
				overlay.remove();
				chatControls?.resumeSession(s.id);
			});
			box.append(row);
		}
	}
	box.append(
		el("button", {
			class: "btn",
			text: "Close",
			onclick: () => overlay.remove(),
		}),
	);
}

// ---------------------------------------------------------------------------
// Models & services overview panel (display-only)
// ---------------------------------------------------------------------------

/** A small coloured status pill: live (mutable now), env, default, etc. */
function pill(
	text: string,
	kind: "live" | "set" | "default" | "implicit" | "missing",
): HTMLSpanElement {
	return el("span", { class: `svc-pill svc-${kind}`, text });
}

/** Monospace code chip, e.g. an env-var name or slash command. */
function kbd(text: string): HTMLSpanElement {
	return el("span", { class: "kbd", text });
}

/** A hint line under a model value: "switch → /model" etc. */
function hint(...parts: (string | Node)[]): HTMLDivElement {
	return el("div", { class: "svc-hint" }, ...parts);
}

/**
 * One row in the overview panel. `label`/`desc` is the left column;
 * `valueNode` (pill + model id) and `hintNode` form the right column.
 * When `onClick` is given the row is clickable (an actionable switcher);
 * otherwise it is display-only.
 */
function svcRow(
	name: string,
	desc: string,
	valueNode: Node,
	hintNode: Node,
	onClick?: () => void,
): HTMLDivElement {
	const label = el("div", { class: "svc-label" });
	label.append(el("div", { class: "svc-name", text: name }));
	label.append(el("div", { class: "svc-desc", text: desc }));
	const value = el("div", { class: "svc-value" });
	value.append(valueNode, hintNode);
	const row = el("div", { class: "svc-row" }, label, value);
	if (onClick) {
		row.classList.add("svc-clickable");
		row.setAttribute("aria-label", `${name}: open settings`);
		makeKeyboardClickable(row, onClick);
	}
	return row;
}

/** A model-id line: pill + provider / id in monospace. */
function modelLine(p: HTMLSpanElement, id: string): HTMLSpanElement {
	const line = el("span", { class: "svc-model" });
	line.append(p, " ", el("span", { class: "mono", text: id }));
	return line;
}

/** Section heading inside the panel. */
function svcSection(text: string): HTMLDivElement {
	return el("div", { class: "svc-section", text });
}

/** The `{ model, source }` that pi-local-image / pi-venice-video publish via setStatus. */
function parseMediaModelStatus(
	raw: string | undefined,
): { model: string; source: "override" | "env" | "default" } | null {
	try {
		const parsed = JSON.parse(raw ?? "") as { model?: unknown; source?: unknown };
		if (typeof parsed.model !== "string" || !parsed.model.trim()) return null;
		const source =
			parsed.source === "override" || parsed.source === "env" ? parsed.source : "default";
		return { model: parsed.model.trim(), source };
	} catch {
		return null;
	}
}

/**
 * The display-only overview of every model/service driving the session.
 * Read off /api/health + live session state; nothing here is mutated by
 * ACB. Actionable rows (chat model, thinking, image, TTS voice) open the
 * existing pickers; the rest show a hint pointing at the env var or at
 * "tell pi" so the user knows how to change them.
 */
export function openModelsPanel(): void {
	refreshCurrentModelLabel();
	const { overlay, box } = openModal("Models & services", "models-panel-box");
	box.append(
		el("div", {
			class: "muted",
			text: "Read-only view of every model in use. To change one, tell pi — or use the command shown.",
			style: "font-size:12px; margin-bottom:6px;",
		}),
	);

	// ── Conversation ──────────────────────────────────────────────
	box.append(svcSection("Conversation"));

	const runner = externalRunner();
	box.append(
		svcRow(
			"Chat model",
			"Replies, tool use, coding. The main model — switchable here.",
			modelLine(pill("live", "live"), activeChatModelLabel()),
			hint("switch → ", kbd("/model")),
			() => {
				overlay.remove();
				openModelPicker();
			},
		),
	);

	box.append(
		svcRow(
			"Thinking level",
			"Extended reasoning budget for the chat model.",
			modelLine(
				pill("live", "live"),
				runner?.active ? (runner.effort ?? "—") : state.currentThinking,
			),
			hint("switch → ", kbd("/think")),
			() => {
				overlay.remove();
				openThinkPicker();
			},
		),
	);

	// ── Media ─────────────────────────────────────────────────────
	box.append(svcSection("Media generation & analysis"));

	const hasImageModel = (state.capabilities ?? []).some(
		(command) => command.name === "imagemodel" && command.source !== "skill",
	);
	const img = parseMediaModelStatus(state.extensionStatusLabels["image-model"]);
	if (hasImageModel || img) {
		const imgSource = img?.source ?? "default";
		const imgKind = imgSource === "default" ? "default" : "set";
		const imgModelRaw = img?.model ?? "extension default";
		const imgSlash = imgModelRaw.indexOf("/");
		const imgDisplay =
			imgSlash >= 0
				? `${imgModelRaw.slice(0, imgSlash)} / ${imgModelRaw.slice(imgSlash + 1)}`
				: imgModelRaw;
		box.append(
			svcRow(
				"Image generation",
				"Extension-routed image generation (/imagemodel).",
				modelLine(pill(imgSource, imgKind), imgDisplay),
				hasImageModel ? hint("switch → ", kbd("/imagemodel")) : hint("read-only config"),
				hasImageModel
					? () => {
							overlay.remove();
							services.sendSlashCommand?.("/imagemodel");
						}
					: undefined,
			),
		);
	} else {
		box.append(
			svcRow(
				"Image generation",
				"Optional image-generation Pi extension (/imagemodel).",
				modelLine(pill("not loaded", "missing"), "unavailable"),
				hint("install an image extension to enable"),
			),
		);
	}

	const hasVideoModel = (state.capabilities ?? []).some(
		(command) => command.name === "videomodel" && command.source !== "skill",
	);
	const vid = parseMediaModelStatus(state.extensionStatusLabels["video-model"]);
	if (hasVideoModel || vid) {
		const vidModelRaw = vid?.model ?? "extension default";
		const vidSource = vid?.source ?? "default";
		const vidKind = vidSource === "default" ? "default" : "set";
		box.append(
			svcRow(
				"Video generation",
				"Extension-routed Venice video generation (/videomodel).",
				modelLine(pill(vidSource, vidKind), vidModelRaw),
				hasVideoModel ? hint("switch → ", kbd("/videomodel")) : hint("read-only config"),
				hasVideoModel
					? () => {
							overlay.remove();
							services.sendSlashCommand?.("/videomodel");
						}
					: undefined,
			),
		);
	} else {
		box.append(
			svcRow(
				"Video generation",
				"Optional video-generation Pi extension (/videomodel).",
				modelLine(pill("not loaded", "missing"), "unavailable"),
				hint("install pi-venice-video to enable"),
			),
		);
	}

	// ── Web ───────────────────────────────────────────────────────
	box.append(svcSection("Web & research"));

	const webPill = state.geminiKey ? pill("key set", "set") : pill("no key", "missing");
	const webModel = state.geminiKey ? "gemini · implicit" : "unavailable";
	box.append(
		svcRow(
			"Web / YouTube",
			"Search, fetch & YouTube transcripts via pi-web-access (Gemini key).",
			modelLine(webPill, webModel),
			hint(
				state.geminiKey
					? "model id is implicit — not exposed per-task"
					: "set GEMINI_API_KEY to enable",
			),
		),
	);

	// ── Voice ─────────────────────────────────────────────────────
	box.append(svcSection("Voice"));

	const rewrite = state.voiceRewriteModel;
	box.append(
		svcRow(
			"Voice-reply rewrite",
			"Generates the Long / Short spoken text (pi-voice-reply).",
			modelLine(
				rewrite ? pill("env", "set") : pill("session", "implicit"),
				rewrite ?? "(falls back to session model)",
			),
			hint("change → ", kbd("VOICE_REWRITE_MODEL"), " or “switch voice rewrite to …”"),
		),
	);

	box.append(
		svcRow(
			"Speech-to-text",
			"Transcribes your mic / voice notes. Local, resident daemon (pi-stt-server).",
			modelLine(
				pill("env", "set"),
				`pi-stt-server · ${state.whisperModel ?? "fluid-speech-pro-onnx-fa588e9f"}`,
			),
			hint("change → ", kbd("STT_PRIMARY_URL"), " / ", kbd("STT_FALLBACK_URL")),
		),
	);

	const ttsVoice = state.ttsDefaultVoice ?? "(unset)";
	const engine =
		state.ttsEngine === "zonos3"
			? "ZONOS3-Mini"
			: state.ttsEngine
				? state.ttsEngine.charAt(0).toUpperCase() + state.ttsEngine.slice(1)
				: "TTS";
	box.append(
		svcRow(
			"Text-to-speech",
			`Synthesises audio for playback & voice replies. Engine: ${engine}.`,
			modelLine(pill("env", "set"), `voice ${ttsVoice}`),
			hint("change → ", kbd("ZONOS_RELAY_TTS_URL")),
		),
	);

	box.append(el("hr", { class: "svc-divider" }));
	const footer = el("div", { class: "svc-footer" });
	footer.append(
		el("b", { text: "Display only." }),
		" Actionable rows open a picker; the rest reflect config read from pi & env. To change any model, tell pi in chat, or edit the env var shown. Env-backed rows reload after an ",
		kbd("agentchatbox"),
		" restart.",
	);
	box.append(footer);

	box.append(
		el(
			"div",
			{ class: "svc-actions" },
			el("button", { class: "btn", text: "Close", onclick: () => overlay.remove() }),
		),
	);
}

// ---------------------------------------------------------------------------
// Mobile overflow menu (compact mode)
// ---------------------------------------------------------------------------

/**
 * Grouped settings sheet. Common chat/media choices stay immediately visible;
 * diagnostic detail is available under Advanced without competing for space.
 */
export function openOverflowMenu(): void {
	const { overlay, box } = openModal("Settings", "overflow-box");
	overlay.classList.add("settings-overlay");
	box.classList.add("settings-box");

	const actionRow = (label: string, value: string, activate: () => void, title?: string) => {
		const row = el("button", {
			class: "overflow-row settings-row",
			type: "button",
			title: title ?? `Change ${label.toLowerCase()}`,
			onclick: activate,
		});
		row.append(
			el("span", { class: "overflow-label" }, label),
			el(
				"span",
				{ class: "settings-row-end" },
				el("span", { class: "overflow-value" }, value),
				el("span", { class: "settings-chevron", "aria-hidden": "true" }, "›"),
			),
		);
		return row;
	};
	const section = (title: string, ...rows: HTMLElement[]) => {
		const sectionEl = el("section", { class: "settings-section" });
		sectionEl.append(el("h4", { class: "settings-section-title" }, title));
		sectionEl.append(el("div", { class: "settings-section-rows" }, ...rows));
		return sectionEl;
	};
	const closeThen = (action: () => void) => () => {
		overlay.remove();
		action();
	};
	const displayToggleRow = (
		label: string,
		isShown: () => boolean,
		setShown: (shown: boolean) => void,
		description: string,
		labels: [on: string, off: string] = ["Shown", "Hidden"],
	) => {
		const value = el("span", { class: "overflow-value" });
		const row = el("button", {
			class: "overflow-row settings-row",
			type: "button",
			title: description,
		});
		const update = () => {
			const shown = isShown();
			value.textContent = shown ? labels[0] : labels[1];
			row.setAttribute("aria-pressed", String(shown));
		};
		row.append(
			el("span", { class: "overflow-label" }, label),
			el(
				"span",
				{ class: "settings-row-end" },
				value,
				el("span", { class: "settings-chevron", "aria-hidden": "true" }, "↔"),
			),
		);
		row.addEventListener("click", () => {
			setShown(!isShown());
			saveSessionPrefs();
			syncDisplayPreferences();
			update();
		});
		update();
		return row;
	};

	const runner = externalRunner();
	const chatRows = [
		actionRow("Model", activeChatModelLabel(), closeThen(openModelPicker), "Choose chat model"),
		actionRow(
			"Thinking",
			runner?.active ? (runner.effort ?? "—") : state.currentThinking,
			closeThen(openThinkPicker),
			"Choose thinking level",
		),
	];
	if (
		state.capabilities?.some((command) => command.name === "fast" && command.source !== "skill")
	) {
		chatRows.push(
			actionRow(
				"OpenAI Fast",
				state.extensionStatusLabels["codex-fast"] ?? "Checking…",
				closeThen(() => services.sendSlashCommand?.("/fast menu")),
				"Choose OpenAI response speed",
			),
		);
	}
	const enterSendValue = el("span", { class: "overflow-value" });
	const enterSendRow = el("button", {
		class: "overflow-row settings-row",
		type: "button",
		title:
			"Toggle whether pressing Enter sends the message or inserts a new line (Ctrl/⌘+Enter always sends)",
	});
	const updateEnterSendRow = () => {
		const enabled = effectiveEnterToSend();
		const suffix = state.enterToSend === null ? " (auto)" : "";
		enterSendValue.textContent = `${enabled ? "On" : "Off"}${suffix}`;
		enterSendRow.setAttribute("aria-pressed", String(enabled));
	};
	enterSendRow.append(
		el("span", { class: "overflow-label" }, "Enter key sends"),
		el(
			"span",
			{ class: "settings-row-end" },
			enterSendValue,
			el("span", { class: "settings-chevron", "aria-hidden": "true" }, "↔"),
		),
	);
	enterSendRow.addEventListener("click", () => {
		state.enterToSend = !effectiveEnterToSend();
		saveSessionPrefs();
		syncDisplayPreferences();
		updateEnterSendRow();
	});
	updateEnterSendRow();
	chatRows.push(enterSendRow);
	chatRows.push(
		actionRow(
			"Find in chat",
			"Search",
			closeThen(() => openChatFind()),
			"Search messages in the current conversation (Ctrl/⌘+F)",
		),
	);

	box.append(section("Chat", ...chatRows));
	box.append(
		section(
			"Display",
			actionRow(
				"Theme",
				THEME_LABELS[state.theme],
				closeThen(openThemePicker),
				"Choose colour theme",
			),
			displayToggleRow(
				"Thinking blocks",
				() => state.showThinking,
				(shown) => {
					state.showThinking = shown;
				},
				"Show or hide model thinking in the conversation",
			),
			displayToggleRow(
				"Tool calls",
				() => state.showToolCalls,
				(shown) => {
					state.showToolCalls = shown;
				},
				"Show or hide tool calls and results in the conversation",
			),
		),
	);

	// Local AI lifecycle is extension-owned. This row is only a transport
	// shortcut when a /localai extension is loaded.
	if (hasLocalAiExtension()) {
		const row = actionRow(
			"Server4 GPU",
			localAiSummary(),
			closeThen(() => services.sendSlashCommand?.("/localai menu")),
			"Switch or stop the model shared across all local chats",
		);
		row.querySelector(".overflow-value")?.setAttribute("data-local-ai-summary", "");
		box.append(section("Local AI", row));
		refreshVisibleLocalAi();
	}

	const voiceModeRow = actionRow(
		"Voice mode",
		VOICE_MODE_LABELS[state.voiceMode],
		() => {
			state.voiceMode = nextVoiceMode(state.voiceMode);
			saveSessionPrefs();
			syncDisplayPreferences();
			const value = voiceModeRow.querySelector(".overflow-value");
			if (value) value.textContent = VOICE_MODE_LABELS[state.voiceMode];
		},
		"Cycle Off → V (auto-submit) → V+ (auto-submit and read replies aloud)",
	);

	// Image and video model state remain extension-owned via setStatus().
	const hasImageModel = (state.capabilities ?? []).some(
		(command) => command.name === "imagemodel" && command.source !== "skill",
	);
	const hasVideoModel = (state.capabilities ?? []).some(
		(command) => command.name === "videomodel" && command.source !== "skill",
	);
	const imgStatus = parseMediaModelStatus(state.extensionStatusLabels["image-model"]);
	const vidStatus = parseMediaModelStatus(state.extensionStatusLabels["video-model"]);
	const mediaRows: HTMLElement[] = [];
	if (hasImageModel) {
		mediaRows.push(
			actionRow(
				"Image model",
				imgStatus && imgStatus.source !== "default" ? imgStatus.model : "Default",
				closeThen(() => services.sendSlashCommand?.("/imagemodel")),
				"Choose image-generation model",
			),
		);
	}
	if (hasVideoModel) {
		mediaRows.push(
			actionRow(
				"Video model",
				vidStatus && vidStatus.source !== "default" ? vidStatus.model : "Default",
				closeThen(() => services.sendSlashCommand?.("/videomodel")),
				"Choose Venice video-generation model for /videogen",
			),
		);
	}
	mediaRows.push(
		voiceModeRow,
		displayToggleRow(
			"Voice auto-stop",
			() => state.voiceAutoStop,
			(auto) => {
				state.voiceAutoStop = auto;
			},
			"Auto-stop recording after a 4s pause, or keep recording until clicked (60s pause limit)",
			["4s pause", "Manual (60s)"],
		),
	);
	if (state.ttsAvailable !== false) {
		mediaRows.push(
			actionRow(
				"Speech speed",
				`${state.ttsSpeed}×`,
				closeThen(openSpeedPicker),
				"Choose text-to-speech speaking speed",
			),
		);
	}
	box.append(section("Media", ...mediaRows));

	const advancedRows = el("div", { class: "settings-section-rows settings-advanced-rows" });
	advancedRows.append(
		actionRow(
			"Models & services",
			"Overview",
			closeThen(openModelsPanel),
			"Show all models and services in use",
		),
		actionRow(
			"Keyboard shortcuts",
			"Ctrl/⌘+K",
			closeThen(() => handleSlash("hotkeys")),
			"Show keyboard shortcuts in chat",
		),
	);
	if (state.capabilities && state.capabilities.length > 0) {
		const skills = state.capabilities.filter((capability) => capability.source === "skill");
		const extensionPackages = new Set(
			state.capabilities
				.filter((capability) => capability.source === "extension")
				.map((capability) => capability.sourceInfo?.source ?? capability.name),
		);
		const parts: string[] = [];
		if (skills.length) parts.push(`${skills.length} skill${skills.length === 1 ? "" : "s"}`);
		if (extensionPackages.size) {
			parts.push(`${extensionPackages.size} extension${extensionPackages.size === 1 ? "" : "s"}`);
		}
		if (parts.length > 0) {
			advancedRows.append(
				actionRow(
					"Loaded capabilities",
					parts.join(" · "),
					closeThen(toggleCapabilitiesPopover),
					"Show loaded skills and extensions",
				),
			);
		}
	}
	const advanced = el("details", { class: "settings-advanced" });
	advanced.append(
		el(
			"summary",
			{ class: "settings-advanced-summary" },
			el("span", {}, "Advanced"),
			el("span", { class: "settings-advanced-hint" }, "Capabilities & diagnostics"),
		),
		advancedRows,
	);
	box.append(advanced);

	box.append(
		el("button", {
			class: "btn settings-done",
			type: "button",
			text: "Done",
			onclick: () => overlay.remove(),
		}),
	);
}

// ---------------------------------------------------------------------------
// Clipboard + export
// ---------------------------------------------------------------------------

/**
 * Download the current session as a self-contained HTML file. Used by
 * /export. Produces a styled dark-mode page that mirrors the chat view.
 */
export function exportSessionAsHtml(): void {
	const esc = escapeHtml;
	const css = `
		* { box-sizing: border-box; }
		body { background: #0b0b0b; color: #d4d4d4; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin: 0; padding: 24px; line-height: 1.5; }
		h1 { font-size: 16px; font-weight: 600; margin: 0 0 16px; }
		.msg { padding: 6px 0; display: flex; gap: 10px; }
		.role { flex-shrink: 0; font-weight: 600; }
		.user .role { color: #7aa2f7; }
		.assistant .role { color: #9ece6a; }
		.tool .role { color: #bb9af7; }
		.error .role { color: #f7768e; }
		.body { flex: 1; min-width: 0; white-space: pre-wrap; word-wrap: break-word; }
		.tool-body { flex: 1; }
		.tool-name { color: #9aa0a6; font-size: 12px; margin-bottom: 4px; }
		.tool-result { background: #161616; padding: 6px 10px; border-radius: 4px; font-size: 12px; max-height: 400px; overflow: auto; }
		.tool-error { border-left: 2px solid #f7768e; }
		.thinking { color: #5a5a5a; font-size: 12px; }
		.thinking-body { margin: 4px 0 4px 12px; max-height: 200px; overflow: auto; border-left: 2px solid #2a2a2a; padding-left: 8px; }
		.meta { color: #5a5a5a; font-size: 12px; margin-bottom: 16px; }
		footer { color: #5a5a5a; font-size: 12px; margin-top: 24px; border-top: 1px solid #1f1f1f; padding-top: 12px; }
	`;
	const c = state.costTotal;
	const lines: string[] = [];
	lines.push(
		`<!doctype html><html><head><meta charset="utf-8"><title>${esc(state.title)} — agentchatbox export</title><style>${css}</style></head><body>`,
	);
	lines.push(`<h1>${esc(state.title)}</h1>`);
	lines.push(
		`<div class="meta">id: ${esc((state.sessionId ?? "").slice(0, 8))} · model: ${esc(state.currentModelId ?? "(unknown)")} · thinking: ${esc(state.currentThinking)} · ${state.messages.length} messages · ${c.input.toLocaleString()}/${c.output.toLocaleString()} tok · $${c.cost.toFixed(6)}</div>`,
	);
	for (const m of state.messages) {
		if (m.kind === "user") {
			lines.push(
				`<div class="msg user"><span class="role">You ›</span><span class="body">${esc(m.text)}</span></div>`,
			);
		} else if (m.kind === "assistant") {
			if (!m.text && !(state.showThinking && m.thinking)) continue;
			lines.push(`<div class="msg assistant"><span class="role">Pi ›</span><span class="body">`);
			if (state.showThinking && m.thinking)
				lines.push(
					`<details class="thinking"><summary>▸ thinking</summary><pre class="thinking-body">${esc(m.thinking)}</pre></details>`,
				);
			lines.push(esc(m.text));
			lines.push(`</span></div>`);
		} else if (m.kind === "tool") {
			if (!state.showToolCalls) continue;
			const args = (() => {
				try {
					return JSON.stringify(m.args);
				} catch {
					return String(m.args);
				}
			})();
			lines.push(
				`<div class="msg tool"><span class="role">Tool ›</span><div class="tool-body"><div class="tool-name">${esc(m.name)} ${esc(args)}</div>`,
			);
			if (m.result !== undefined) {
				lines.push(
					`<pre class="tool-result${m.isError ? " tool-error" : ""}">${esc(m.result)}</pre>`,
				);
			}
			lines.push(`</div></div>`);
		} else if (m.kind === "error") {
			lines.push(
				`<div class="msg error"><span class="role">!</span><span class="body">${esc(m.text)}</span></div>`,
			);
		}
	}
	lines.push(`<footer>Exported from agentchatbox · ${new Date().toISOString()}</footer>`);
	lines.push(`</body></html>`);
	const blob = new Blob([lines.join("\n")], {
		type: "text/html;charset=utf-8",
	});
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = `${
		state.title
			.replace(/[^a-z0-9_-]+/gi, "-")
			.toLowerCase()
			.slice(0, 40) || "session"
	}-${new Date().toISOString().slice(0, 10)}.html`;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}
