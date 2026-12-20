import { describe, expect, test } from "bun:test";
import {
	DEFAULT_MENU_HINT,
	DEFAULT_MENU_HINT_NOSEARCH,
	clampMenuSelection,
	menuWindow,
	renderMenu,
	type MenuItem,
	type MenuRoles,
	type MenuSpec,
} from "../src/menu";
import { bg, fg, strWidth, stripAnsi } from "../src/format";
import { getTheme } from "../src/theme";
import type { ModelPickerItem, ModelPickerState } from "../src/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SESSIONS: MenuSpec = {
	title: "Sessions",
	items: [
		{ id: "s1", label: "sf50134 · hello", hint: "2026-12-18 12:01", active: true },
		{ id: "s2", label: "s0e5848 · toolchain windows", hint: "2026-12-17 09:30" },
		{ id: "s3", label: "s9zzzz · a much longer session title that will not fit", hint: "long hint" },
		{ id: "s4", label: "s7aaaa · short" },
		{ id: "s5", label: "s6bbbb · last one" },
	],
	selected: 1,
	query: "s",
};

/** A long list, so the windowed scrolling path is exercised. */
function longSpec(selected: number): MenuSpec {
	const items: MenuItem[] = [];
	for (let i = 0; i < 40; i++) {
		items.push({ id: `i${i}`, label: `item-${i}`, hint: `hint ${i}` });
	}
	return { title: "Long list", items, selected };
}

const THEMES: MenuSpec = {
	title: "Select theme",
	items: [
		{ id: "midnight", label: "midnight", hint: "dark blue terminal", active: true, group: "dark" },
		{ id: "daybreak", label: "daybreak", hint: "light background", group: "light" },
	],
	selected: 0,
};

/** Plain text of a line, padding stripped, for readable assertions. */
function plain(line: string): string {
	return stripAnsi(line).trimEnd();
}

/** Inner text of a bordered row: side rails and padding removed. */
function rowText(line: string): string {
	return plain(line)
		.replace(/^│\s?/, "")
		.replace(/\s?│$/, "")
		.trim();
}

function assertShape(lines: string[], width: number, rows: number): void {
	expect(lines.length).toBe(rows);
	for (const line of lines) {
		expect(strWidth(line)).toBe(width);
		// Every line ends with an SGR reset (possibly after trailing padding).
		expect(line.endsWith("\x1b[0m")).toBe(true);
	}
}

// ---------------------------------------------------------------------------
// Dimensions
// ---------------------------------------------------------------------------

describe("renderMenu dimensions", () => {
	const widths = [17, 33, 80, 200];
	const heights = [3, 5, 12];

	for (const width of widths) {
		for (const rows of heights) {
			test(`exactly ${rows} lines of width ${width}`, () => {
				assertShape(renderMenu(SESSIONS, width, rows), width, rows);
				assertShape(renderMenu(THEMES, width, rows), width, rows);
				assertShape(renderMenu(longSpec(20), width, rows), width, rows);
				assertShape(renderMenu({ title: "Empty", items: [], selected: 0 }, width, rows), width, rows);
			});
		}
	}

	test("every width from 1..120 renders width-exact lines", () => {
		for (let w = 1; w <= 120; w++) {
			for (const rows of [1, 2, 3, 5, 9]) {
				const lines = renderMenu(SESSIONS, w, rows);
				expect(lines.length).toBe(rows);
				for (const line of lines) expect(strWidth(line)).toBe(w);
			}
		}
	});

	test("long/emoji/wide labels keep the width exact", () => {
		const spec: MenuSpec = {
			title: "Wide 标题 🎨 test",
			items: [
				{ label: "日本語のラベル", hint: "ヒント" },
				{ label: "emoji 🎨 row", hint: "🧪 hint" },
				{ label: "tab\tand\nnewline", hint: "hint" },
			],
			selected: 0,
		};
		for (const w of [17, 33, 80]) assertShape(renderMenu(spec, w, 6), w, 6);
	});

	test("border glyphs, corners and side rails are present", () => {
		const lines = renderMenu(SESSIONS, 80, 6);
		const top = lines[0]!;
		const bottom = lines[lines.length - 1]!;
		expect(plain(top)).toContain("╭");
		expect(plain(top)).toContain("╮");
		expect(plain(top)).toContain("─");
		expect(plain(bottom)).toContain("╰");
		expect(plain(bottom)).toContain("╯");
		for (const line of lines.slice(1, -1)) {
			expect(plain(line).startsWith("│")).toBe(true);
			expect(plain(line).endsWith("│")).toBe(true);
		}
	});
});

// ---------------------------------------------------------------------------
// Top border: title + search slot
// ---------------------------------------------------------------------------

