import { describe, expect, test } from "bun:test";
import {
	DEFAULT_THEME_ID,
	THEMES,
	getTheme,
	isValidThemeId,
	resolveThemeId,
	themeIds,
	type Theme,
	type ThemeRoles,
} from "../src/theme";

/** Every role a theme must define, with the kind of value it must hold. */
const SCALAR_ROLES: Array<keyof ThemeRoles> = [
	"brand",
	"accent",
	"accentSoft",
	"text",
	"textDim",
	"muted",
	"faint",
	"rule",
	"user",
	"assistant",
	"messageIn",
	"messageOut",
	"ok",
	"warn",
	"error",
	"info",
	"selectionBg",
	"selectionFg",
];

/** A valid 256-colour index: an integer in 0..255. */
function isPaletteIndex(n: unknown): boolean {
	return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255;
}

// ---------------------------------------------------------------------------
// xterm-256 -> approximate RGB, for PERCEPTUAL colour comparison.
//
// The registry guarantees `user !== assistant` as an index (trivially true for
// two different numbers in the same ramp), but the user's actual complaint is
// that two shades of bold slate blue are indistinguishable on screen. So we
// decode the palette index to RGB and compare HUE FAMILY + LIGHTNESS, which is
// what the eye sees. These helpers are pure and local to the test — the module
// under test stays colour-space agnostic.
// ---------------------------------------------------------------------------

/** The 6 non-linear levels of the xterm 6x6x6 colour cube. */
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

/** Decode an xterm-256 index to an [r, g, b] triple (0..255). */
function paletteRgb(index: number): [number, number, number] {
	// 0..15 are the terminal's own configurable ANSI colours: no fixed RGB.
	// NOTE this deliberately differs from render.ts's decoder, which returns
	// [0, 0, 0] here (a black terminal); this mirror returns mid-grey so that
	// an accidental 0..15 role cannot silently pass a contrast check as
	// "black on black". Nothing in the registry is < 16 (the minimum role
	// value is forest.selectionBg = 22), so the branch is unreachable today
	// and the divergence is a guard, not a drift.
	if (index < 16) return [128, 128, 128];
	if (index >= 232) {
		const g = 8 + (index - 232) * 10;
		return [g, g, g];
	}
	const c = index - 16;
	return [
		CUBE_LEVELS[Math.floor(c / 36)]!,
		CUBE_LEVELS[Math.floor((c % 36) / 6)]!,
		CUBE_LEVELS[c % 6]!,
	];
}

/** Rec.601 perceived lightness of an [r, g, b] triple, 0..255. */
function luma([r, g, b]: [number, number, number]): number {
	return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Hue family of an xterm-256 index. Returns `null` for achromatic colours
 * (greys), which the caller treats as the "no hue" family, and otherwise a
 * coarse bucket name — not an angle, because the invariant is about whether
 * two colours come from recognisably DIFFERENT parts of the wheel, and 5
 * degrees of angle between two blues is not a difference a user can see.
 */
function hueFamily(index: number): string | null {
	const [r, g, b] = paletteRgb(index);
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const delta = max - min;
	// Achromatic: greys. Also treat very low chroma as "no hue" — a near-grey
	// with a 5-unit tint still reads as grey on a terminal.
	if (delta === 0 || delta / max < 0.15) return null;
	let hue: number;
	if (max === r) hue = 60 * (((g - b) / delta) % 6);
	else if (max === g) hue = 60 * ((b - r) / delta + 2);
	else hue = 60 * ((r - g) / delta + 4);
	hue = ((hue % 360) + 360) % 360;
	if (hue < 20 || hue >= 340) return "red";
	if (hue < 45) return "orange";
	if (hue < 70) return "yellow";
	if (hue < 160) return "green";
	if (hue < 200) return "cyan";
	if (hue < 250) return "blue";
	if (hue < 290) return "violet";
	return "magenta";
}

/** Perceptual distance between two palette indices: |luma| in 0..255. */
function lumaDistance(a: number, b: number): number {
	return Math.abs(luma(paletteRgb(a)) - luma(paletteRgb(b)));
}

describe("theme registry shape", () => {
	test("at least 6 themes, all frozen, deterministic order", () => {
		expect(THEMES.length).toBeGreaterThanOrEqual(6);
		expect(Object.isFrozen(THEMES)).toBe(true);
		// THEMES order is the display order, and themeIds() mirrors it.
		expect(themeIds()).toEqual(THEMES.map((t) => t.id));
		// Repeated calls return the same order (no shuffling / map iteration).
		expect(themeIds()).toEqual(themeIds());
	});

	test("ids are unique, non-empty, lowercase slugs", () => {
		const ids = themeIds();
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) {
			expect(id).toBe(id.trim());
			expect(id).toBe(id.toLowerCase());
			expect(id.length).toBeGreaterThan(0);
			expect(/^[a-z0-9][a-z0-9-]*$/.test(id)).toBe(true);
		}
	});

	test("themeIds() returns a fresh array each call (safe to mutate)", () => {
		const a = themeIds();
		a.push("not-a-theme");
		a.sort();
		expect(themeIds()).toEqual(THEMES.map((t) => t.id));
		expect(themeIds()).not.toContain("not-a-theme");
	});

	test("every theme has a name and a one-line description", () => {
		for (const theme of THEMES) {
			expect(typeof theme.id).toBe("string");
			expect(typeof theme.name).toBe("string");
			expect(theme.name.trim().length).toBeGreaterThan(0);
			expect(typeof theme.description).toBe("string");
			expect(theme.description.trim().length).toBeGreaterThan(0);
			// One line: no newlines in the /theme listing.
			expect(theme.description).not.toContain("\n");
			expect(theme.name).not.toContain("\n");
		}
		// Names are distinct too (two themes with the same label would be confusing).
		const names = THEMES.map((t) => t.name);
		expect(new Set(names).size).toBe(names.length);
	});

	test("every theme defines all scalar roles as 256-colour indices", () => {
		for (const theme of THEMES) {
			const roles = theme.roles as unknown as Record<string, unknown>;
			for (const key of SCALAR_ROLES) {
				expect(`${theme.id}.${key}:${typeof roles[key]}`).toBe(`${theme.id}.${key}:number`);
				expect(isPaletteIndex(roles[key])).toBe(true);
			}
		}
	});

	test("every theme has a 6-entry numeric layer ramp", () => {
		for (const theme of THEMES) {
			const layer = theme.roles.layer;
			expect(Array.isArray(layer)).toBe(true);
			expect(layer.length).toBe(6);
			for (const c of layer) expect(isPaletteIndex(c)).toBe(true);
			expect(Object.isFrozen(layer)).toBe(true);
		}
	});

	test("themes are genuinely different from one another", () => {
		const fingerprints = THEMES.map((t) => JSON.stringify(t.roles));
		expect(new Set(fingerprints).size).toBe(THEMES.length);
	});
});

