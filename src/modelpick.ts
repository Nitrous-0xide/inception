/**
 * OpenCode-style model picker helpers.
 *
 * The model system has two surfaces:
 *   1. a searchable, provider-grouped model dialog (`/models`), and
 *   2. the active provider/model shown in the prompt bar.
 *
 * This module is pure: it builds the catalog from the `providers.list` /
 * `models.list` / `model.get` RPC payloads, filters it by the dialog's search
 * query, moves the selection, and resolves the highlighted item. No I/O, no
 * environment reads, deterministic.
 */

import type { ModelPickerItem, ModelPickerState } from "./types";

interface CatalogGroup {
	provider: string;
	label: string;
	activeProvider: boolean;
	models: Map<string, { source?: string }>;
}

export interface BuildModelCatalogOptions {
	/** Raw `providers.list` reply (`{ active, providers }`) or a bare provider array. */
	providersRes?: any;
	/** Raw `models.list` reply for the active route or an explicit provider filter. */
	modelsRes?: any;
	/** Active provider/model fallback (usually `providersRes.active` or `model.get`). */
	active?: { provider?: string; model?: string; source?: string } | null;
	/** Optional provider filter (from `/models <provider>`), case-insensitive. */
	providerFilter?: string | null;
}

/**
 * Build the flattened, provider-grouped model catalog.
 *
 * Rules:
 *  - Unfiltered: only configured / active / custom providers are listed (the
 *    30 unconfigured presets with static model lists would otherwise flood the
 *    dialog). The active route's live `models.list` models are merged in first.
 *  - `providerFilter` set: that provider is included even when unconfigured,
 *    and its explicit `models.list` response defines the live list.
 *  - Active provider's group comes first and its active model is the first row.
 *  - Rows are deduplicated per provider+model, preserving first-seen order.
 */
export function buildModelCatalog(opts: BuildModelCatalogOptions = {}): ModelPickerItem[] {
	const filter = String(opts.providerFilter ?? "").trim().toLowerCase();
	const pr: any = opts.providersRes;
	const rawProviders: any[] = Array.isArray(pr)
		? pr
		: Array.isArray(pr?.providers)
			? pr.providers
			: [];
	const activeObj =
		opts.active ?? (!Array.isArray(pr) && pr && typeof pr === "object" ? pr.active : null);
	const activeProvider = String(activeObj?.provider ?? "").trim();
	const activeModel = String(activeObj?.model ?? "").trim();
	const activeKey = activeProvider.toLowerCase();

	const groups = new Map<string, CatalogGroup>();
	const getGroup = (rawName: string, label?: string, active = false): CatalogGroup => {
		const name = String(rawName ?? "").trim() || "active";
		const key = name.toLowerCase();
		let g = groups.get(key);
		if (!g) {
			g = {
				provider: name,
				label: String(label ?? "").trim() || name,
				activeProvider: false,
				models: new Map(),
			};
			groups.set(key, g);
		}
		if (label && g.label === g.provider) {
			const cleaned = String(label).trim();
			if (cleaned) g.label = cleaned;
		}
		if (active || key === activeKey) g.activeProvider = true;
		return g;
	};
	const addModel = (g: CatalogGroup, rawModel: unknown, source?: string): void => {
		const model = String(rawModel ?? "").trim();
		if (!model) return;
		if (!g.models.has(model)) g.models.set(model, { ...(source ? { source } : {}) });
	};

	// 1. Live models for the active route (or the requested provider) come first.
	const mr = opts.modelsRes;
	if (mr && typeof mr === "object" && Array.isArray(mr.models)) {
		const name = String(mr.provider ?? activeProvider ?? "").trim() || activeProvider;
		const matchesFilter = !filter || name.toLowerCase() === filter;
		if (name && matchesFilter) {
			const g = getGroup(name, undefined, name.toLowerCase() === activeKey);
			const source = typeof mr.source === "string" ? mr.source : undefined;
			for (const m of mr.models) addModel(g, m, source);
			if (Array.isArray(mr.cachedModels)) for (const m of mr.cachedModels) addModel(g, m, source);
		}
	}

	// 2. Provider catalog rows (configured providers, or the explicit filter target).
	for (const p of rawProviders) {
		if (!p || typeof p !== "object") continue;
		const name = String(p.name ?? p.id ?? "").trim();
		if (!name) continue;
		const nameL = name.toLowerCase();
		const label = String(p.label ?? "").trim();
		const matches =
			!filter || nameL === filter || (label.length > 0 && label.toLowerCase() === filter);
		if (!matches) continue;
		if (!filter) {
			const cached = Array.isArray(p.cachedModels) ? p.cachedModels : [];
			const configured =
				p.configured === true ||
				p.active === true ||
				String(p.kind ?? "") === "custom" ||
				cached.length > 0;
			if (!configured) continue;
		}
		const g = getGroup(name, label || undefined, p.active === true || nameL === activeKey);
		const cached = Array.isArray(p.cachedModels) ? p.cachedModels : [];
		const models = Array.isArray(p.models) ? p.models : [];
		const def = typeof p.defaultModel === "string" ? p.defaultModel.trim() : "";
		if (cached.length) for (const m of cached) addModel(g, m, "cache");
		for (const m of models) addModel(g, m, cached.length ? "cache" : "static");
		if (def) addModel(g, def, "default");
	}

	// 3. Make sure the active provider+model exists even if providers.list omitted it.
	if (activeProvider && (!filter || activeProvider.toLowerCase() === filter)) {
		const g = getGroup(activeProvider, undefined, true);
		if (activeModel) {
			addModel(g, activeModel, typeof activeObj?.source === "string" ? activeObj.source : undefined);
		}
	}

	// Active provider group first, then insertion order.
	const ordered = [...groups.values()].sort((a, b) => Number(b.activeProvider) - Number(a.activeProvider));
	const items: ModelPickerItem[] = [];
	for (const g of ordered) {
		const models = [...g.models.keys()];
		if (g.activeProvider && activeModel) {
			const idx = models.indexOf(activeModel);
			if (idx > 0) {
				models.splice(idx, 1);
				models.unshift(activeModel);
			}
		}
		for (const model of models) {
			const isActive = g.activeProvider && model === activeModel;
			const source = g.models.get(model)?.source;
			const item: ModelPickerItem = { provider: g.provider, model };
			if (g.label && g.label !== g.provider) item.label = g.label;
			if (isActive) item.active = true;
			if (source) item.source = source;
			items.push(item);
		}
	}
	return items;
}