describe("top border", () => {
	test("title appears when there is room", () => {
		for (const w of [33, 80, 200]) {
			expect(plain(renderMenu(SESSIONS, w, 6)[0]!)).toContain("Sessions");
		}
	});

	test("query renders as `search: <q>` in the top border", () => {
		const top = plain(renderMenu(SESSIONS, 80, 6)[0]!);
		expect(top).toContain("search: s");
	});

	test("empty query shows the dim ` search… ` placeholder", () => {
		const spec: MenuSpec = { ...SESSIONS, query: undefined };
		const top = plain(renderMenu(spec, 80, 6)[0]!);
		expect(top).toContain("search…");
		expect(top).not.toContain("search:");
		// The placeholder is dim (fg 240), the filled query is bright (fg 255).
		expect(renderMenu(spec, 80, 6)[0]!).toContain("\x1b[38;5;240m");
		expect(renderMenu(SESSIONS, 80, 6)[0]!).toContain("\x1b[38;5;255m");
	});

	test("narrow widths drop the search slot instead of truncating the title", () => {
		const top = plain(renderMenu(SESSIONS, 17, 5)[0]!);
		expect(top).toContain("Sessions");
		expect(top).not.toContain("search");
	});

	test("a very long query is truncated but the border stays exact", () => {
		const spec: MenuSpec = { ...SESSIONS, query: "q".repeat(120) };
		assertShape(renderMenu(spec, 40, 5), 40, 5);
	});
});

// ---------------------------------------------------------------------------
// Selection highlight
// ---------------------------------------------------------------------------

describe("selection highlight", () => {
	const HL = bg(236); // "\x1b[48;5;236m"

	test("only the selected row carries the full-width bg(236) highlight", () => {
		const lines = renderMenu(SESSIONS, 80, 8);
		const highlighted = lines.filter((l) => l.includes(HL));
		expect(highlighted.length).toBe(1);
		// selected = 1 -> the second body row (line index 2: top border, row 0, row 1)
		expect(lines[2]!).toContain(HL);
		expect(plain(lines[2]!)).toContain("▸");
		expect(plain(lines[2]!)).toContain("s0e5848");
	});

	test("the highlight spans the whole inner width, not just the text", () => {
		const line = renderMenu(SESSIONS, 80, 8)[2]!;
		// Every non-escape run between `│ ` and ` │` is background-painted, so the
		// padding after the label is inside the highlight too (base re-applied
		// after each reset by renderSegs).
		const plainLine = stripAnsi(line);
		expect(plainLine.trimEnd().endsWith("│")).toBe(true);
		const afterLabel = plainLine.slice(plainLine.indexOf("09:30") + 5, -1);
		expect(afterLabel.length).toBeGreaterThan(10);
		expect(afterLabel.trim()).toBe("");
		// The trailing padding sits after the last reset of the row content, so the
		// bg is re-applied: `\x1b[0m\x1b[48;5;236m` must precede the padding run.
		expect(line).toContain(`${HL}`.slice(0, 0) + HL);
		expect(line.lastIndexOf(HL)).toBeGreaterThan(line.indexOf("09:30"));
	});

	test("unselected rows have no background highlight", () => {
		const lines = renderMenu(SESSIONS, 80, 8);
		expect(lines[1]!).not.toContain(HL);
		expect(lines[3]!).not.toContain(HL);
	});

	test("an out-of-range selection is clamped to a real row", () => {
		const high = renderMenu({ ...SESSIONS, selected: 99 }, 80, 8);
		expect(high.filter((l) => l.includes(HL)).length).toBe(1);
		expect(plain(high[5]!)).toContain("s6bbbb");
		const low = renderMenu({ ...SESSIONS, selected: -7 }, 80, 8);
		expect(low.filter((l) => l.includes(HL)).length).toBe(1);
		expect(plain(low[1]!)).toContain("sf50134");
	});

	test("the `●` active marker is rendered and its column is reserved", () => {
		const lines = renderMenu(SESSIONS, 80, 8);
		expect(plain(lines[1]!)).toContain("●");
		expect(plain(lines[2]!)).not.toContain("●");
		// Labels stay aligned: the gutter + dot columns are the same width.
		const l1 = plain(lines[1]!);
		const l2 = plain(lines[2]!);
		expect(l1.indexOf("sf50134") - 2).toBe(l2.indexOf("s0e5848") - 2);
	});
});

// ---------------------------------------------------------------------------
// Windowed scrolling
// ---------------------------------------------------------------------------

describe("menuWindow", () => {
	test("centres the selection", () => {
		expect(menuWindow(40, 20, 10)).toEqual({ start: 15, end: 25 });
		expect(menuWindow(40, 0, 10)).toEqual({ start: 0, end: 10 });
		expect(menuWindow(40, 39, 10)).toEqual({ start: 30, end: 40 });
	});

	test("clamps at both ends", () => {
		expect(menuWindow(40, 1, 10)).toEqual({ start: 0, end: 10 });
		expect(menuWindow(40, 2, 1)).toEqual({ start: 2, end: 3 });
		expect(menuWindow(40, 100, 10)).toEqual({ start: 30, end: 40 });
		expect(menuWindow(40, -5, 10)).toEqual({ start: 0, end: 10 });
	});

	test("no scrolling when everything fits", () => {
		expect(menuWindow(3, 0, 10)).toEqual({ start: 0, end: 3 });
		expect(menuWindow(10, 5, 10)).toEqual({ start: 0, end: 10 });
		expect(menuWindow(0, 0, 10)).toEqual({ start: 0, end: 0 });
	});

	test("degenerate arguments never throw", () => {
		expect(menuWindow(0, 5, 0)).toEqual({ start: 0, end: 0 });
		expect(menuWindow(5, 0, 0).start).toBe(0);
		expect(menuWindow(5, 3, -4)).toEqual({ start: 3, end: 4 });
		expect(menuWindow(NaN as unknown as number, 0, 4)).toEqual({ start: 0, end: 0 });
	});

	test("the window always contains the clamped selection", () => {
		for (const count of [1, 2, 7, 40]) {
			for (const rows of [1, 2, 3, 5, 10]) {
				for (let sel = -2; sel <= count + 2; sel++) {
					const w = menuWindow(count, sel, rows);
					const clamped = clampMenuSelection(sel, count);
					expect(w.start).toBeGreaterThanOrEqual(0);
					expect(w.end).toBeLessThanOrEqual(count);
					expect(w.end - w.start).toBeLessThanOrEqual(rows);
					expect(w.start).toBeLessThanOrEqual(clamped);
					expect(clamped).toBeLessThan(w.end);
				}
			}
		}
	});
});