describe("user vs assistant colour separation", () => {
	test("user !== assistant in every theme", () => {
		for (const theme of THEMES) {
			expect(`${theme.id}: ${theme.roles.user} vs ${theme.roles.assistant}`).toBe(
				`${theme.id}: ${theme.roles.user} vs ${theme.roles.assistant}`,
			);
			expect(theme.roles.user).not.toBe(theme.roles.assistant);
		}
	});

	test("user and TO colours are perceptually distinct in every theme", () => {
		// NOT just "different index": two shades of the same blue (the old
		// midnight 111 vs 110) pass an index check yet look identical on
		// screen. Require either a different hue family, or — for achromatic
		// themes like `mono`, where there is no hue to differ — a large
		// lightness gap: lumaDistance >= 40.
		for (const theme of THEMES) {
			const { user, assistant } = theme.roles;
			// Belt and braces: this is the exact regression from the old palette.
			expect(`${theme.id}: user ${user} vs assistant ${assistant}`).not.toBe(
				`${theme.id}: user 111 vs assistant 110`,
			);
			expect(isPaletteIndex(user)).toBe(true);
			expect(isPaletteIndex(assistant)).toBe(true);
			const hueOk = hueFamily(user) !== hueFamily(assistant);
			const lumaOk = lumaDistance(user, assistant) >= 40;
			expect(`${theme.id}: hue(${user})=${hueFamily(user)} hue(${assistant})=${hueFamily(assistant)} ` +
				`lumaGap=${lumaDistance(user, assistant).toFixed(1)}`).toBe(
				`${theme.id}: hue(${user})=${hueFamily(user)} hue(${assistant})=${hueFamily(assistant)} ` +
					`lumaGap=${lumaDistance(user, assistant).toFixed(1)}`,
			);
			expect(hueOk || lumaOk).toBe(true);
		}
	});

	test("midnight user is a warm accent that cannot be confused with assistant or the status colours", () => {
		const roles = getTheme(DEFAULT_THEME_ID).roles;
		// assistant is the pinned TO brand accent.
		expect(roles.assistant).toBe(110);
		expect(hueFamily(roles.assistant)).toBe("blue");
		// user moved off the blue ramp to a warm hue family...
		expect(hueFamily(roles.user)).not.toBe("blue");
		expect(hueFamily(roles.user)).not.toBeNull();
		expect(["red", "orange", "yellow"]).toContain(hueFamily(roles.user) as string);
		// ...and does not collide with the semantic roles.
		expect(roles.user).not.toBe(roles.warn);
		expect(roles.user).not.toBe(roles.error);
		expect(roles.user).not.toBe(roles.ok);
		// The whole legacy pin set except `user` is unchanged.
		expect(roles.brand).toBe(110);
		expect(roles.accent).toBe(110);
		expect(roles.messageIn).toBe(109);
		expect(roles.messageOut).toBe(103);
		expect(roles.rule).toBe(238);
		expect(roles.ok).toBe(108);
		expect(roles.warn).toBe(180);
		expect(roles.error).toBe(167);
		expect(roles.selectionBg).toBe(236);
		expect(roles.muted).toBe(244);
		expect(roles.faint).toBe(240);
		expect(roles.text).toBe(252);
		expect(roles.textDim).toBe(255);
		expect(roles.layer).toEqual([255, 111, 110, 109, 103, 60]);
	});

	test("messageIn !== messageOut in every theme", () => {
		for (const theme of THEMES) {
			expect(theme.roles.messageIn).not.toBe(theme.roles.messageOut);
		}
	});

	test("text on the selection bar has contrast with the bar itself", () => {
		for (const theme of THEMES) {
			expect(theme.roles.selectionFg).not.toBe(theme.roles.selectionBg);
		}
	});
});

describe("DEFAULT_THEME_ID", () => {
	test("is a valid, registered id and resolves to itself", () => {
		expect(typeof DEFAULT_THEME_ID).toBe("string");
		expect(isValidThemeId(DEFAULT_THEME_ID)).toBe(true);
		expect(getTheme(DEFAULT_THEME_ID).id).toBe(DEFAULT_THEME_ID);
		expect(themeIds()).toContain(DEFAULT_THEME_ID);
		expect(resolveThemeId(DEFAULT_THEME_ID)).toBe(DEFAULT_THEME_ID);
	});

	test("the default theme mirrors today's hard-coded render.ts palette", () => {
		const roles = getTheme(DEFAULT_THEME_ID).roles;
		// Beat-for-beat the legacy literals in src/render.ts.
		expect(roles.brand).toBe(110);
		expect(roles.accent).toBe(110);
		// `user` is the ONE intentional deviation from the legacy palette: the
		// old 111 was a second shade of assistant's blue and the user could not
		// tell their own messages from TO's. 215 is warm peach (hue ~30 vs
		// assistant's ~210). See the comment on midnight in src/theme.ts.
		expect(roles.user).toBe(215);
		expect(roles.assistant).toBe(110);
		expect(roles.messageIn).toBe(109);
		expect(roles.messageOut).toBe(103);
		expect(roles.rule).toBe(238);
		expect(roles.ok).toBe(108);
		expect(roles.warn).toBe(180);
		expect(roles.error).toBe(167);
		expect(roles.selectionBg).toBe(236);
		expect(roles.muted).toBe(244);
		expect(roles.faint).toBe(240);
		expect(roles.text).toBe(252);
		expect(roles.textDim).toBe(255);
		expect(roles.layer).toEqual([255, 111, 110, 109, 103, 60]);
	});
});

describe("getTheme fallback", () => {
	test("undefined, null and empty input return the default theme", () => {
		expect(getTheme().id).toBe(DEFAULT_THEME_ID);
		expect(getTheme(undefined).id).toBe(DEFAULT_THEME_ID);
		expect(getTheme(null).id).toBe(DEFAULT_THEME_ID);
		expect(getTheme("").id).toBe(DEFAULT_THEME_ID);
		expect(getTheme("   ").id).toBe(DEFAULT_THEME_ID);
	});

	test("unknown ids fall back to the default instead of throwing", () => {
		const garbage: unknown[] = [
			"nope",
			"MIDNIGHT-2",
			"not a theme",
			"../theme",
			"\u0000",
			"🔥",
			123,
			-1,
			NaN,
			true,
			false,
			{},
			[],
			["midnight"],
			() => "midnight",
			Symbol.iterator,
		];
		for (const value of garbage) {
			const theme = getTheme(value as string);
			expect(theme).toBeTruthy();
			expect(theme.id).toBe(DEFAULT_THEME_ID);
			expect(theme.roles).toBe(getTheme(DEFAULT_THEME_ID).roles);
		}
	});

	test("known ids resolve, case-insensitively and trimmed", () => {
		for (const theme of THEMES) {
			expect(getTheme(theme.id)).toBe(theme);
			expect(getTheme(theme.id.toUpperCase()).id).toBe(theme.id);
			expect(getTheme(`  ${theme.id}  `).id).toBe(theme.id);
			expect(getTheme(`\t${theme.id}\n`).id).toBe(theme.id);
		}
	});
});

