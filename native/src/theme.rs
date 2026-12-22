//! Colour themes for the INCEPTION TUI. Mirrors src/theme.ts at v0.1.20.

#[derive(Clone, Debug)]
pub struct ThemeSurfaces {
    pub frame: &'static str,
    pub conversation: &'static str,
    pub map: &'static str,
}

#[derive(Clone, Copy, Debug)]
pub struct ThemeRoles {
    pub brand: u8,
    pub accent: u8,
    pub accent_soft: u8,
    pub text: u8,
    pub text_dim: u8,
    pub muted: u8,
    pub faint: u8,
    pub rule: u8,
    pub user: u8,
    pub assistant: u8,
    pub message_in: u8,
    pub message_out: u8,
    pub ok: u8,
    pub warn: u8,
    pub error: u8,
    pub info: u8,
    pub selection_bg: u8,
    pub selection_fg: u8,
    pub layer: [u8; 6],
}

#[derive(Clone, Debug)]
pub struct Theme {
    pub surfaces: Option<ThemeSurfaces>,
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub roles: ThemeRoles,
}

macro_rules! roles {
    ($brand:expr, $accent:expr, $accent_soft:expr, $text:expr, $text_dim:expr, $muted:expr, $faint:expr, $rule:expr, $user:expr, $assistant:expr, $message_in:expr, $message_out:expr, $ok:expr, $warn:expr, $error:expr, $info:expr, $selection_bg:expr, $selection_fg:expr, $layer:expr) => {
        ThemeRoles {
            brand: $brand,
            accent: $accent,
            accent_soft: $accent_soft,
            text: $text,
            text_dim: $text_dim,
            muted: $muted,
            faint: $faint,
            rule: $rule,
            user: $user,
            assistant: $assistant,
            message_in: $message_in,
            message_out: $message_out,
            ok: $ok,
            warn: $warn,
            error: $error,
            info: $info,
            selection_bg: $selection_bg,
            selection_fg: $selection_fg,
            layer: $layer,
        }
    };
}

pub static THEMES: once_cell::sync::Lazy<Vec<Theme>> = once_cell::sync::Lazy::new(|| {
    vec![
        Theme {
            surfaces: None,
            id: "midnight",
            name: "Midnight",
            description: "The classic slate-blue look (default)",
            roles: roles!(110, 110, 109, 252, 255, 244, 240, 238, 215, 110, 109, 103, 108, 180, 167, 109, 236, 231, [255, 111, 110, 109, 103, 60]),
        },
        Theme {
            surfaces: None,
            id: "sunset",
            name: "Sunset",
            description: "Warm dusk oranges and pinks",
            roles: roles!(209, 209, 215, 223, 230, 180, 131, 95, 199, 209, 210, 173, 114, 221, 203, 215, 236, 230, [230, 209, 216, 210, 173, 95]),
        },
        Theme {
            surfaces: None,
            id: "forest",
            name: "Forest",
            description: "Deep greens and moss",
            roles: roles!(35, 35, 78, 194, 231, 145, 108, 65, 214, 35, 79, 114, 42, 179, 167, 78, 22, 231, [231, 42, 78, 114, 108, 65]),
        },
        Theme {
            surfaces: None,
            id: "violet",
            name: "Violet",
            description: "Purple twilight",
            roles: roles!(141, 141, 105, 189, 231, 146, 103, 60, 45, 141, 177, 75, 114, 221, 204, 105, 54, 231, [231, 141, 105, 99, 62, 60]),
        },
        Theme {
            surfaces: None,
            id: "amber",
            name: "Amber",
            description: "Amber CRT glow on black",
            roles: roles!(214, 214, 178, 222, 230, 179, 137, 94, 44, 214, 215, 228, 114, 220, 202, 178, 58, 230, [230, 220, 214, 178, 137, 94]),
        },
        Theme {
            surfaces: None,
            id: "daylight",
            name: "Daylight",
            description: "High contrast for bright terminals",
            roles: roles!(26, 25, 61, 235, 232, 240, 244, 249, 125, 26, 91, 29, 28, 130, 124, 25, 153, 233, [232, 25, 26, 27, 62, 68]),
        },
        Theme {
            surfaces: Some(ThemeSurfaces { frame: "248;249;252", conversation: "255;255;255", map: "241;243;248" }),
            id: "light",
            name: "Light",
            description: "Soft paper-white light theme, easy on the eyes",
            roles: roles!(98, 98, 104, 235, 242, 245, 247, 253, 31, 98, 61, 67, 28, 130, 160, 25, 146, 234, [98, 99, 67, 68, 69, 104]),
        },
        Theme {
            surfaces: None,
            id: "mono",
            name: "Mono",
            description: "Greyscale, no colour",
            roles: roles!(255, 255, 250, 252, 255, 244, 240, 238, 255, 250, 247, 243, 252, 248, 255, 248, 238, 255, [255, 252, 250, 247, 244, 240]),
        },
    ]
});

pub const DEFAULT_THEME_ID: &str = "midnight";

fn normalize_id(id: Option<&str>) -> String {
    id.map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default()
}

/// All theme ids in display order.
pub fn theme_ids() -> Vec<&'static str> {
    THEMES.iter().map(|t| t.id).collect()
}

/// Look up a theme; unknown/empty input returns the default theme.
pub fn get_theme(id: Option<&str>) -> &'static Theme {
    let key = normalize_id(id);
    if !key.is_empty() {
        if let Some(t) = THEMES.iter().find(|t| t.id == key) {
            return t;
        }
    }
    THEMES
        .iter()
        .find(|t| t.id == DEFAULT_THEME_ID)
        .unwrap_or(&THEMES[0])
}

pub fn is_valid_theme_id(id: Option<&str>) -> bool {
    let key = normalize_id(id);
    !key.is_empty() && THEMES.iter().any(|t| t.id == key)
}

pub fn resolve_theme_id(id: Option<&str>) -> &'static str {
    let key = normalize_id(id);
    THEMES
        .iter()
        .find(|t| t.id == key)
        .map(|t| t.id)
        .unwrap_or(DEFAULT_THEME_ID)
}

/// Cycle a color ramp by tick: `ramp[tick mod len]` with JS-style negative wrap.
pub fn cycle_color(tick: i64, ramp: &[u8]) -> u8 {
    if ramp.is_empty() {
        return 0;
    }
    let n = ramp.len() as i64;
    let idx = ((tick % n) + n) % n;
    ramp[idx as usize]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_lookup() {
        assert_eq!(get_theme(None).id, "midnight");
        assert_eq!(get_theme(Some(" MIDNIGHT ")).id, "midnight");
        assert_eq!(get_theme(Some("nope")).id, "midnight");
        assert!(is_valid_theme_id(Some("sunset")));
        assert_eq!(resolve_theme_id(Some("Light")), "light");
        assert_eq!(theme_ids().len(), 8);
    }
}
