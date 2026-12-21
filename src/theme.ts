/**
 * Colour themes for the INCEPTION TUI.
 *
 * A theme is a flat bag of 256-colour (xterm) palette indices, one per RENDER
 * ROLE — the renderer picks a role, never a raw number, so a `/theme` switch is
 * a pure data swap with no render code change. Nothing here does I/O, reads the
 * environment, or depends on any other module: every theme is a literal, so
 * `getTheme()` is deterministic and side-effect free.
 *
 * CONTRACT (other agents code against these names — do not rename):
 *   ThemeRoles, Theme, THEMES, DEFAULT_THEME_ID, themeIds(), getTheme(),
 *   isValidThemeId(), resolveThemeId()
 *
 * IMMUTABILITY: every theme, its `roles` bag and its `layer` ramp are deep
 * frozen, and the `THEMES` array itself is frozen. `getTheme()` therefore
 * returns the registry's OWN frozen object (no per-call allocation, no copies
 * to keep in sync) and a caller cannot mutate the registry through it — a
 * write throws under ESM strict mode and is ignored otherwise. `themeIds()`
 * returns a fresh array on every call, so callers may sort/patch their copy.
 *
 * IDS are matched case-insensitively after trimming (" Midnight " == "midnight").
 * Unknown, empty, null, undefined and non-string input all fall back to
 * DEFAULT_THEME_ID (`midnight`); no function in this module ever throws.
 *
 * `DEFAULT_THEME_ID` (`midnight`) reproduces today's hard-coded palette in
 * src/render.ts, so a user who never runs `/theme` sees the same look — with ONE
 * deliberate exception: `user` is 215 (warm peach), not the legacy 111. 111 and
 * `assistant` 110 were both bold slate blue, so the user could not tell their
 * own message from TO's; the whole point of the user→assistant colour split. The
 * reason for picking 215 over the other warm candidates is on the midnight
 * theme below.
 *
 * INVARIANT (test-pinned for EVERY theme): `user` and `assistant` differ in HUE
 * FAMILY, or — for an achromatic theme like `mono` — by a large lightness gap.
 * "Different palette index" is not enough: 111 vs 110 are different indices and
 * a single perceptual colour.
 */

/** Palette indices (0-255, xterm) for each visual role in the TUI. */
export interface ThemeRoles {
	brand: number; // INCEPTION wordmark + logo accent
	accent: number; // primary accent: dialog titles, selected labels
	accentSoft: number; // secondary accent: hints, counters
	text: number; // body text in the conversation
	textDim: number;
	muted: number;
	faint: number; // timestamps, faint glyphs
	rule: number; // frame borders, dividers, rules
	user: number; // the USER's message colour (must be clearly distinct from `assistant`)
	assistant: number; // the TO / assistant message colour
	messageIn: number; // round-table incoming peer message
	messageOut: number; // round-table outgoing peer message
	ok: number;
	warn: number;
	error: number;
	info: number;
	selectionBg: number; // full-width selected-row background
	selectionFg: number; // text on selectionBg
	layer: readonly number[]; // 6-entry agent-layer ramp, L0..L5+
}

export interface Theme {
	surfaces?: { frame: string; conversation: string; map: string };
	id: string;
	name: string;
	description: string;
	roles: ThemeRoles;
}

/**
 * Order of `THEMES` is the `/theme` display order: the default first, then the
 * dark themes, then the two light ones (`daylight` = high contrast for bright
 * terminals, `light` = the soft, low-glare light theme), then `mono`.
 */