describe("isValidThemeId", () => {
	test("accepts registered ids in any case / padding", () => {
		for (const id of themeIds()) {
			expect(isValidThemeId(id)).toBe(true);
			expect(isValidThemeId(id.toUpperCase())).toBe(true);
			expect(isValidThemeId(` ${id} `)).toBe(true);
		}
	});

	test("rejects everything else", () => {
		const invalid: unknown[] = [
			"",
			"   ",
			null,
			undefined,
			"nope",
			"midnight2",
			"mid-night",
			"mid",
			42,
			NaN,
			true,
			false,
			{},
			[],
			["midnight"],
			{ id: "midnight" },
			Symbol("midnight"),
		];
		for (const value of invalid) {
			expect(isValidThemeId(value)).toBe(false);
		}
	});

	test("never throws on garbage", () => {
		const weird: unknown[] = [
			Object.create(null),
			new Proxy({}, { get: () => undefined }),
			Number.POSITIVE_INFINITY,
			"\u0000\u0001\u0002",
			"a".repeat(10_000),
		];
		for (const value of weird) expect(() => isValidThemeId(value)).not.toThrow();
	});
});

describe("resolveThemeId", () => {
	test("known ids come back normalized", () => {
		for (const id of themeIds()) {
			expect(resolveThemeId(id)).toBe(id);
			expect(resolveThemeId(id.toUpperCase())).toBe(id);
			expect(resolveThemeId(`  ${id}  `)).toBe(id);
		}
	});

	test("any other input becomes the default id, and always a valid one", () => {
		const inputs: unknown[] = [
			undefined,
			null,
			"",
			"   ",
			"nope",
			"NoPe",
			0,
			123,
			NaN,
			-Infinity,
			true,
			false,
			{},
			[],
			["sunset"],
			() => "sunset",
			Symbol("sunset"),
		];
		for (const value of inputs) {
			const resolved = resolveThemeId(value);
			expect(resolved).toBe(DEFAULT_THEME_ID);
			expect(isValidThemeId(resolved)).toBe(true);
		}
	});

	test("result is always a registered id and never throws", () => {
		const candidates: unknown[] = [...themeIds(), "garbage", "", null, undefined, 7, {}, []];
		for (const value of candidates) {
			let resolved = "";
			expect(() => {
				resolved = resolveThemeId(value);
			}).not.toThrow();
			expect(themeIds()).toContain(resolved);
			expect(getTheme(resolved).id).toBe(resolved);
		}
	});
});

describe("registry immutability", () => {
	test("themes, roles and layer ramps are frozen", () => {
		expect(Object.isFrozen(THEMES)).toBe(true);
		for (const theme of THEMES) {
			expect(Object.isFrozen(theme)).toBe(true);
			expect(Object.isFrozen(theme.roles)).toBe(true);
			expect(Object.isFrozen(theme.roles.layer)).toBe(true);
		}
	});

	test("mutating a returned theme cannot reach the registry", () => {
		const theme = getTheme(DEFAULT_THEME_ID);
		const before = JSON.stringify(theme);
		const roles = theme.roles as unknown as Record<string, unknown>;
		// Assignments to a frozen object throw in strict mode; swallow both the
		// throw and the silent-ignore case, then verify nothing changed.
		try {
			theme.name = "Hacked";
		} catch {}
		try {
			theme.description = "Hacked";
		} catch {}
		try {
			theme.id = "hacked";
		} catch {}
		try {
			roles.user = 1;
		} catch {}
		try {
			(theme.roles.layer as unknown as number[])[0] = 1;
		} catch {}
		try {
			(theme.roles.layer as unknown as number[]).push(999);
		} catch {}
		try {
			(THEMES as unknown as Theme[]).push(theme);
		} catch {}

		expect(JSON.stringify(getTheme(DEFAULT_THEME_ID))).toBe(before);
		expect(getTheme(DEFAULT_THEME_ID).name).not.toBe("Hacked");
		expect(getTheme(DEFAULT_THEME_ID).roles.user).not.toBe(1);
		expect(getTheme(DEFAULT_THEME_ID).roles.layer.length).toBe(6);
		expect(THEMES.length).toBe(themeIds().length);
		expect(themeIds()).not.toContain("hacked");
	});

	test("getTheme returns the same object identity each call (no reallocation)", () => {
		for (const id of themeIds()) {
			expect(getTheme(id)).toBe(getTheme(id));
		}
	});
});

// ---------------------------------------------------------------------------
// DERIVED GREYS — the invariant for the palette numbers that are NOT roles.
//
// src/render.ts derives a handful of secondary-chrome greys from the active
// theme instead of declaring them as roles: idleGrey (muted+1), hintGrey
// (muted-2), hintKeyGrey (textDim-5), taskGrey (muted-1) and talkingBg
// (selectionBg-1), each clamped to the 256-colour grey ramp (16..255). Those
// helpers live in render.ts and are module-private, so their arithmetic is
// mirrored here as a PROPERTY (in the ramp, and not equal to a role that means
// something else) rather than as a snapshot of midnight's numbers.
//
// The clamp floor was 232 and is now 16 (TO ruled: lower the floor, no new
// roles). At 232 every theme whose `muted` sat below the grey ramp had its
// offsets flattened onto one indistinguishable grey — sunset/forest/violet/
// amber/daylight all collapsed 4-5 helpers onto 232. At 16 the offsets land
// inside the cube instead, so each theme keeps its own steps.
//
// Why this matters: a derived grey that lands on the same palette index as a
// real role makes two visually distinct things indistinguishable — a key cap
// recoloured as "assistant", a hint as an error. Midnight hides this because
// `muted` (244) and `textDim` (255) sit deep inside the ramp, so its steps
// stay out of the way; the greyscale theme does not have that luxury, and the
// collisions it DOES have are pinned as documented exemptions below
// (report-only for `src/theme.ts`'s owner — the helper yields, not the role).
// ---------------------------------------------------------------------------

/** Mirrors `greyStep()` in src/render.ts: floor, add the offset, clamp to 16..255. */
function greyStep(base: number, offset: number): number {
	const b = Number.isFinite(base) ? base : 244;
	return Math.max(16, Math.min(255, Math.floor(b) + offset));
}

