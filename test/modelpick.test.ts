import { describe, expect, test } from "bun:test";
import {
	appendModelPickerQuery,
	backspaceModelPickerQuery,
	buildModelCatalog,
	clampModelPickerSelection,
	markActiveModel,
	moveModelPicker,
	openModelPickerState,
	selectedModelItem,
	setModelPickerQuery,
	visibleModelItems,
} from "../src/modelpick";
import type { ModelPickerState } from "../src/types";

const PROVIDERS = {
	active: { provider: "openai", model: "gpt-4o", baseUrl: "https://api.openai.com/v1", source: "config" },
	providers: [
		{
			name: "openai",
			label: "OpenAI",
			configured: true,
			active: true,
			kind: "builtin",
			models: ["gpt-4.1", "gpt-4o"],
		},
		{
			name: "anthropic",
			label: "Anthropic",
			configured: true,
			active: false,
			kind: "builtin",
			models: ["claude-sonnet-4", "claude-opus-4"],
		},
		{
			name: "unused-preset",
			label: "Unused",
			configured: false,
			active: false,
			kind: "builtin",
			models: ["static-model"],
		},
		{
			name: "my-local",
			label: "My Local",
			configured: false,
			active: false,
			kind: "custom",
			models: ["llama-3"],
		},
	],
};

const LIVE = { provider: "openai", models: ["gpt-4o", "gpt-4o-mini", "o3"], source: "live", recommended: "gpt-4o" };

describe("modelpick: catalog construction (OpenCode-style model system)", () => {
	test("unfiltered catalog lists configured/custom providers, active provider first with active model first", () => {
		const items = buildModelCatalog({ providersRes: PROVIDERS, modelsRes: LIVE });
		// active live list wins for the active provider and comes first
		expect(items[0]).toMatchObject({ provider: "openai", model: "gpt-4o", active: true, source: "live" });
		expect(items[1]).toMatchObject({ provider: "openai", model: "gpt-4o-mini" });
		expect(items[2]).toMatchObject({ provider: "openai", model: "o3" });
		// cached/static provider models are merged after the live list, deduped
		expect(items.filter((i) => i.provider === "openai").map((i) => i.model)).toEqual([
			"gpt-4o",
			"gpt-4o-mini",
			"o3",
			"gpt-4.1",
		]);
		expect(items.some((i) => i.provider === "anthropic" && i.model === "claude-sonnet-4")).toBe(true);
		expect(items.some((i) => i.provider === "my-local" && i.model === "llama-3")).toBe(true);
		// unconfigured presets stay out of the unfiltered dialog
		expect(items.some((i) => i.provider === "unused-preset")).toBe(false);
		// only the active provider/model pair is marked active
		expect(items.filter((i) => i.active).length).toBe(1);
		expect(items.find((i) => i.provider === "anthropic")?.active).toBeUndefined();
		expect(items.find((i) => i.provider === "openai")?.label).toBe("OpenAI");
	});

	test("providerFilter includes that provider even when unconfigured and limits rows to it", () => {
		const items = buildModelCatalog({
			providersRes: PROVIDERS,
			modelsRes: { provider: "anthropic", models: ["claude-sonnet-4", "claude-haiku-4"], source: "live" },
			providerFilter: "anthropic",
		});
		expect(items.every((i) => i.provider === "anthropic")).toBe(true);
		expect(items.map((i) => i.model)).toEqual(["claude-sonnet-4", "claude-haiku-4", "claude-opus-4"]);
		expect(items.some((i) => i.active)).toBe(false);

		const unconfigured = buildModelCatalog({ providersRes: PROVIDERS, providerFilter: "Unused" });
		expect(unconfigured.map((i) => `${i.provider}/${i.model}`)).toEqual(["unused-preset/static-model"]);
	});

	test("the active route is represented even when providers.list has no entry for it", () => {
		const items = buildModelCatalog({
			providersRes: { active: { provider: "legacy", model: "legacy-model" }, providers: [] },
			modelsRes: { provider: "legacy", models: ["legacy-model", "legacy-mini"], source: "live" },
		});
		expect(items[0]).toMatchObject({ provider: "legacy", model: "legacy-model", active: true });
		expect(items[1]).toMatchObject({ provider: "legacy", model: "legacy-mini" });
	});

	test("missing/malformed payloads never throw and yield an empty catalog", () => {
		expect(buildModelCatalog({})).toEqual([]);
		expect(buildModelCatalog({ providersRes: null, modelsRes: 42 })).toEqual([]);
		expect(buildModelCatalog({ providersRes: { providers: [null, { name: "" }] } })).toEqual([]);
	});
});