const THEMES_SOURCE: Theme[] = [
	{
		id: "midnight",
		name: "Midnight",
		description: "The classic slate-blue look (default)",
		// Mirrors the legacy literals in src/render.ts one-for-one: brand 110,
		// accent 110, layer ramp [255,111,110,109,103,60], assistant 110,
		// messageIn 109, messageOut 103, rule 238, ok 108, warn 180, error 167,
		// selectionBg 236 (+ fg 231 on a selected map row), muted 244, faint
		// 240, text 252, textDim 255.
		//
		// ONE deliberate deviation from the legacy palette: `user` is 215, not
		// the old 111. 111 (135,175,255) and assistant 110 (135,175,215) are
		// both bold slate blue — numerically different, perceptually identical,
		// which is the user's actual complaint (they cannot tell their own
		// message from TO's). 215 (255,175,95) is a warm peach, i.e. hue ~30
		// against assistant's ~210: exactly opposite on the colour wheel, and
		// clearly apart from the other warm-ish roles — warn 180 is a
		// desaturated sand (same hue, much lower chroma and darker), error 167
		// is red (hue 0) and ok 108 is green (hue 120). 215 also out-reads the
		// alternative 179 (215,175,95): 179 sits only one blue-channel step
		// from warn 180, while 215 is brighter (luma ~190) and more saturated,
		// giving the best contrast against the selectionBg 236 row (luma ~48).
		roles: {
			brand: 110,
			accent: 110,
			accentSoft: 109,
			text: 252,
			textDim: 255,
			muted: 244,
			faint: 240,
			rule: 238,
			user: 215,
			assistant: 110,
			messageIn: 109,
			messageOut: 103,
			ok: 108,
			warn: 180,
			error: 167,
			info: 109,
			selectionBg: 236,
			selectionFg: 231,
			layer: [255, 111, 110, 109, 103, 60],
		},
	},
	{
		id: "sunset",
		name: "Sunset",
		description: "Warm dusk oranges and pinks",
		// Warm ramp: cream text over coral/orange accents, dusty rose rules.
		// user is magenta-pink, assistant is coral — different hue families.
		roles: {
			brand: 209,
			accent: 209,
			accentSoft: 215,
			text: 223,
			textDim: 230,
			muted: 180,
			faint: 131,
			rule: 95,
			user: 199,
			assistant: 209,
			messageIn: 210,
			messageOut: 173,
			ok: 114,
			warn: 221,
			error: 203,
			info: 215,
			selectionBg: 236,
			selectionFg: 230,
			layer: [230, 209, 216, 210, 173, 95],
		},
	},
	{
		id: "forest",
		name: "Forest",
		description: "Deep greens and moss",
		roles: {
			brand: 35,
			accent: 35,
			accentSoft: 78,
			text: 194,
			textDim: 231,
			muted: 145,
			faint: 108,
			rule: 65,
			user: 214, // amber-gold, clearly apart from the emerald assistant
			assistant: 35,
			messageIn: 79,
			messageOut: 114,
			ok: 42,
			warn: 179,
			error: 167,
			info: 78,
			selectionBg: 22,
			selectionFg: 231,
			layer: [231, 42, 78, 114, 108, 65],
		},
	},
	{
		id: "violet",
		name: "Violet",
		description: "Purple twilight",
		roles: {
			brand: 141,
			accent: 141,
			accentSoft: 105,
			text: 189,
			textDim: 231,
			muted: 146,
			faint: 103,
			rule: 60,
			user: 45, // cyan, complementary to the violet assistant
			assistant: 141,
			messageIn: 177,
			messageOut: 75,
			ok: 114,
			warn: 221,
			error: 204,
			info: 105,
			selectionBg: 54,
			selectionFg: 231,
			layer: [231, 141, 105, 99, 62, 60],
		},
	},
	{
		id: "amber",
		name: "Amber",
		description: "Amber CRT glow on black",
		roles: {
			brand: 214,
			accent: 214,
			accentSoft: 178,
			text: 222,
			textDim: 230,
			muted: 179,
			faint: 137,
			rule: 94,
			user: 44, // cyan, complementary to the amber assistant
			assistant: 214,
			messageIn: 215,
			messageOut: 228,
			ok: 114,
			warn: 220,
			error: 202,
			info: 178,
			selectionBg: 58,
			selectionFg: 230,
			layer: [230, 220, 214, 178, 137, 94],
		},
	},
	{
		id: "daylight",
		name: "Daylight",
		description: "High contrast for bright terminals",
		// Light-background theme: near-black inks, saturated mid-tones, a light
		// blue selection bar. Everything is dark enough to read on white.
		roles: {
			brand: 26,
			accent: 25,
			accentSoft: 61,
			text: 235,
			textDim: 232,
			muted: 240,
			faint: 244,
			rule: 249,
			user: 125, // deep magenta-crimson
			assistant: 26, // deep blue
			messageIn: 91,
			messageOut: 29,
			ok: 28,
			warn: 130,
			error: 124,
			info: 25,
			selectionBg: 153,
			selectionFg: 233,
			layer: [232, 25, 26, 27, 62, 68],
		},
	},
	{
		id: "light",
		surfaces: { frame: "248;249;252", conversation: "255;255;255", map: "241;243;248" },
		name: "Light",
		description: "Soft paper-white light theme, easy on the eyes",
		// The MODERN light theme (as opposed to `daylight`, which is a HIGH
		// CONTRAST theme for bright terminals: near-black ink, saturated
		// mid-tones). This one is deliberately LOW contrast and calm — soft
		// greys instead of black, a muted violet accent instead of a saturated
		// blue, and a pale periwinkle selection bar instead of a solid fill.
		//
		// Every ink is dark enough to read on white, and every role is a step
		// off the extremes so an all-day session does not glare:
		//   text 235 (38,38,38) 15.13:1 · textDim 242 5.25:1 · muted 245 3.45:1
		//   faint 247 2.68:1 (timestamps, never body copy)
		//   rule 253 (218,218,218) — the ~#E5E7EB border the brief asks for
		//   accent/brand/assistant 98 (135,95,215) 4.52:1 — a violet, not a
		//     primary blue, so it reads as an accent rather than as a link
		//   accentSoft 104 (135,135,215) 3.24:1 — a lighter tint of the accent
		//   user 31 (0,135,175) cyan 4.13:1 — hue 195 against the violet
		//     assistant's 265: different hue families, so the user can tell
		//     their own message from TO's at a glance (the midnight invariant)
		//   ok 28 / warn 130 / error 160 — accessible green / amber / red
		//   selectionBg 146 (175,175,215) with selectionFg 234 (28,28,28)
		//     8.06:1 on the bar; 146 + 1 = 147 is the neutral info band and
		//     146 - 1 = 145 the map's talking row, so the derived chrome stays
		//     neutral instead of turning a hue (146 is the cube's blue-grey).
		//   layer 98→104: violet to blue, LIGHTENING with depth so the ramp
		//     reads as a descent on a white page (all >= 3.24:1 on white).
		//
		// No role is left undefined: all 18 scalars plus the 6-entry ramp.
		roles: {
			brand: 98,
			accent: 98,
			accentSoft: 104,
			text: 235,
			textDim: 242,
			muted: 245,
			faint: 247,
			rule: 253,
			user: 31, // cyan
			assistant: 98, // violet
			messageIn: 61,
			messageOut: 67,
			ok: 28,
			warn: 130,
			error: 160,
			info: 25,
			selectionBg: 146,
			selectionFg: 234,
			layer: [98, 99, 67, 68, 69, 104],
		},
	},
	{
		id: "mono",
		name: "Mono",
		description: "Greyscale, no colour",
		// Pure grey ramp: there is no hue to separate user from assistant, so
		// they separate by LIGHTNESS (255 pure white vs 250 light grey) plus the
		// speaker bar/label the renderer already draws.
		roles: {
			brand: 255,
			accent: 255,
			accentSoft: 250,
			text: 252,
			textDim: 255,
			muted: 244,
			faint: 240,
			rule: 238,
			user: 255,
			assistant: 250,
			messageIn: 247,
			messageOut: 243,
			ok: 252,
			warn: 248,
			error: 255,
			info: 248,
			selectionBg: 238,
			selectionFg: 255,
			layer: [255, 252, 250, 247, 244, 240],
		},
	},
];