/** Filtered rows for the current search query (all whitespace-separated terms must match). */
export function visibleModelItems(picker: ModelPickerState | null | undefined): ModelPickerItem[] {
	const items = Array.isArray(picker?.items) ? picker!.items : [];
	const text = String(picker?.query ?? "").trim().toLowerCase();
	if (!text) return items.slice();
	const terms = text.split(/\s+/).filter(Boolean);
	return items.filter((it) => {
		if (!it || typeof it !== "object") return false;
		const hay = `${it.provider} ${it.label ?? ""} ${it.model}`.toLowerCase();
		return terms.every((t) => hay.includes(t));
	});
}

/** Clamp the selected index against the currently visible rows. */
export function clampModelPickerSelection(picker: ModelPickerState): number {
	const n = visibleModelItems(picker).length;
	if (n === 0) return 0;
	const cur = Math.max(0, Math.min(n - 1, Math.trunc(Number(picker?.selected) || 0)));
	return cur;
}

/** Move selection by delta over the visible rows, wrapping both directions. */
export function moveModelPicker(picker: ModelPickerState, delta: number): ModelPickerState {
	const visible = visibleModelItems(picker);
	const n = visible.length;
	if (n === 0) return { items: picker?.items ?? [], query: String(picker?.query ?? ""), selected: 0 };
	const cur = clampModelPickerSelection(picker);
	const step = Math.trunc(Number(delta) || 0);
	const selected = (((cur + step) % n) + n) % n;
	return { items: picker?.items ?? [], query: String(picker?.query ?? ""), selected };
}

/** Set/replace the dialog search query; the selection resets to the first match. */
export function setModelPickerQuery(picker: ModelPickerState, query: string): ModelPickerState {
	const q = String(query ?? "").slice(0, 120);
	return { items: picker?.items ?? [], query: q, selected: 0 };
}

/** Append typed text to the dialog search query. */
export function appendModelPickerQuery(picker: ModelPickerState, text: string): ModelPickerState {
	return setModelPickerQuery(picker, String(picker?.query ?? "") + String(text ?? ""));
}

/** Backspace one codepoint from the dialog search query. */
export function backspaceModelPickerQuery(picker: ModelPickerState): ModelPickerState {
	const cps = Array.from(String(picker?.query ?? ""));
	cps.pop();
	return setModelPickerQuery(picker, cps.join(""));
}

/** The highlighted visible item, or null when the list is empty. */
export function selectedModelItem(picker: ModelPickerState | null | undefined): ModelPickerItem | null {
	if (!picker) return null;
	const visible = visibleModelItems(picker);
	if (visible.length === 0) return null;
	return visible[clampModelPickerSelection(picker)] ?? null;
}

/** Open a fresh picker over `items`, starting on the active model when present. */
export function openModelPickerState(items: ModelPickerItem[]): ModelPickerState {
	const list = Array.isArray(items) ? items.filter((it) => it && it.provider && it.model) : [];
	const activeIdx = list.findIndex((it) => it.active === true);
	return { items: list, query: "", selected: activeIdx >= 0 ? activeIdx : 0 };
}

/** Update the active flag on catalog rows for a new provider/model pair (pure copy). */
export function markActiveModel(
	items: ModelPickerItem[],
	provider: string,
	model: string,
): ModelPickerItem[] {
	const p = String(provider ?? "").toLowerCase();
	const m = String(model ?? "");
	return (Array.isArray(items) ? items : []).map((it) => {
		const isMatch = it.provider.toLowerCase() === p && it.model === m;
		if (isMatch) return { ...it, active: true };
		if (it.active) {
			const { active: _drop, ...rest } = it;
			return rest;
		}
		return it;
	});
}