describe("modelpick: search, selection and active state", () => {
	const items = buildModelCatalog({ providersRes: PROVIDERS, modelsRes: LIVE });
	const picker: ModelPickerState = openModelPickerState(items);

	test("openModelPickerState starts on the active model", () => {
		expect(picker.selected).toBe(0);
		expect(picker.query).toBe("");
		expect(selectedModelItem(picker)).toMatchObject({ provider: "openai", model: "gpt-4o", active: true });
	});

	test("search filters by provider, label and model with multi-term AND matching", () => {
		expect(visibleModelItems({ ...picker, query: "claude" }).map((i) => i.model)).toEqual([
			"claude-sonnet-4",
			"claude-opus-4",
		]);
		expect(visibleModelItems({ ...picker, query: "anthropic opus" }).map((i) => i.model)).toEqual([
			"claude-opus-4",
		]);
		expect(visibleModelItems({ ...picker, query: "OpenAI" }).every((i) => i.provider === "openai")).toBe(true);
		expect(visibleModelItems({ ...picker, query: "zzz-no-match" })).toEqual([]);
		expect(visibleModelItems(picker).length).toBe(items.length);
	});

	test("typing, appending and backspacing edit the query and reset selection", () => {
		let p: ModelPickerState = { ...picker, selected: 3 };
		p = appendModelPickerQuery(p, "claude");
		expect(p.query).toBe("claude");
		expect(p.selected).toBe(0);
		p = appendModelPickerQuery(p, " opus");
		expect(p.query).toBe("claude opus");
		p = backspaceModelPickerQuery(p);
		expect(p.query).toBe("claude opu");
		p = setModelPickerQuery(p, "");
		expect(p).toEqual({ items: p.items, query: "", selected: 0 });
		// codepoint-safe backspace
		const emoji = backspaceModelPickerQuery(setModelPickerQuery(picker, "ab😀"));
		expect(emoji.query).toBe("ab");
	});

	test("selection wraps over the visible rows and clamps on an empty result", () => {
		const p: ModelPickerState = { ...picker, query: "anthropic" };
		const first = moveModelPicker(p, 0);
		expect(selectedModelItem(first)?.model).toBe("claude-sonnet-4");
		const wrappedUp = moveModelPicker(p, -1);
		expect(selectedModelItem(wrappedUp)?.model).toBe("claude-opus-4");
		const wrappedDown = moveModelPicker(wrappedUp, 1);
		expect(selectedModelItem(wrappedDown)?.model).toBe("claude-sonnet-4");
		const empty = setModelPickerQuery(picker, "zzz");
		expect(clampModelPickerSelection({ ...empty, selected: 5 })).toBe(0);
		expect(selectedModelItem({ ...empty, selected: 5 })).toBeNull();
		expect(moveModelPicker(empty, 1)).toEqual({ items: picker.items, query: "zzz", selected: 0 });
	});

	test("markActiveModel moves the active flag to the chosen provider/model", () => {
		const next = markActiveModel(items, "anthropic", "claude-opus-4");
		expect(next.filter((i) => i.active).map((i) => `${i.provider}/${i.model}`)).toEqual([
			"anthropic/claude-opus-4",
		]);
		// original catalog is not mutated
		expect(items.filter((i) => i.active).map((i) => `${i.provider}/${i.model}`)).toEqual(["openai/gpt-4o"]);
	});
});