/** Freeze a theme and everything reachable through it (roles + layer ramp). */
function freezeTheme(theme: Theme): Theme {
	if (theme.surfaces) Object.freeze(theme.surfaces);
	Object.freeze(theme.roles.layer);
	Object.freeze(theme.roles);
	return Object.freeze(theme);
}

/** Every known theme, in `/theme` display order. Frozen; do not mutate. */
export const THEMES: readonly Theme[] = Object.freeze(THEMES_SOURCE.map(freezeTheme));

/**
 * The theme that reproduces the legacy hard-coded colours (src/render.ts).
 * The default for anyone who never runs `/theme`, and the fallback for every
 * unknown/empty theme id.
 */
export const DEFAULT_THEME_ID: string = "midnight";

/** Internal lookup: normalized id -> theme. */
const THEME_BY_ID: Map<string, Theme> = new Map(THEMES.map((t) => [t.id.toLowerCase(), t]));

/**
 * Normalize arbitrary input to a lookup key: strings are trimmed and
 * lowercased, everything else becomes "" (i.e. "no id").
 */
function normalizeId(id: unknown): string {
	if (typeof id !== "string") return "";
	return id.trim().toLowerCase();
}

/** All theme ids in display order, as a fresh array the caller may keep/sort. */
export function themeIds(): string[] {
	return THEMES.map((t) => t.id);
}

/**
 * Look up a theme. Unknown, empty, null, undefined, wrong-typed or garbage
 * input all return the DEFAULT theme — this never throws.
 *
 * The returned `Theme` is the registry's own deeply frozen object, so callers
 * cannot corrupt the registry through it (a write throws in strict mode).
 */
export function getTheme(id?: string | null): Theme {
	const key = normalizeId(id);
	const found = key ? THEME_BY_ID.get(key) : undefined;
	if (found) return found;
	return THEME_BY_ID.get(DEFAULT_THEME_ID) ?? THEMES[0]!;
}

/** True when `id` names a known theme (case-insensitive, surrounding space ignored). */
export function isValidThemeId(id: unknown): boolean {
	const key = normalizeId(id);
	return key.length > 0 && THEME_BY_ID.has(key);
}

/**
 * Coerce ANY input to a valid theme id: a known id (normalized: trimmed,
 * lowercased) or DEFAULT_THEME_ID. Never throws.
 */
export function resolveThemeId(id?: unknown): string {
	const key = normalizeId(id);
	return THEME_BY_ID.has(key) ? key : DEFAULT_THEME_ID;
}
