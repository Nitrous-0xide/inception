/**
 * Slash command registry and autocomplete helpers for the INCEPTION TUI.
 *
 * Typing `/` opens a palette listing every command; typing more characters
 * filters it by prefix; Up/Down move the selection; Tab completes the selected
 * command; Enter runs it when the input is exactly the selected command
 * (otherwise Enter completes it first).
 */

import type { CommandPaletteState, SlashCommandSuggestion } from "./types";

export interface SlashCommandDef extends SlashCommandSuggestion {
	aliases?: string[];
}

export const SLASH_COMMANDS: SlashCommandDef[] = [
	{
		name: "maxagents",
		usage: "/maxagents [N]",
		description: "Show or set the global concurrent agent cap (N >= 0)",
		takesArgs: true,
	},
	{
		name: "model",
		usage: "/model [id|auto]",
		description: "Show active provider/model and list provider models, or switch model id (auto = detect)",
		takesArgs: true,
	},
	{
		name: "models",
		usage: "/models [provider]",
		description: "List models for the active or named provider",
		takesArgs: true,
	},
	{
		name: "providers",
		usage: "/providers",
		description: "Show the active provider and available provider count",
		takesArgs: false,
	},
	{
		name: "image",
		aliases: ["img"],
		usage: "/image <path|clear>",
		description: "Attach an image to the next prompt (or clear attachments)",
		takesArgs: true,
	},
	{
		name: "paste",
		usage: "/paste",
		description: "Attach an image from the clipboard to the next prompt",
		takesArgs: false,
	},
	{
		name: "cleanup",
		usage: "/cleanup",
		description: "Clear the round-table message history for this session",
		takesArgs: false,
	},
	{
		name: "compact",
		usage: "/compact [name]",
		description: "Summarise the conversation history to free context",
		takesArgs: true,
	},
	{
		name: "cancel",
		usage: "/cancel <name>",
		description: "Cancel an agent, or interrupt TO's current run",
		takesArgs: true,
	},
	{
		name: "theme",
		usage: "/theme [id]",
		description: "Change the colour theme (no args opens the theme picker)",
		takesArgs: true,
	},
	{
		name: "sessions",
		usage: "/sessions",
		description: "List sessions (current one marked with *)",
		takesArgs: false,
	},
	{
		name: "select",
		usage: "/select <name>",
		description: "Switch the conversation pane to another agent",
		takesArgs: true,
	},
	{
		name: "new",
		usage: "/new [title]",
		description: "Create a new session and switch to it",
		takesArgs: true,
	},
	{
		name: "help",
		usage: "/help",
		description: "Show commands and key bindings in the banner",
		takesArgs: false,
	},
	{
		name: "version",
		usage: "/version",
		description: "Show the INCEPTION version in the banner",
		takesArgs: false,
	},
	{
		name: "quit",
		usage: "/quit",
		description: "Exit the UI (daemon and agents keep running)",
		takesArgs: false,
	},
	{
		name: "exit",
		usage: "/exit",
		description: "Alias for /quit",
		takesArgs: false,
	},
	{
		name: "recall",
		usage: "/recall <query>",
		description: "Search the archived transcript for messages compaction dropped",
		takesArgs: true,
	},
	{
		name: "dictate",
		usage: "/dictate",
		description: "Dictate a prompt with your voice (when INCEPTION_DICTATION is enabled)",
		takesArgs: false,
	},
];

/**
 * Extract the command-fragment being typed. Returns null when the input is not
 * a command word (empty, not starting with `/`, or already has a space/args).
 */
export function commandQuery(input: string): string | null {
	const s = String(input ?? "");
	if (!s.startsWith("/")) return null;
	const rest = s.slice(1);
	if (!/^[A-Za-z0-9_-]*$/.test(rest)) return null;
	return rest.toLowerCase();
}

/** Commands matching a typed prefix (all commands for an empty query). */
export function matchingCommands(query: string): SlashCommandDef[] {
	const q = String(query ?? "").toLowerCase();
	if (!q) return SLASH_COMMANDS.slice();
	return SLASH_COMMANDS.filter((cmd) => {
		if (cmd.name.toLowerCase().startsWith(q)) return true;
		return (cmd.aliases ?? []).some((a) => a.toLowerCase().startsWith(q));
	});
}

/** Build the palette state for the current input, preserving selection by name when possible. */
export function buildPalette(input: string, selectedName?: string): CommandPaletteState | null {
	const query = commandQuery(input);
	if (query === null) return null;
	const items = matchingCommands(query).map(({ name, usage, description, takesArgs }) => ({
		name,
		usage,
		description,
		takesArgs,
	}));
	let selected = 0;
	if (selectedName) {
		const idx = items.findIndex((it) => it.name === selectedName);
		if (idx >= 0) selected = idx;
	}
	if (items.length > 0 && selected >= items.length) selected = 0;
	return { items, selected };
}

/** Move the palette selection by delta (wraps around). */
export function movePaletteSelection(palette: CommandPaletteState, delta: number): CommandPaletteState {
	const n = palette.items.length;
	if (n === 0) return palette;
	const selected = (((palette.selected + Math.trunc(delta)) % n) + n) % n;
	return { ...palette, selected };
}

/** Complete the selected command into the input line. */
export function completePaletteSelection(input: string, palette: CommandPaletteState): string {
	const item = palette.items[palette.selected];
	if (!item) return input;
	return item.takesArgs ? `/${item.name} ` : `/${item.name}`;
}

/** True when the current input is exactly the selected command (so Enter should run it). */
export function isExactSelectedCommand(input: string, palette: CommandPaletteState): boolean {
	const item = palette.items[palette.selected];
	if (!item) return false;
	return String(input ?? "") === `/${item.name}`;
}
