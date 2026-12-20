/**
 * Prompt-composer paste compression helpers (pure, dependency-light).
 *
 * Two OpenCode-style placeholders keep pasted content from flooding the prompt
 * bar:
 *   - a long pasted text block becomes ONE inline token
 *     `[Pasted text ~N lines]` (the full text is stored in `state.pastedTexts`
 *     and expanded again when the prompt is sent to the model);
 *   - a pasted/queued image is represented inline by `[Pasted image]`
 *     (the actual image path still rides in `state.attachments` / params.images).
 */

import { stripAnsi } from "./format";
import type { PastedTextEntry } from "./types";

/** Inline placeholder shown in the prompt input for each pasted image. */
export const PASTED_IMAGE_TOKEN = "[Pasted image]";

/** A pasted text block turns into a token once it spans this many lines or chars. */
export const PASTED_TEXT_MIN_LINES = 4;
export const PASTED_TEXT_MIN_CHARS = 280;

/** Matches generated pasted-text tokens (`~N lines`; accepts the singular too). */
export const PASTED_TEXT_TOKEN_RE = /\[Pasted text ~(\d+) lines?\]/g;

function normalizeNewlines(raw: unknown): string {
	return String(raw ?? "").replace(/\r\n?/g, "\n");
}

/** Approximate line count reported by the token (`~N lines`). */
export function pastedTextLineCount(raw: string): number {
	const norm = normalizeNewlines(raw);
	const lines = norm.split("\n").length;
	if (lines > 1) return lines;
	// A single very long line: estimate the wrapped rows at ~80 columns.
	return Math.max(1, Math.ceil(norm.length / 80));
}

/** True when a pasted text block is long enough to collapse to a token. */
export function shouldCompressPastedText(raw: string): boolean {
	const norm = normalizeNewlines(raw);
	if (!norm) return false;
	const lines = norm.split("\n").length;
	return lines >= PASTED_TEXT_MIN_LINES || norm.length >= PASTED_TEXT_MIN_CHARS;
}

/** Build the exact visible token for a pasted text block. */
export function formatPastedTextToken(lines: number): string {
	const n = Number.isFinite(lines) ? Math.max(1, Math.floor(lines)) : 1;
	return `[Pasted text ~${n} lines]`;
}

/**
 * Sanitize a compressed paste for sending to the model: strip ANSI + terminal
 * control bytes, normalise CRLF, expand tabs, but KEEP newlines so the block
 * stays a real multi-line text.
 */
export function sanitizePastedBlock(raw: string): string {
	return stripAnsi(String(raw ?? ""))
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/** Replace visible pasted-text tokens with their stored full text, in order. */
export function expandPastedTexts(
	input: string,
	entries?: readonly PastedTextEntry[] | null,
): string {
	const text = String(input ?? "");
	const list = Array.isArray(entries) ? entries : [];
	if (!text || list.length === 0) return text;
	const queues = new Map<string, string[]>();
	for (const e of list) {
		if (!e || typeof e.token !== "string" || !e.token) continue;
		const q = queues.get(e.token) ?? [];
		q.push(typeof e.text === "string" ? e.text : "");
		queues.set(e.token, q);
	}
	if (queues.size === 0) return text;
	return text.replace(PASTED_TEXT_TOKEN_RE, (match) => {
		const q = queues.get(match);
		if (!q || q.length === 0) return match;
		return q.shift() ?? "";
	});
}

/** Number of inline `[Pasted image]` placeholders currently in the input text. */
export function countPastedImageTokens(input: unknown): number {
	const text = String(input ?? "");
	return text.split(PASTED_IMAGE_TOKEN).length - 1;
}

function tidyAfterImageTokenRemoval(text: string): string {
	return text
		.replace(/[ \t]{2,}/g, " ")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{2,}/g, "\n")
		.replace(/^[ \t\n]+/, "")
		.replace(/[ \t\n]+$/, "");
}

/**
 * Remove every `[Pasted image]` placeholder from the input, leaving the rest of
 * the prompt text intact and tidying the leftover gaps.
 */
export function stripPastedImageTokens(input: string): string {
	const text = String(input ?? "");
	if (!text.includes(PASTED_IMAGE_TOKEN)) return text;
	return tidyAfterImageTokenRemoval(text.split(PASTED_IMAGE_TOKEN).join(""));
}

/** Remove one specific `[Pasted image]` occurrence (0-based, in input order). */
export function removeNthPastedImageToken(input: string, index: number): string {
	const text = String(input ?? "");
	const target = Math.trunc(Number(index));
	if (!Number.isFinite(target) || target < 0 || !text.includes(PASTED_IMAGE_TOKEN)) return text;
	let seen = 0;
	let out = "";
	let rest = text;
	let removed = false;
	while (rest.length > 0) {
		const at = rest.indexOf(PASTED_IMAGE_TOKEN);
		if (at < 0) {
			out += rest;
			break;
		}
		out += rest.slice(0, at);
		rest = rest.slice(at + PASTED_IMAGE_TOKEN.length);
		if (seen === target && !removed) {
			removed = true;
		} else {
			out += PASTED_IMAGE_TOKEN;
		}
		seen++;
	}
	return removed ? tidyAfterImageTokenRemoval(out) : text;
}