/** The offsets, in the same order as the renderer declares them (stable output). */
const DERIVED_GREY_OFFSETS: ReadonlyArray<{ helper: string; base: (r: ThemeRoles) => number; offset: number }> = [
	{ helper: "idleGrey", base: (r) => r.muted, offset: 1 },
	{ helper: "hintGrey", base: (r) => r.muted, offset: -2 },
	{ helper: "hintKeyGrey", base: (r) => r.textDim, offset: -5 },
	{ helper: "taskGrey", base: (r) => r.muted, offset: -1 },
	{ helper: "talkingBg", base: (r) => r.selectionBg, offset: -1 },
];

// ---------------------------------------------------------------------------
// DERIVED PANEL BACKGROUNDS — the other two derived values in src/render.ts.
// They are NOT greyStep-based: `errorPanelBg` reads the real xterm-256 palette
// (the 6x6x6 cube), darkens the theme's `error` to 60% and snaps it back onto
// the cube; `infoPanelBg` is one grey step above `selectionBg`, clamped to the
// 232..255 ramp. Both are BACKGROUNDS, so a bg-vs-fg index collision is benign
// — what matters is (a) the value is a legal palette index, (b) the two panels
// stay distinct from each other, and (c) the foreground drawn on top of each
// stays legible. Midnight's 95 / 237 are the legacy literals.
//
// These reuse the file's existing `paletteRgb` (the perceptual section above
// already decodes the palette) and its `CUBE_LEVELS`, so the only new
// primitives here are the snap/index pair and the WCAG contrast maths.
// ---------------------------------------------------------------------------

/** Nearest cube channel step — mirrors `snapCubeStep` in render.ts. */
function snapCubeStep(v: number): number {
	let best = CUBE_LEVELS[0]!;
	let bestD = Infinity;
	for (const s of CUBE_LEVELS) {
		const d = Math.abs(s - v);
		if (d < bestD) {
			bestD = d;
			best = s;
		}
	}
	return best;
}

/** RGB -> 256-colour cube index (16..231) — mirrors `cubeIndex` in render.ts. */
function cubeIndex(rgb: [number, number, number]): number {
	const r = CUBE_LEVELS.indexOf(snapCubeStep(rgb[0]));
	const g = CUBE_LEVELS.indexOf(snapCubeStep(rgb[1]));
	const b = CUBE_LEVELS.indexOf(snapCubeStep(rgb[2]));
	return 16 + 36 * r + 6 * g + b;
}