describe("clampMenuSelection", () => {
	test("clamps into range and returns 0 when empty", () => {
		expect(clampMenuSelection(0, 0)).toBe(0);
		expect(clampMenuSelection(9, 0)).toBe(0);
		expect(clampMenuSelection(-3, 0)).toBe(0);
		expect(clampMenuSelection(-1, 5)).toBe(0);
		expect(clampMenuSelection(3, 5)).toBe(3);
		expect(clampMenuSelection(5, 5)).toBe(4);
		expect(clampMenuSelection(999, 5)).toBe(4);
		expect(clampMenuSelection(2.9, 5)).toBe(2);
		expect(clampMenuSelection(NaN as unknown as number, 5)).toBe(0);
	});
});

describe("scrolling in the rendered dialog", () => {
	test("the selected item stays on screen and is the highlighted row", () => {
		const spec = longSpec(20);
		const lines = renderMenu(spec, 60, 8);
		assertShape(lines, 60, 8);
		const body = lines.slice(1, -1);
		expect(body.length).toBe(6);
		const marked = body.filter((l) => l.includes(bg(236)));
		expect(marked.length).toBe(1);
		expect(plain(marked[0]!)).toContain("item-20");
		// Centred: start = 20 - floor(6/2) = 17
		expect(plain(body[0]!)).toContain("item-17");
		expect(plain(body[5]!)).toContain("item-22");
	});

	test("scrolling to the ends clamps the window", () => {
		const first = renderMenu(longSpec(0), 60, 8);
		expect(plain(first[1]!)).toContain("item-0");
		const last = renderMenu(longSpec(39), 60, 8);
		const body = last.slice(1, -1);
		expect(plain(body[5]!)).toContain("item-39");
		expect(body.filter((l) => l.includes(bg(236))).length).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Bottom border: hint + counter
// ---------------------------------------------------------------------------

describe("bottom border", () => {
	test("carries the default hint and the N/M counter", () => {
		const bottom = plain(renderMenu(SESSIONS, 80, 8).slice(-1)[0]!);
		expect(bottom).toContain(DEFAULT_MENU_HINT);
		expect(bottom).toContain("2/5");
	});

	test("a custom hint is used instead of the default", () => {
		const spec: MenuSpec = { ...SESSIONS, hint: "Enter open · Esc close" };
		const bottom = plain(renderMenu(spec, 80, 8).slice(-1)[0]!);
		expect(bottom).toContain("Enter open · Esc close");
		expect(bottom).not.toContain(DEFAULT_MENU_HINT);
		expect(bottom).toContain("2/5");
	});

	test("narrow dialogs fall back to the short hint", () => {
		const bottom = plain(renderMenu(SESSIONS, 33, 8).slice(-1)[0]!);
		expect(bottom).not.toContain(DEFAULT_MENU_HINT);
		expect(bottom).toContain("↑↓");
		expect(bottom).toContain("2/5");
	});

	test("empty lists show 0/0", () => {
		const bottom = plain(renderMenu({ title: "Sessions", items: [], selected: 3 }, 80, 5).slice(-1)[0]!);
		expect(bottom).toContain("0/0");
	});

	test("the counter tracks the clamped selection", () => {
		const bottom = plain(renderMenu({ ...SESSIONS, selected: 99 }, 80, 12).slice(-1)[0]!);
		expect(bottom).toContain("5/5");
	});
});

// ---------------------------------------------------------------------------
// Empty state
// ---------------------------------------------------------------------------

describe("empty items", () => {
	test("renders the default dim italic placeholder and never throws", () => {
		const lines = renderMenu({ title: "Sessions", items: [], selected: 0 }, 60, 5);
		assertShape(lines, 60, 5);
		const body = plain(lines[1]!);
		expect(body).toContain("nothing to show");
		expect(lines[1]!).toContain("\x1b[3m"); // italic
		expect(lines[1]!).toContain("\x1b[38;5;244m"); // dim grey
	});

	test("emptyText overrides the placeholder", () => {
		const lines = renderMenu(
			{ title: "Select theme", items: [], selected: 0, emptyText: "no themes installed" },
			60,
			5,
		);
		expect(plain(lines[1]!)).toContain("no themes installed");
	});

	test("no row is highlighted when the list is empty", () => {
		const lines = renderMenu({ title: "Sessions", items: [], selected: 2 }, 60, 5);
		expect(lines.some((l) => l.includes(bg(236)))).toBe(false);
	});

	test("missing/odd spec fields degrade gracefully", () => {
		const lines = renderMenu({ title: "", items: undefined as unknown as MenuItem[], selected: NaN }, 40, 4);
		assertShape(lines, 40, 4);
		const lines2 = renderMenu(null as unknown as MenuSpec, 40, 4);
		assertShape(lines2, 40, 4);
	});
});

// ---------------------------------------------------------------------------
// Group headings
// ---------------------------------------------------------------------------

describe("group headings", () => {
	const grouped: MenuSpec = {
		title: "Select theme",
		items: [
			{ id: "midnight", label: "midnight", hint: "dark blue terminal", active: true, group: "dark" },
			{ id: "nord", label: "nord", hint: "cool grey", group: "dark" },
			{ id: "daybreak", label: "daybreak", hint: "light background", group: "light" },
		],
		selected: 0,
	};

	test("a heading is printed once per run, above its first item", () => {
		const lines = renderMenu(grouped, 60, 8);
		assertShape(lines, 60, 8);
		const body = lines.slice(1, -1).map(rowText);
		expect(body[0]).toBe("dark");
		expect(body[1]).toContain("midnight");
		expect(body[2]).toContain("nord");
		expect(body[3]).toBe("light");
		expect(body[4]).toContain("daybreak");
		// `dark` is printed once, not once per item.
		expect(body.filter((l) => l === "dark").length).toBe(1);
	});

	test("heading rows are dim and never highlighted", () => {
		const lines = renderMenu(grouped, 60, 8);
		const heading = lines[1]!;
		expect(heading).toContain("\x1b[38;5;242m");
		expect(heading).not.toContain(bg(236));
		expect(heading).not.toContain("▸");
	});

	test("items without a group get no heading", () => {
		const body = renderMenu(SESSIONS, 80, 10).slice(1, -1).map(rowText);
		// 5 items in 8 item rows: the trailing rows are pure padding, no headings.
		expect(body.length).toBe(8);
		expect(body[0]).toContain("sf50134");
		expect(body[4]).toContain("s6bbbb");
		for (let i = 5; i < 8; i++) expect(body[i]).toBe("");
	});

	test("group headings are dropped on narrow dialogs, items remain", () => {
		const lines = renderMenu(grouped, 20, 6);
		assertShape(lines, 20, 6);
		const body = lines.slice(1, -1).map(plain);
		expect(body.some((l) => l.trim() === "dark")).toBe(false);
		expect(body.some((l) => l.includes("midnight"))).toBe(true);
	});

	test("group rows count towards the item row budget and the selection stays visible", () => {
		// 2 item rows + headings would overflow, so the window advances.
		const lines = renderMenu(grouped, 60, 4);
		assertShape(lines, 60, 4);
		expect(lines.some((l) => l.includes(bg(236)))).toBe(true);
		for (const sel of [0, 1, 2]) {
			const l = renderMenu({ ...grouped, selected: sel }, 60, 4);
			assertShape(l, 60, 4);
			const marked = l.filter((x) => x.includes(bg(236)));
			expect(marked.length).toBe(1);
			expect(plain(marked[0]!)).toContain(grouped.items[sel]!.label);
		}
	});

	test("groups with many items stay width-exact at every height", () => {
		const items: MenuItem[] = [];
		for (let i = 0; i < 12; i++) {
			items.push({ label: `row ${i}`, hint: `h${i}`, group: `g${Math.floor(i / 4)}` });
		}
		const spec: MenuSpec = { title: "Grouped", items, selected: 7 };
		for (const w of [17, 33, 80, 200]) {
			for (const r of [3, 5, 12]) assertShape(renderMenu(spec, w, r), w, r);
		}
	});
});

// ---------------------------------------------------------------------------
// Degenerate sizes
// ---------------------------------------------------------------------------

describe("degenerate sizes", () => {
	test("rows < 3 still returns a well-formed array", () => {
		for (const rows of [1, 2]) {
			const lines = renderMenu(SESSIONS, 40, rows);
			expect(lines.length).toBe(rows);
			for (const l of lines) expect(strWidth(l)).toBe(40);
		}
	});

	test("rows <= 0 returns an empty array", () => {
		expect(renderMenu(SESSIONS, 40, 0)).toEqual([]);
		expect(renderMenu(SESSIONS, 40, -3)).toEqual([]);
	});

	test("width <= 0 never throws", () => {
		for (const w of [0, -1, -40]) {
			const lines = renderMenu(SESSIONS, w, 4);
			expect(lines.length).toBe(4);
			for (const l of lines) expect(strWidth(l)).toBe(0);
		}
	});

	test("tiny widths stay width-exact", () => {
		for (const w of [1, 2, 3, 4, 5, 6, 7, 8, 9, 12]) {
			for (const r of [3, 5]) {
				const lines = renderMenu(SESSIONS, w, r);
				expect(lines.length).toBe(r);
				for (const l of lines) expect(strWidth(l)).toBe(w);
			}
		}
	});

	test("non-finite width/rows never throw", () => {
		expect(renderMenu(SESSIONS, NaN, 4).length).toBe(4);
		expect(renderMenu(SESSIONS, Infinity, 4).length).toBe(4);
		expect(renderMenu(SESSIONS, 40, NaN)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Purity + parity with the /models dialog
// ---------------------------------------------------------------------------

describe("purity", () => {
	test("repeated calls are byte-identical and do not mutate the spec", () => {
		const spec: MenuSpec = JSON.parse(JSON.stringify(SESSIONS));
		const snapshot = JSON.stringify(spec);
		const a = renderMenu(spec, 80, 8);
		const b = renderMenu(spec, 80, 8);
		expect(a).toEqual(b);
		expect(JSON.stringify(spec)).toBe(snapshot);
		expect(renderMenu(SESSIONS, 80, 8).join("\n")).not.toContain("NaN");
	});
});

describe("parity with the /models dialog", () => {
	// `renderModelPicker` is module-private in src/render.ts, so parity is checked
	// structurally: build a MenuSpec from a ModelPickerState and assert that the
	// dialog grammar matches what renderModelPicker draws — the same rounded
	// border glyph set (`╭ ╮ ╰ ╯ │ ─`), the same title text, the same dim ` search… `
	// placeholder, the same ` bg(236)` selection highlight and the same
	// bottom-border ` N/M ` counter.
	const picker: ModelPickerState = {
		query: "",
		selected: 0,
		items: [
			{ provider: "anthropic", model: "claude-opus-4", active: true, source: "live" },
			{ provider: "openai", model: "gpt-4o", source: "cache" },
			{ provider: "google", model: "gemini-2.5-pro" },
		] as ModelPickerItem[],
	};

	function specFromPicker(state: ModelPickerState): MenuSpec {
		return {
			title: "Select model",
			items: state.items.map((it) => ({
				label: `${it.provider}/${it.model}`,
				hint: it.active ? "active" : it.source,
				group: it.provider,
				active: it.active === true,
				id: `${it.provider}/${it.model}`,
			})),
			selected: state.selected,
			query: state.query,
		};
	}

	test("same border glyphs, title text and search placeholder", () => {
		const lines = renderMenu(specFromPicker(picker), 80, 8);
		const glyphs = new Set(stripAnsi(lines.join("\n")).replace(/[^\u2500-\u257f]/g, ""));
		for (const g of ["╭", "╮", "╰", "╯", "│", "─"]) expect(glyphs.has(g)).toBe(true);
		const top = plain(lines[0]!);
		expect(top).toContain("Select model");
		expect(top).toContain("search…");
		for (const line of lines.slice(1, -1)) {
			expect(plain(line).startsWith("│")).toBe(true);
			expect(plain(line).endsWith("│")).toBe(true);
		}
	});

	test("same selection highlight, active marker and N/M counter", () => {
		const lines = renderMenu(specFromPicker(picker), 80, 8);
		expect(lines.filter((l) => l.includes(bg(236))).length).toBe(1);
		// Row 0 is the `anthropic` heading, so the hit row is line index 2.
		expect(rowText(lines[1]!)).toBe("anthropic");
		expect(rowText(lines[2]!)).toContain("●");
		expect(rowText(lines[2]!)).toContain("anthropic/claude-opus-4");
		expect(plain(lines.slice(-1)[0]!)).toContain("1/3");
	});

	test("the same query is echoed in the top border", () => {
		const spec = specFromPicker({ ...picker, query: "claude opus" });
		const top = plain(renderMenu(spec, 100, 8)[0]!);
		expect(top).toContain("search: claude opus");
	});

	test("provider/model labels render like the picker's rows", () => {
		const body = renderMenu(specFromPicker(picker), 100, 10).slice(1, -1).map(plain);
		expect(body.join("\n")).toContain("anthropic/claude-opus-4");
		expect(body.join("\n")).toContain("openai/gpt-4o");
		expect(body.join("\n")).toContain("google/gemini-2.5-pro");
	});
});

// ---------------------------------------------------------------------------
// The three menus the TUI wires against this module
// ---------------------------------------------------------------------------

describe("caller shapes", () => {
	test("session list (SessionPickerState -> MenuSpec)", () => {
		const state = {
			items: [
				{ id: "sabc123", title: "Palette test" },
				{ id: "sdef456", title: "A second session with a fairly long title" },
			],
			selected: 0,
		};
		const spec: MenuSpec = {
			title: "Sessions",
			items: state.items.map((s) => ({ id: s.id, label: s.title, active: s.id === "sabc123" })),
			selected: state.selected,
		};
		const lines = renderMenu(spec, 80, 6);
		assertShape(lines, 80, 6);
		expect(plain(lines[1]!)).toContain("Palette test");
		expect(plain(lines[2]!)).toContain("second session");
		expect(lines.slice(-1)[0]!).toContain("1/2");
	});

	test("theme list with groups", () => {
		const lines = renderMenu(THEMES, 80, 6);
		assertShape(lines, 80, 6);
		const body = lines.slice(1, -1).map(rowText);
		expect(body[0]).toBe("dark");
		expect(body.join("\n")).toContain("midnight");
		expect(body.join("\n")).toContain("daybreak");
	});
});

// ---------------------------------------------------------------------------
// searchable: false — no search slot in the top border
// ---------------------------------------------------------------------------

describe("searchable: false", () => {
	// The command palette pins `╭─ ◆ COMMANDS ─+╮` (test/render.test.ts) and the
	// /sessions picker is not filterable, so those callers must be able to opt out
	// of the ` search… ` slot entirely.
	const palette: MenuSpec = {
		title: "◆ COMMANDS",
		items: [
			{ id: "/theme", label: "/theme", hint: "switch colour theme" },
			{ id: "/sessions", label: "/sessions", hint: "resume a session" },
		],
		selected: 0,
		searchable: false,
	};

	test("draws no search slot and no placeholder", () => {
		const lines = renderMenu(palette, 80, 6);
		assertShape(lines, 80, 6);
		const top = plain(lines[0]!);
		expect(top).not.toContain("search");
		expect(top).not.toContain("…");
		expect(top.startsWith("╭─ ◆ COMMANDS ─")).toBe(true);
		expect(top.endsWith("╮")).toBe(true);
		// Only rule glyphs between the title and the right cap.
		const middle = top.slice("╭─ ◆ COMMANDS ".length, -1);
		expect(/^─+$/.test(middle)).toBe(true);
	});

	test("an explicit query is ignored, not rendered", () => {
		const lines = renderMenu({ ...palette, query: "the" }, 80, 6);
		assertShape(lines, 80, 6);
		expect(plain(lines[0]!)).not.toContain("the");
		expect(plain(lines[0]!)).not.toContain("search");
	});

	test("default is searchable (unchanged behaviour)", () => {
		const withDefault = plain(renderMenu({ ...palette, searchable: undefined }, 80, 6)[0]!);
		expect(withDefault).toContain("search…");
		const explicitTrue = plain(renderMenu({ ...palette, searchable: true }, 80, 6)[0]!);
		expect(explicitTrue).toBe(withDefault);
	});

	test("body and counter are identical; only the borders differ", () => {
		const off = renderMenu(palette, 80, 6);
		const on = renderMenu({ ...palette, searchable: true }, 80, 6);
		expect(off.length).toBe(on.length);
		// body rows are untouched
		expect(off.slice(1, -1)).toEqual(on.slice(1, -1));
		// the N/M counter is untouched
		const pos = (l: string): string => (stripAnsi(l).match(/\d+\/\d+/) ?? [""])[0]!;
		expect(pos(off[off.length - 1]!)).toBe(pos(on[on.length - 1]!));
		expect(pos(off[off.length - 1]!)).toBe("1/2");
	});

	test("the default hint drops 'type to search' when there is no search slot", () => {
		// A non-searchable menu must not advertise a search it cannot do.
		const wide = plain(renderMenu(palette, 100, 6).at(-1)!);
		expect(wide).not.toContain("type to search");
		expect(wide).toContain(DEFAULT_MENU_HINT_NOSEARCH);
		// the searchable default is unchanged
		const searchable = plain(renderMenu({ ...palette, searchable: true }, 100, 6).at(-1)!);
		expect(searchable).toContain(DEFAULT_MENU_HINT);
	});

	test("an explicit hint always wins over either default", () => {
		const lines = renderMenu({ ...palette, hint: "custom hint" }, 100, 6);
		assertShape(lines, 100, 6);
		expect(plain(lines.at(-1)!)).toContain("custom hint");
	});

	test("stays width-exact at every width, including very narrow", () => {
		for (const w of [0, 1, 2, 4, 8, 16, 24, 40, 80, 120]) {
			const lines = renderMenu(palette, w, 5);
			expect(lines.length).toBe(5);
			for (const line of lines) expect(strWidth(line)).toBe(Math.max(0, Math.floor(w)));
		}
	});
});

// ---------------------------------------------------------------------------
// roles — the dialog follows the active theme
// ---------------------------------------------------------------------------

describe("roles", () => {
	const spec: MenuSpec = {
		title: "Select theme",
		items: [
			{ id: "midnight", label: "midnight", hint: "dark", active: true, group: "dark" },
			{ id: "daybreak", label: "daybreak", hint: "light", group: "light" },
		],
		selected: 0,
	};

	test("no roles is byte-identical to an all-default roles bag", () => {
		const bare = renderMenu(spec, 80, 8);
		const explicit: MenuSpec = {
			...spec,
			roles: {
				rule: 238,
				accent: 110,
				accentSoft: 242,
				faint: 240,
				textDim: 255,
				muted: 244,
				selectionFg: 231,
				selectionBg: 236,
				ok: 108,
				hintFg: 242,
				selectedHintFg: 252,
				gutterAccentFg: 111,
				labelAccentFg: 242,
				labelAccentSelectedFg: 245,
			},
		};
		expect(renderMenu(explicit, 80, 8)).toEqual(bare);
	});

	test("an empty roles object is byte-identical to no roles at all", () => {
		expect(renderMenu({ ...spec, roles: {} }, 80, 8)).toEqual(renderMenu(spec, 80, 8));
	});

	test("rule drives every border glyph; accent drives title + counter", () => {
		const lines = renderMenu({ ...spec, roles: { rule: 95, accent: 209 } }, 80, 8);
		assertShape(lines, 80, 8);
		expect(lines[0]).toContain(fg(95));
		expect(lines[0]).toContain(fg(209));
		expect(lines[0]).not.toContain(fg(238));
		expect(lines[0]).not.toContain(fg(110));
		// counter lives in the bottom border
		expect(lines[lines.length - 1]).toContain(fg(209));
		expect(lines[lines.length - 1]).toContain(fg(95));
	});

	test("selectionBg + selectionFg drive the highlighted row", () => {
		const lines = renderMenu(
			{ ...spec, roles: { selectionBg: 54, selectionFg: 231 } },
			80,
			8,
		);
		const sel = lines.find((l) => stripAnsi(l).includes("▸"));
		expect(sel).toBeDefined();
		expect(sel!).toContain(bg(54));
		expect(sel!).toContain(fg(231));
	});

	test("each documented role maps to the element it promises", () => {
		// Distinct sentinel per role, then look for it on the expected line.
		const roles: MenuRoles = {
			rule: 101,
			accent: 102,
			accentSoft: 103,
			faint: 104,
			textDim: 105,
			muted: 106,
			selectionFg: 107,
			selectionBg: 108,
			ok: 109,
			gutterAccentFg: 110,
		};
		const lines = renderMenu({ ...spec, roles }, 80, 8);
		const top = lines[0]!;
		const bodies = lines.slice(1, -1);
		const bottom = lines[lines.length - 1]!;

		expect(top).toContain(fg(101)); // border
		expect(top).toContain(fg(102)); // title
		expect(top).toContain(fg(104)); // ` search… ` placeholder

		const heading = bodies.find((l) => plain(l).includes("dark"))!;
		expect(heading).toContain(fg(103)); // accentSoft -> group heading

		const sel = bodies.find((l) => stripAnsi(l).includes("▸"))!;
		expect(sel).toContain(fg(110)); // gutterAccentFg -> `▸ `
		expect(sel).toContain(fg(109)); // ok -> `●`
		expect(sel).toContain(fg(107)); // selectionFg -> selected label
		expect(sel).toContain(bg(108)); // selectionBg
		expect(sel).toContain(fg(107)); // selectionFg -> selected hint

		const unsel = bodies.find((l) => plain(l).includes("daybreak"))!;
		expect(unsel).toContain(fg(105)); // textDim -> unselected label
		expect(unsel).toContain(fg(106)); // muted -> unselected hint

		expect(bottom).toContain(fg(103)); // accentSoft -> hint text
		expect(bottom).toContain(fg(102)); // accent -> counter
	});

	test("empty-list placeholder follows muted", () => {
		const lines = renderMenu({ title: "Empty", items: [], selected: 0, roles: { muted: 137 } }, 60, 5);
		assertShape(lines, 60, 5);
		expect(lines[1]).toContain(fg(137));
	});

	test("a real ThemeRoles is structurally assignable (no import cycle)", () => {
		const sunset = getTheme("sunset");
		const lines = renderMenu({ ...spec, roles: sunset.roles }, 80, 8);
		assertShape(lines, 80, 8);
		// The border must follow the theme's rule role (95 for sunset).
		expect(lines[0]).toContain(fg(sunset.roles.rule));
		expect(lines[0]).not.toContain(fg(238));
		expect(lines[0]).toContain(fg(sunset.roles.accent));
	});

	test("roles never change plain text, only colour", () => {
		const bare = renderMenu(spec, 80, 8).map(stripAnsi);
		const themed = renderMenu({ ...spec, roles: getTheme("sunset").roles }, 80, 8).map(stripAnsi);
		expect(themed).toEqual(bare);
	});

	test("half-filled roles fall back per element", () => {
		const lines = renderMenu({ ...spec, roles: { rule: 95 } }, 80, 8);
		assertShape(lines, 80, 8);
		expect(lines[0]).toContain(fg(95));
		expect(lines[0]).toContain(fg(110)); // accent default kept
		const sel = lines.find((l) => stripAnsi(l).includes("▸"))!;
		expect(sel).toContain(bg(236)); // selectionBg default kept
		expect(sel).toContain(fg(111)); // gutterAccentFg default kept
	});

	test("non-numeric role values are ignored", () => {
		const junk = { rule: "x", accent: NaN, muted: null } as unknown as MenuRoles;
		expect(renderMenu({ ...spec, roles: junk }, 80, 8)).toEqual(renderMenu(spec, 80, 8));
	});
});

// ---------------------------------------------------------------------------
// labelAccent — two-part `provider/model` label styling
// ---------------------------------------------------------------------------

describe("labelAccent", () => {
	const base: MenuSpec = {
		title: "Select model",
		items: [{ label: "openai/gpt-4o", hint: "live", active: true }],
		selected: 0,
	};

	test("plain text is unchanged by labelAccent", () => {
		const bare = renderMenu(base, 80, 5).map(stripAnsi);
		const accented = renderMenu(
			{ ...base, items: [{ ...base.items[0]!, labelAccent: "openai" }] },
			80,
			5,
		).map(stripAnsi);
		expect(accented).toEqual(bare);
	});

	test("the head, the slash and the tail get distinct colours", () => {
		const lines = renderMenu(
			{
				...base,
				items: [{ ...base.items[0]!, labelAccent: "openai" }],
				roles: { labelAccentSelectedFg: 245, faint: 240, selectionFg: 231 },
			},
			80,
			5,
		);
		const row = lines.find((l) => stripAnsi(l).includes("gpt-4o"))!;
		expect(row).toContain(fg(245)); // head
		expect(row).toContain(fg(240)); // `/`
		expect(row).toContain(fg(231)); // tail, bold
		expect(stripAnsi(row)).toContain("openai/gpt-4o");
	});

	test("without labelAccent the whole label is one colour (unchanged)", () => {
		const row = renderMenu(base, 80, 5).find((l) => stripAnsi(l).includes("gpt-4o"))!;
		expect(row).toContain(fg(231));
		expect(row).not.toContain(fg(245));
	});

	test("a mismatch with the label head is ignored, never corrupting text", () => {
		const bare = renderMenu(base, 80, 5);
		const bogus = renderMenu(
			{ ...base, items: [{ ...base.items[0]!, labelAccent: "anthropic" }] },
			80,
			5,
		);
		expect(bogus).toEqual(bare);
		const noSlash = renderMenu(
			{ ...base, items: [{ ...base.items[0]!, label: "gpt-4o", labelAccent: "openai" }] },
			80,
			5,
		);
		expect(stripAnsi(noSlash.join("\n"))).toContain("gpt-4o");
		expect(stripAnsi(noSlash.join("\n"))).not.toContain("NaN");
	});

	test("uses the LAST slash, so nested paths keep their tail intact", () => {
		const lines = renderMenu(
			{
				title: "M",
				items: [{ label: "openrouter/meta/llama-3", labelAccent: "openrouter/meta" }],
				selected: 0,
				roles: { labelAccentSelectedFg: 245, faint: 240, selectionFg: 231 },
			},
			80,
			5,
		);
		const row = lines.find((l) => stripAnsi(l).includes("llama-3"))!;
		expect(stripAnsi(row)).toContain("openrouter/meta/llama-3");
		expect(row).toContain(fg(245));
		expect(row).toContain(fg(231));
	});

	test("narrow dialogs still truncate and stay width-exact", () => {
		for (const w of [12, 16, 20, 24, 30, 40, 80]) {
			const lines = renderMenu(
				{ ...base, items: [{ ...base.items[0]!, labelAccent: "openai" }] },
				w,
				5,
			);
			expect(lines.length).toBe(5);
			for (const line of lines) expect(strWidth(line)).toBe(w);
		}
	});

	test("an unselected accented row uses the unselected head colour", () => {
		const lines = renderMenu(
			{
				title: "M",
				items: [
					{ label: "a/one", labelAccent: "a" },
					{ label: "b/two", labelAccent: "b" },
				],
				selected: 0,
				roles: { labelAccentFg: 242, textDim: 255 },
			},
			80,
			6,
		);
		const row = lines.find((l) => stripAnsi(l).includes("b/two"))!;
		expect(row).toContain(fg(242));
		expect(row).toContain(fg(255));
	});
});

describe("searchable: false width sweep", () => {
	// TO's requirement: title/fill arithmetic stays width-exact for EVERY width
	// 1..120 with the search slot absent, at every height 1..12.
	const spec: MenuSpec = {
		title: "◆ COMMANDS",
		items: [
			{ id: "/theme", label: "/theme", hint: "switch colour theme", active: true },
			{ id: "/sessions", label: "/sessions", hint: "resume a session" },
			{ id: "/models", label: "/models", hint: "pick a model", group: "settings" },
		],
		selected: 1,
		searchable: false,
	};

	test("exact width at every width 1..120 and height 1..12", () => {
		for (let w = 1; w <= 120; w++) {
			for (let h = 1; h <= 12; h++) {
				const lines = renderMenu(spec, w, h);
				expect(lines.length).toBe(h);
				for (const line of lines) expect(strWidth(line)).toBe(w);
			}
		}
	});

	test("no 'search' text anywhere in the output, at any size", () => {
		for (let w = 4; w <= 120; w += 7) {
			const text = stripAnsi(renderMenu(spec, w, 8).join("\n"));
			expect(text).not.toContain("search");
			expect(text).not.toContain("search…");
		}
	});

	test("the top border is exactly the pinned command-palette shape", () => {
		// test/render.test.ts:3383 pins `/^│ ╭─ ◆ COMMANDS ─+╮ │$/` on the WRAPPED
		// line; the dialog's own top border must therefore be `╭─ ◆ COMMANDS ─+╮`.
		for (const w of [24, 40, 60, 80, 120]) {
			const top = stripAnsi(renderMenu(spec, w, 6)[0]!);
			expect(top).toMatch(/^╭─ ◆ COMMANDS ─+╮$/);
			expect(top.length).toBe(w);
		}
	});

	test("searchable: true still carries the slot at the same widths", () => {
		const withSlot = stripAnsi(renderMenu({ ...spec, searchable: true }, 80, 6)[0]!);
		expect(withSlot).toContain("search…");
		expect(withSlot.length).toBe(80);
	});
});
