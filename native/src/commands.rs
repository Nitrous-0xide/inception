//! Slash command registry and autocomplete helpers. Mirrors src/commands.ts at v0.1.20.

use crate::types::{CommandPaletteState, SlashCommandSuggestion};

#[derive(Clone, Debug)]
pub struct SlashCommandDef {
    pub name: &'static str,
    pub usage: &'static str,
    pub description: &'static str,
    pub takes_args: bool,
    pub aliases: &'static [&'static str],
}

pub const SLASH_COMMANDS: &[SlashCommandDef] = &[
    SlashCommandDef { name: "maxagents", usage: "/maxagents [N]", description: "Show or set the global concurrent agent cap (N >= 0)", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "model", usage: "/model [id|auto]", description: "Show active provider/model and list provider models, or switch model id (auto = detect)", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "models", usage: "/models [provider]", description: "List models for the active or named provider", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "providers", usage: "/providers", description: "Show the active provider and available provider count", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "image", usage: "/image <path|clear>", description: "Attach an image to the next prompt (or clear attachments)", takes_args: true, aliases: &["img"] },
    SlashCommandDef { name: "paste", usage: "/paste", description: "Attach an image from the clipboard to the next prompt", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "cleanup", usage: "/cleanup", description: "Clear the round-table message history for this session", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "compact", usage: "/compact [name]", description: "Summarise the conversation history to free context", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "cancel", usage: "/cancel <name>", description: "Cancel an agent, or interrupt TO's current run", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "theme", usage: "/theme [id]", description: "Change the colour theme (no args opens the theme picker)", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "sessions", usage: "/sessions", description: "List sessions (current one marked with *)", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "select", usage: "/select <name>", description: "Switch the conversation pane to another agent", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "new", usage: "/new [title]", description: "Create a new session and switch to it", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "help", usage: "/help", description: "Show commands and key bindings in the banner", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "version", usage: "/version", description: "Show the INCEPTION version in the banner", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "quit", usage: "/quit", description: "Exit the UI (daemon and agents keep running)", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "exit", usage: "/exit", description: "Alias for /quit", takes_args: false, aliases: &[] },
    SlashCommandDef { name: "recall", usage: "/recall <query>", description: "Search the archived transcript for messages compaction dropped", takes_args: true, aliases: &[] },
    SlashCommandDef { name: "dictate", usage: "/dictate", description: "Dictate a prompt with your voice (when INCEPTION_DICTATION is enabled)", takes_args: false, aliases: &[] },
];

/// Extract the command-fragment being typed. Returns None when the input is not
/// a command word (empty, not starting with `/`, or already has a space/args).
pub fn command_query(input: &str) -> Option<String> {
    let s = input;
    if !s.starts_with('/') {
        return None;
    }
    let rest = &s[1..];
    if !rest
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return None;
    }
    Some(rest.to_ascii_lowercase())
}

pub fn matching_commands(query: &str) -> Vec<&'static SlashCommandDef> {
    let q = query.to_ascii_lowercase();
    if q.is_empty() {
        return SLASH_COMMANDS.iter().collect();
    }
    SLASH_COMMANDS
        .iter()
        .filter(|cmd| {
            if cmd.name.to_ascii_lowercase().starts_with(&q) {
                return true;
            }
            cmd.aliases
                .iter()
                .any(|a| a.to_ascii_lowercase().starts_with(&q))
        })
        .collect()
}

/// Build the palette state for the current input, preserving selection by name when possible.
pub fn build_palette(input: &str, selected_name: Option<&str>) -> Option<CommandPaletteState> {
    let query = command_query(input)?;
    let items: Vec<SlashCommandSuggestion> = matching_commands(&query)
        .into_iter()
        .map(|cmd| SlashCommandSuggestion {
            name: cmd.name.to_string(),
            usage: cmd.usage.to_string(),
            description: cmd.description.to_string(),
            takes_args: cmd.takes_args,
        })
        .collect();
    let mut selected = 0usize;
    if let Some(name) = selected_name {
        if let Some(idx) = items.iter().position(|it| it.name == name) {
            selected = idx;
        }
    }
    if !items.is_empty() && selected >= items.len() {
        selected = 0;
    }
    Some(CommandPaletteState { items, selected })
}

pub fn move_palette_selection(palette: &CommandPaletteState, delta: i64) -> CommandPaletteState {
    let n = palette.items.len() as i64;
    if n == 0 {
        return palette.clone();
    }
    let selected = (((palette.selected as i64 + delta) % n) + n) % n;
    CommandPaletteState {
        items: palette.items.clone(),
        selected: selected as usize,
    }
}

pub fn complete_palette_selection(input: &str, palette: &CommandPaletteState) -> String {
    match palette.items.get(palette.selected) {
        Some(item) => {
            if item.takes_args {
                format!("/{} ", item.name)
            } else {
                format!("/{}", item.name)
            }
        }
        None => input.to_string(),
    }
}

pub fn is_exact_selected_command(input: &str, palette: &CommandPaletteState) -> bool {
    match palette.items.get(palette.selected) {
        Some(item) => input == format!("/{}", item.name),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn palette_behavior() {
        assert_eq!(command_query("/he").as_deref(), Some("he"));
        assert_eq!(command_query("/help me"), None);
        assert_eq!(command_query("help"), None);
        let p = build_palette("/h", None).unwrap();
        assert_eq!(p.items[0].name, "help");
        let moved = move_palette_selection(&p, -1);
        assert_eq!(moved.selected, p.items.len() - 1);
        assert_eq!(complete_palette_selection("/he", &p), "/help");
        assert!(is_exact_selected_command("/help", &p));
    }
}