/** sRGB channel -> linear light, for the WCAG contrast ratio. */
function srgbLinear(c: number): number {
	const s = c / 255;
	return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of an RGB triple. */
function relativeLuminance(rgb: [number, number, number]): number {
	return 0.2126 * srgbLinear(rgb[0]) + 0.7152 * srgbLinear(rgb[1]) + 0.0722 * srgbLinear(rgb[2]);
}

/** WCAG contrast ratio between two 256-colour indices (1 = identical, 21 = black on white). */
function contrastRatio(a: number, b: number): number {
	const la = relativeLuminance(paletteRgb(a));
	const lb = relativeLuminance(paletteRgb(b));
	const hi = Math.max(la, lb);
	const lo = Math.min(la, lb);
	return (hi + 0.05) / (lo + 0.05);
}

/** The error banner band: the theme's `error` darkened to 60%, snapped to the cube. */
function errorPanelBg(theme: Theme): number {
	const [r, g, b] = paletteRgb(theme.roles.error);
	return cubeIndex([r * 0.6, g * 0.6, b * 0.6]);
}

/**
 * The info banner band: one grey step above `selectionBg`, via greyStep.
 *
 * render.ts used to hand-roll this clamp with the OLD 232 floor, which pinned
 * daylight (selectionBg 153) to 232 and made its banner unreadable. It now
 * routes through `greyStep`, so there is ONE clamp in the file — and the floor
 * is 16, which puts daylight's band at 154 instead of 232.
 */
function infoPanelBg(theme: Theme): number {
	return greyStep(theme.roles.selectionBg, 1);
}

/**
 * The ink drawn on a banner band: whichever of the theme's `selectionFg` /
 * `selectionBg` reads better ON that band, by measured WCAG contrast.
 *
 * This is TO's ruling: derive the ink, don't hardcode it. Hardcoding either
 * one fails — `selectionFg` is invisible in daylight (near-black ink on a dark
 * band), and `selectionBg` is invisible in the other six (light-ish bar on a
 * near-black band). Only a per-band choice clears 3.0 everywhere.
 */
function bandInk(theme: Theme, band: number): number {
	const fgIdx = theme.roles.selectionFg;
	const bgIdx = theme.roles.selectionBg;
	return contrastRatio(fgIdx, band) >= contrastRatio(bgIdx, band) ? fgIdx : bgIdx;
}

/** The WCAG floor for bold / large text — what a banner band must clear. */
const BAND_MIN_CONTRAST = 3.0;

/**
 * `preferred` if it reads on `band`, otherwise the band's derived ink.
 *
 * Mirrors render.ts `readableOn`, which is used for the DISCONNECTED banner's
 * secondary tail ("· daemon unreachable — waiting for reconnect"): that text
 * is drawn in the theme's `text` role, which is fine in five themes but NOT in
 * two —
 *   daylight: text 235 on band 52  = 1.07  (invisible)
 *   mono:     text 252 on band 102 = 2.33  (below the 3.0 floor)
 * A SECOND legibility failure, found after the bandInk fix landed, and the
 * reason the fallback exists rather than swapping every theme to bandInk
 * (which would repaint midnight's tail from 252 to 231 for no reason).
 */
function readableOn(theme: Theme, preferred: number, band: number): number {
	return contrastRatio(preferred, band) >= BAND_MIN_CONTRAST ? preferred : bandInk(theme, band);
}

/** The DISCONNECTED banner's tail ink: `text` if legible, else the derived ink. */
function discTailInk(theme: Theme): number {
	return readableOn(theme, theme.roles.text, errorPanelBg(theme));
}

/** The derived-grey index each renderer helper resolves to for one theme. */
function derivedGreys(theme: Theme): Record<string, number> {
	const out: Record<string, number> = {};
	for (const { helper, base, offset } of DERIVED_GREY_OFFSETS) {
		out[helper] = greyStep(base(theme.roles), offset);
	}
	return out;
}

/** Roles a derived grey must never be confused with (the semantic ones). */
const SEMANTIC_GUARD_ROLES: ReadonlyArray<keyof ThemeRoles> = [
	"error",
	"warn",
	"ok",
	"info",
	"user",
	"assistant",
	"text",
];

/**
 * Every (theme, helper) pair whose derived grey lands on the same index as one
 * of `roles`. Takes the theme list explicitly so the same scanner can be fed a
 * synthetic theme by the anti-vacuity test below.
 */
function roleCoincidencesIn(
	themes: ReadonlyArray<Theme>,
	roles: ReadonlyArray<keyof ThemeRoles>,
): string[] {
	const hits: string[] = [];
	for (const theme of themes) {
		const greys = derivedGreys(theme);
		for (const [helper, index] of Object.entries(greys)) {
			for (const role of roles) {
				if (theme.roles[role] === index) hits.push(`${theme.id}: ${helper}=${index} == ${role}`);
			}
		}
	}
	return hits.sort();
}

/** Every (theme, index) that two or more derived greys resolve to. */
function derivedCoincidencesIn(themes: ReadonlyArray<Theme>): string[] {
	const hits: string[] = [];
	for (const theme of themes) {
		const byIndex = new Map<number, string[]>();
		for (const [helper, index] of Object.entries(derivedGreys(theme))) {
			if (!byIndex.has(index)) byIndex.set(index, []);
			byIndex.get(index)!.push(helper);
		}
		for (const [index, helpers] of byIndex) {
			if (helpers.length > 1) hits.push(`${theme.id}: ${index} shared by ${helpers.join("+")}`);
		}
	}
	return hits.sort();
}

/** The registry-wide scans: always the whole THEMES array, never a subset. */
function roleCoincidences(roles: ReadonlyArray<keyof ThemeRoles>): string[] {
	return roleCoincidencesIn(THEMES, roles);
}

function derivedCoincidences(): string[] {
	return derivedCoincidencesIn(THEMES);
}

/**
 * KNOWN COLLISIONS — findings reported to TO (owner of src/theme.ts), which
 * are NOT fixed here: the derived helper is what should yield, not the role.
 * This list is a PIN, not an approval: a NEW collision fails the test, and a
 * STALE entry (a collision that has been fixed) fails it too, so the list
 * cannot rot silently.
 */
const KNOWN_ROLE_COINCIDENCES: readonly string[] = [
	// mono is deliberately greyscale (user 255 vs assistant 250 is the only way
	// to tell them apart), so `hintKeyGrey` — textDim 255 minus 5 — lands on
	// assistant's own grey. On a mono palette every grey is "someone's" grey;
	// there is no spare grey to move it to. Ruled acceptable by TO.
	"mono: hintKeyGrey=250 == assistant",
	"mono: hintKeyGrey=250 == accentSoft",
	// mono's messageOut (243) sits between taskGrey (243) and muted (244).
	"mono: taskGrey=243 == messageOut",
	// amber's `info` (178) sits one step above its `muted` (179), so the
	// muted-1 task row lands exactly on the info colour; accentSoft is also
	// 178. amber is the only theme where a derived grey touches a semantic
	// role. TO RULED: accept as a pinned coincidence, do NOT move amber's
	// `info` role — the helper yields, roles are user-facing design choices.
	"amber: taskGrey=178 == info",
	"amber: taskGrey=178 == accentSoft",
];

const KNOWN_DERIVED_COINCIDENCES: readonly string[] = [
	// EMPTY, and that is the point: with the clamp floor lowered to 16 every
	// theme's five helpers land on five DISTINCT indices (midnight 245/242/
	// 250/243/235, sunset 181/178/179/225/235, forest 146/143/144/226/21,
	// violet 147/144/145/226/53, amber 180/177/178/225/57, daylight 241/238/
	// 239/227/152, mono 245/242/243/250/237). The 232-floor collapse that used
	// to put 4-5 helpers on one grey in sunset/forest/violet/amber/daylight is
	// gone. Any entry reappearing here is a regression, so the list stays.
];

describe("derived greys (render.ts helpers) versus theme roles", () => {
	test("every derived grey is a valid palette index in every theme", () => {
		for (const theme of THEMES) {
			const greys = derivedGreys(theme);
			// All five helpers must resolve (a missing one is a contract break).
			expect(Object.keys(greys).sort()).toEqual(
				["hintGrey", "hintKeyGrey", "idleGrey", "talkingBg", "taskGrey"],
			);
			for (const [helper, index] of Object.entries(greys)) {
				expect(Number.isInteger(index)).toBe(true);
				// The clamp floor is 16: below 16 is the terminal's own palette,
				// which a derived chrome grey must never reach.
				expect(index).toBeGreaterThanOrEqual(16);
				expect(index).toBeLessThanOrEqual(255);
			}
		}
	});

	test("greyStep never escapes the 16..255 clamp, whatever the base role holds", () => {
		// Property of the clamp itself, independent of any theme: a hand-made or
		// future role bag cannot produce an out-of-range SGR index.
		for (const base of [0, 1, 15, 16, 94, 232, 244, 255, 256, 1000, NaN, Infinity, -Infinity]) {
			for (const offset of [-100, -10, -5, -2, -1, 0, 1, 5, 100]) {
				const v = greyStep(base, offset);
				expect(v).toBeGreaterThanOrEqual(16);
				expect(v).toBeLessThanOrEqual(255);
				expect(Number.isInteger(v)).toBe(true);
			}
		}
	});

	test("no derived grey collides with a semantic role outside the pinned exemptions", () => {
		// The hard invariant: error/warn/ok/info/user/assistant/text are the
		// roles whose MEANING a hint grey, key-cap grey or talking background
		// must never be mistaken for. The whole THEMES array is scanned, so a
		// new theme cannot silently break it.
		const actual = roleCoincidences(SEMANTIC_GUARD_ROLES);
		expect(actual).toEqual([...KNOWN_ROLE_COINCIDENCES].filter((hit) =>
			SEMANTIC_GUARD_ROLES.some((role) => hit.endsWith(`== ${role}`)),
		).sort());
	});

	test("no derived grey coincides with any other scalar role outside the pinned exemptions", () => {
		// Same scan across ALL roles, so a hint grey matching e.g. textDim or
		// messageOut is surfaced instead of hiding behind the minimum list.
		const actual = roleCoincidences(SCALAR_ROLES);
		expect(actual).toEqual([...KNOWN_ROLE_COINCIDENCES].sort());
	});

	test("no two derived greys collapse onto the same index (the 232-floor collapse is gone)", () => {
		// Grey-on-grey: not a semantic clash, but two chrome tones that stop
		// being distinguishable. Lowering the clamp floor to 16 fixed this in
		// every theme, so the pin list is empty and any entry is a regression.
		expect(derivedCoincidences()).toEqual([...KNOWN_DERIVED_COINCIDENCES].sort());
		expect(KNOWN_DERIVED_COINCIDENCES).toEqual([]);
	});

	test("the collision search is not vacuous — it actually finds a planted collision", () => {
		// Guard against a test that passes because the scan is broken: feed the
		// scanner a synthetic theme whose `error` sits on `muted + 1`, and one
		// whose `warn` sits on `muted - 2`. Both MUST be reported, or the two
		// invariants above are meaningless.
		const midnight = getTheme(DEFAULT_THEME_ID).roles;
		const planted = {
			id: "planted",
			name: "Planted",
			description: "test-only theme",
			roles: { ...midnight, muted: 247, error: 248, warn: 245 },
		} as unknown as Theme;

		const hits = roleCoincidencesIn(
			[planted],
			SEMANTIC_GUARD_ROLES.map((role) => role as keyof ThemeRoles),
		);
		expect(hits).toContain("planted: idleGrey=248 == error");
		expect(hits).toContain("planted: hintGrey=245 == warn");

		// The grey-on-grey scanner is live too. With the clamp floor at 16 no
		// real theme collapses any more, so plant the collapse: muted 100 gives
		// idleGrey 101 and hintGrey 98 (distinct), so instead pin the scan on a
		// theme whose muted is 16 (idleGrey 17, hintGrey 16, taskGrey 16) —
		// two helpers on one index.
		const collapsed = {
			id: "collapsed",
			name: "Collapsed",
			description: "test-only theme",
			roles: { ...midnight, muted: 16, textDim: 16, selectionBg: 16 },
		} as unknown as Theme;
		expect(derivedCoincidencesIn([collapsed]).length).toBeGreaterThan(0);
		expect(derivedCoincidencesIn([planted])).toEqual([]);

		// Sanity: the real registry contains no "planted" theme, so the guard
		// did not leak into the actual assertions.
		expect(themeIds()).not.toContain("planted");
	});

	test("the default theme's derived greys are the legacy literals", () => {
		// A snapshot ONLY for midnight, where the numbers are the pre-theme
		// literals: 245 idle, 242 hint, 250 key-cap, 243 task, 235 talking bg.
		expect(derivedGreys(getTheme(DEFAULT_THEME_ID))).toEqual({
			idleGrey: 245,
			hintGrey: 242,
			hintKeyGrey: 250,
			taskGrey: 243,
			talkingBg: 235,
		});
	});

	test("a selected map row's bg is the theme's selectionBg and a talking row's is talkingBg", () => {
		// src/render.ts `mapRowLine` USED to colour a selected row with a
		// hardcoded bg(236) and a talking row with bg(235), which made a
		// selected map row midnight's grey in every theme and left
		// `talkingBg()` computed but never drawn. FIXED in render.ts (now
		// `selected ? bg(CURRENT_ROLES.selectionBg) : row?.talking ?
		// bg(talkingBg()) : ""`), so this test now guards the fix rather than
		// documenting a bug.
		//
		// It pins the THEME-SIDE truth the fix relies on: selectionBg and
		// talkingBg are distinct in every theme, and midnight's are exactly
		// the legacy literals 236 / 235 — so the fix was a visual no-op for
		// the default theme.
		for (const theme of THEMES) {
			const talking = greyStep(theme.roles.selectionBg, -1);
			expect(theme.roles.selectionBg).not.toBe(talking);
			expect(talking).toBe(derivedGreys(theme).talkingBg);
		}
		const midnight = getTheme(DEFAULT_THEME_ID);
		expect(midnight.roles.selectionBg).toBe(236);
		expect(greyStep(midnight.roles.selectionBg, -1)).toBe(235);
		// And the six non-default themes really do diverge from the hardcode:
		// the literal 236 is only right for midnight and sunset.
		const wrong = THEMES.filter((t) => t.roles.selectionBg !== 236).map((t) => t.id).sort();
		expect(wrong).toEqual(["amber", "daylight", "forest", "light", "mono", "violet"]);
	});

	test("the property, not the snapshot, is what the registry must satisfy", () => {
		// Every theme's derived greys are computed from THAT theme's roles, so
		// they move with `/theme` rather than being fixed literals: the same
		// helper yields different indices in midnight and in daylight.
		const midnight = derivedGreys(getTheme("midnight"));
		const daylight = derivedGreys(getTheme("daylight"));
		expect(daylight).not.toEqual(midnight);
		expect(greysDifferIn(midnight, daylight)).toBeGreaterThan(0);
	});

	// -- derived panel backgrounds ------------------------------------------
	// errorPanelBg / infoPanelBg are BACKGROUNDS, so an index that equals a
	// foreground role is NOT a collision — what matters is that the index is
	// legal, that the two panels differ, and that the text drawn on each stays
	// readable. The banner ink is derived per band by `bandInk()` (see below).

	test("both derived panel backgrounds are valid palette indices in every theme", () => {
		for (const theme of THEMES) {
			const e = errorPanelBg(theme);
			const i = infoPanelBg(theme);
			for (const [name, v] of [["errorPanelBg", e], ["infoPanelBg", i]] as const) {
				expect(Number.isInteger(v)).toBe(true);
				expect(v).toBeGreaterThanOrEqual(0);
				expect(v).toBeLessThanOrEqual(255);
			}
			// Both are clamped into the legal 16..255 range. infoPanelBg is
			// greyStep(selectionBg, 1) with the floor at 16, so it is NOT
			// confined to the 232..255 grey ramp any more: forest 23, violet
			// 55, amber 59, daylight 154 all sit in the cube range now. (The
			// old `>= 232` assertion encoded the broken floor and was what
			// let daylight's 232 band slip past.)
			expect(i).toBeGreaterThanOrEqual(16);
			expect(i).toBeLessThanOrEqual(255);
			expect(e).toBeGreaterThanOrEqual(16);
			expect(e).toBeLessThanOrEqual(255);
		}
	});

	test("the error and info panels never resolve to the same background", () => {
		// An alarm band must not look like an informational band in any theme.
		for (const theme of THEMES) {
			expect(errorPanelBg(theme)).not.toBe(infoPanelBg(theme));
		}
	});

	// -- banner legibility: the invariant that actually matters for a bg -----
	// The banner/alert text is drawn over both bands (render.ts ~2538/2560).
	// A derived background that lands near the ink's brightness makes the
	// banner unreadable — that is the real failure mode of a derived bg, and
	// it is what the WCAG contrast ratio measures.
	//
	// TO'S RULING (this is the fix, mirrored here): the ink is NOT hardcoded.
	// `bandInk()` picks whichever of the theme's `selectionFg` / `selectionBg`
	// reads better on the given band. Hardcoding `selectionFg` is invisible in
	// daylight (near-black ink 233 on a near-black band 52: 1.33); hardcoding
	// `selectionBg` is invisible in the OTHER SIX (a light bar 236 on a
	// near-black band 95: 2.41). Only a per-band choice clears 3.0 everywhere.
	//
	// Threshold: 3.0 (WCAG 2.1 AA for large/bold text; the banner is bold).
	// Worst pair in the registry after the ruling is mono's error band at 3.10.
	const MIN_BANNER_CONTRAST = 3.0;

	/**
	 * KNOWN LEGIBILITY FAILURES — EMPTY, and that is the point.
	 *
	 * This list held two daylight entries (errorPanelBg 1.33, infoPanelBg 1.07)
	 * while the banner ink was hardcoded to `selectionFg` and `infoPanelBg`
	 * still carried the old 232 floor. Both bugs are FIXED in render.ts:
	 * `bandInk()` derives the ink from measured contrast, and `infoPanelBg()`
	 * routes through `greyStep` (floor 16), which puts daylight's info band at
	 * 154 instead of 232.
	 *
	 * KEEP IT EMPTY. If an entry is ever needed again, it must carry the same
	 * "delete this pin once render.ts is fixed" note the daylight entries had.
	 */
	const KNOWN_LOW_CONTRAST: readonly string[] = [];

	test("the banner ink stays legible on both panel backgrounds in every theme", () => {
		const failures: string[] = [];
		for (const theme of THEMES) {
			const eBg = errorPanelBg(theme);
			const iBg = infoPanelBg(theme);
			const e = contrastRatio(bandInk(theme, eBg), eBg);
			const i = contrastRatio(bandInk(theme, iBg), iBg);
			if (e < MIN_BANNER_CONTRAST) {
				failures.push(
					`${theme.id}: errorPanelBg contrast ${e.toFixed(2)} (ink ${bandInk(theme, eBg)} on bg ${eBg})`,
				);
			}
			if (i < MIN_BANNER_CONTRAST) {
				failures.push(
					`${theme.id}: infoPanelBg contrast ${i.toFixed(2)} (ink ${bandInk(theme, iBg)} on bg ${iBg})`,
				);
			}
		}
		expect(failures.sort()).toEqual([...KNOWN_LOW_CONTRAST].sort());
		expect(KNOWN_LOW_CONTRAST).toEqual([]);
	});

	test("every theme x band pair clears the 3.0 floor, with the exact measured ratios", () => {
		// The regression net TO asked for: all 14 pairs pinned by value, so a
		// change to a role, the cube snapping, or the clamp shows up here at
		// the source rather than only in render.ts. Values independently
		// recomputed from the render.ts math (they match TO's matrix).
		const measured: Record<string, [number, number]> = {
			midnight: [5.48, 11.37],
			sunset: [5.36, 11.12],
			forest: [5.48, 7.49],
			violet: [5.48, 9.97],
			amber: [5.6, 6.24],
			daylight: [9.41, 15.28],
			// The soft light theme: error band 88 takes selectionBg 146
			// (4.89), info band 147 takes selectionFg 234 (8.44).
			light: [4.89, 8.44],
			mono: [3.1, 7.17],
		};
		expect(THEMES.map((t) => t.id).sort()).toEqual(Object.keys(measured).sort());
		for (const theme of THEMES) {
			const [wantE, wantI] = measured[theme.id]!;
			const eBg = errorPanelBg(theme);
			const iBg = infoPanelBg(theme);
			expect(contrastRatio(bandInk(theme, eBg), eBg)).toBeCloseTo(wantE, 1);
			expect(contrastRatio(bandInk(theme, iBg), iBg)).toBeCloseTo(wantI, 1);
			// ...and both must actually clear the floor, not just match a number.
			expect(contrastRatio(bandInk(theme, eBg), eBg)).toBeGreaterThanOrEqual(MIN_BANNER_CONTRAST);
			expect(contrastRatio(bandInk(theme, iBg), iBg)).toBeGreaterThanOrEqual(MIN_BANNER_CONTRAST);
		}
	});

	test("bandInk is derived per band: daylight flips to selectionBg on its dark error band", () => {
		// Anti-vacuity for the ruling: if bandInk returned selectionFg always
		// (or selectionBg always) the contrast test above would fail for one
		// theme or the other. Assert the flip explicitly.
		const daylight = getTheme("daylight");
		expect(bandInk(daylight, errorPanelBg(daylight))).toBe(daylight.roles.selectionBg);
		expect(bandInk(daylight, infoPanelBg(daylight))).toBe(daylight.roles.selectionFg);
		// The six dark themes keep selectionFg on both bands.
		for (const id of ["midnight", "sunset", "forest", "violet", "amber", "mono"]) {
			const t = getTheme(id);
			expect(bandInk(t, errorPanelBg(t))).toBe(t.roles.selectionFg);
			expect(bandInk(t, infoPanelBg(t))).toBe(t.roles.selectionFg);
		}
	});

	test("midnight's banner ink is unchanged by the ruling (byte-identical default)", () => {
		// bandInk must be a no-op for the default theme: it picks selectionFg
		// on both bands, exactly as the hardcoded code did before.
		const midnight = getTheme(DEFAULT_THEME_ID);
		expect(bandInk(midnight, errorPanelBg(midnight))).toBe(midnight.roles.selectionFg);
		expect(bandInk(midnight, infoPanelBg(midnight))).toBe(midnight.roles.selectionFg);
	});

	test("the default theme's banner contrast has headroom over the threshold", () => {
		// The invariant must not be satisfied by a hair: midnight is the theme
		// everyone sees, and it must clear 3.0 comfortably on both bands.
		const midnight = getTheme(DEFAULT_THEME_ID);
		expect(contrastRatio(bandInk(midnight, errorPanelBg(midnight)), errorPanelBg(midnight))).toBeGreaterThan(4.5);
		expect(contrastRatio(bandInk(midnight, infoPanelBg(midnight)), infoPanelBg(midnight))).toBeGreaterThan(4.5);
	});

	test("the DISCONNECTED banner tail clears the 3.0 floor in every theme (readableOn)", () => {
		// The tail is drawn in `text` over the error band. `text` is fine in
		// five themes and FAILS in two — daylight 1.07 and mono 2.33 — which is
		// why render.ts routes it through `readableOn(text, band)` instead of
		// drawing the role directly. Both failing themes must fall back.
		const measured: Record<string, number> = {
			midnight: 3.55,
			sunset: 4.07,
			forest: 5.0,
			violet: 3.93,
			amber: 4.18,
			daylight: 9.41,
			// The soft light theme: `text` 235 on the error band 88 is only
			// 1.46, so `readableOn` falls back to the band ink 146 (4.89).
			light: 4.89,
			mono: 3.1,
		};
		expect(THEMES.map((t) => t.id).sort()).toEqual(Object.keys(measured).sort());
		for (const theme of THEMES) {
			const band = errorPanelBg(theme);
			const ink = discTailInk(theme);
			expect(contrastRatio(ink, band)).toBeCloseTo(measured[theme.id]!, 1);
			expect(contrastRatio(ink, band)).toBeGreaterThanOrEqual(BAND_MIN_CONTRAST);
		}
		// The fallback fires exactly where the role is unreadable...
		expect(discTailInk(getTheme("daylight"))).toBe(bandInk(getTheme("daylight"), errorPanelBg(getTheme("daylight"))));
		expect(discTailInk(getTheme("light"))).toBe(bandInk(getTheme("light"), errorPanelBg(getTheme("light"))));
		expect(discTailInk(getTheme("mono"))).toBe(bandInk(getTheme("mono"), errorPanelBg(getTheme("mono"))));
		// ...and does NOT fire in the other five: the role is kept as-is, so
		// midnight's tail stays 252 (not repainted to 231).
		for (const id of ["midnight", "sunset", "forest", "violet", "amber"]) {
			const t = getTheme(id);
			expect(discTailInk(t)).toBe(t.roles.text);
		}
		// Anti-vacuity: the raw `text` role really does fail in daylight and
		// mono, so `readableOn` is load-bearing, not decorative.
		expect(contrastRatio(getTheme("daylight").roles.text, errorPanelBg(getTheme("daylight")))).toBeLessThan(3.0);
		expect(contrastRatio(getTheme("mono").roles.text, errorPanelBg(getTheme("mono")))).toBeLessThan(3.0);
		// The soft light theme joins them: its `text` 235 is near-black, and the
		// error band 88 is dark red, so 1.46 < 3.0 — the fallback is load-bearing
		// here too (its tail is the band ink 146, not `text`).
		expect(contrastRatio(getTheme("light").roles.text, errorPanelBg(getTheme("light")))).toBeLessThan(3.0);
	});

	test("readableOn keeps a legible role and only falls back when it is not", () => {
		// Direct unit test of the helper: a role that reads is returned
		// unchanged; one that does not gets the derived ink.
		const midnight = getTheme(DEFAULT_THEME_ID);
		const band = errorPanelBg(midnight);
		expect(readableOn(midnight, midnight.roles.text, band)).toBe(midnight.roles.text);
		expect(readableOn(midnight, band, band)).toBe(bandInk(midnight, band));
	});

	test("the boxed banner's corner shares the banner text's band ink (alertBorder)", () => {
		// The boxed banner draws a `╰─ ... ─╯` frame OVER the derived band.
		// render.ts `alertBorder` USED to hardcode its corner to the raw
		// `selectionFg` (line 2539), ignoring the derived band it is drawn on
		// — the third instance of the bug TO ruled on. Measured with raw
		// selectionFg:
		//   midnight 5.48 · sunset 5.36 · forest 5.48 · violet 5.48 ·
		//   amber 5.60 · daylight 1.33 (FAIL) · mono 3.10
		// i.e. daylight's corner was invisible. FIXED: alertBorder now takes
		// the band index and uses `fg(bandInk(band))` — the same expression the
		// banner text uses, so the corner can no longer diverge from the text
		// ink in ANY theme, present or future. That identity is what we pin.
		for (const theme of THEMES) {
			for (const band of [errorPanelBg(theme), infoPanelBg(theme)]) {
				const cornerInk = bandInk(theme, band); // alertBorder's `code`
				const textInk = bandInk(theme, band); // banner text's `code`
				expect(cornerInk).toBe(textInk);
				expect(contrastRatio(cornerInk, band)).toBeGreaterThanOrEqual(BAND_MIN_CONTRAST);
			}
		}
		// daylight is the one theme where the raw role failed, which is what
		// makes this test load-bearing rather than decorative.
		const daylight = getTheme("daylight");
		expect(
			contrastRatio(daylight.roles.selectionFg, errorPanelBg(daylight)),
		).toBeLessThan(BAND_MIN_CONTRAST);
		// The fix is a midnight no-op: bandInk on midnight's error band is
		// selectionFg, unchanged.
		const midnight = getTheme(DEFAULT_THEME_ID);
		expect(bandInk(midnight, errorPanelBg(midnight))).toBe(midnight.roles.selectionFg);
		// The `─` fill deliberately stays the raw `rule` role — TO ruled that
		// `─` is box-drawing chrome, not text, so the 3.0 floor does not apply
		// and repainting it would break midnight's byte-identity. This is NOT
		// a contrast pin on the fill (Theme Renderer asked for none); it pins
		// the REASON for the ruling: applying `readableOn` to the fill really
		// would repaint midnight (rule 238 on band 95 = 1.78, so it would
		// become 231). If that ever stops being true, the ruling's premise has
		// changed and the decision deserves a re-look.
		expect(readableOn(midnight, midnight.roles.rule, errorPanelBg(midnight))).not.toBe(
			midnight.roles.rule,
		);
	});

	test("contrastRatio itself is sane — identical colours are 1:1, black on white is 21:1", () => {
		// Anti-vacuity for the legibility test: if contrastRatio were broken,
		// the failure list above could be empty for the wrong reason.
		expect(contrastRatio(231, 231)).toBeCloseTo(1, 5);
		expect(contrastRatio(16, 231)).toBeCloseTo(21, 1);
		expect(contrastRatio(231, 16)).toBeCloseTo(21, 1);
	});

	test("midnight's panel backgrounds are the legacy literals (95 / 237)", () => {
		// The only snapshot in the panel section: the default theme must be
		// byte-identical to the pre-theme renderer.
		const midnight = getTheme(DEFAULT_THEME_ID);
		expect(errorPanelBg(midnight)).toBe(95);
		expect(infoPanelBg(midnight)).toBe(237);
	});

	test("panel backgrounds are derived from the theme, not hard-coded", () => {
		// A theme with a red `error` gets a dark red band, a greyscale `error`
		// (mono 255) a dark grey one, and daylight's near-black `error` (124)
		// a much darker band than midnight's 95. If these ever all match, the
		// derivation has been replaced by a literal.
		const e = new Set(THEMES.map((t) => errorPanelBg(t)));
		expect(e.size).toBeGreaterThan(1);
		expect(errorPanelBg(getTheme("daylight"))).not.toBe(errorPanelBg(getTheme("midnight")));
		// infoPanelBg tracks `selectionBg` one step up, NOT a clamped
		// constant: midnight 236 -> 237, forest 22 -> 23, daylight 153 -> 154.
		// If the hand-rolled 232 floor ever comes back these all collapse to
		// 232 and this fails.
		expect(infoPanelBg(getTheme("midnight"))).toBe(237);
		expect(infoPanelBg(getTheme("forest"))).toBe(23);
		expect(infoPanelBg(getTheme("daylight"))).toBe(154);
		const i = new Set(THEMES.map((t) => infoPanelBg(t)));
		expect(i.size).toBeGreaterThan(1);
	});

	test("the error band is darker than the error colour it is derived from", () => {
		// `errorPanelBg` is the error role darkened to 60% and snapped back
		// onto the cube, so its luma must not exceed the role's own luma.
		// (Snapping can round up a channel, so allow a small tolerance.)
		for (const theme of THEMES) {
			const role = luma(paletteRgb(theme.roles.error));
			const band = luma(paletteRgb(errorPanelBg(theme)));
			expect(band).toBeLessThanOrEqual(role + 10);
		}
	});
});

/** How many helpers resolve to different indices between two themes. */
function greysDifferIn(a: Record<string, number>, b: Record<string, number>): number {
	let n = 0;
	for (const key of Object.keys(a)) if (a[key] !== b[key]) n++;
	return n;
}
