/**
 * OpenAI-compatible chat completions client.
 *
 * Supports streaming (SSE) and non-streaming JSON responses, reasoning deltas,
 * streamed tool-call accumulation, retries with exponential backoff and clean
 * abort handling. No external dependencies.
 */

import { resolveChatEndpoint } from "./config";
import { VERSION } from "./version";
import type {
  ChatFn,
  ChatOptions,
  ChatResult,
  ChatUsage,
  LlmContentPart,
  ToolCall,
} from "./types";

const MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 200;
const RETRY_MAX_MS = 5000;
const RETRYABLE_STATUS = new Set([408, 409, 425, 429]);

// ---------------------------------------------------------------------------
// Errors / abort helpers
// ---------------------------------------------------------------------------

function abortError(signal?: AbortSignal): Error {
  const reason: any = signal?.reason;
  if (reason && typeof reason === "object" && reason.name === "AbortError") {
    return reason as Error;
  }
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Request aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as any).name === "AbortError";
}

function markNonRetryable(err: Error): Error {
  (err as any).nonRetryable = true;
  return err;
}

function isNonRetryable(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as any).nonRetryable === true;
}

function truncateText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError(signal));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryDelayMs(failedAttempt: number): number {
  const delay = RETRY_BASE_MS * 2 ** Math.max(0, failedAttempt - 1);
  return Math.min(delay, RETRY_MAX_MS);
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || RETRYABLE_STATUS.has(status);
}

function extractErrorMessage(parsed: any): string | null {
  if (!parsed) return null;
  if (typeof parsed === "string") return parsed;
  if (typeof parsed !== "object") return null;
  const err = (parsed as any).error;
  if (typeof err === "string" && err) return err;
  if (err && typeof err === "object") {
    for (const key of ["message", "detail", "error"]) {
      if (typeof err[key] === "string" && err[key]) return err[key];
    }
  }
  for (const key of ["message", "detail", "msg"]) {
    if (typeof (parsed as any)[key] === "string" && (parsed as any)[key]) return (parsed as any)[key];
  }
  return null;
}

function formatApiError(error: any): string {
  const extracted = extractErrorMessage({ error });
  if (extracted) return extracted;
  try {
    return truncateText(JSON.stringify(error), 300);
  } catch {
    return String(error);
  }
}

function formatHttpError(status: number, statusText: string, body: string): string {
  let detail = body.trim();
  if (detail) {
    try {
      const parsed = JSON.parse(detail);
      const extracted = extractErrorMessage(parsed);
      if (extracted) detail = extracted;
    } catch {
      // Plain text / HTML body: keep as-is.
    }
  }
  detail = truncateText(detail, 500);
  const label = statusText ? `HTTP ${status} ${statusText}` : `HTTP ${status}`;
  return detail ? `LLM request failed (${label}): ${detail}` : `LLM request failed (${label})`;
}

function generateToolCallId(): string {
  const uuid = (globalThis as any).crypto?.randomUUID?.();
  if (typeof uuid === "string" && uuid) return `call_${uuid}`;
  return `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function mapUsage(raw: any): ChatUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const num = (v: any): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const promptTokens = num(raw.prompt_tokens ?? raw.promptTokens);
  const completionTokens = num(raw.completion_tokens ?? raw.completionTokens);
  const totalTokens = num(raw.total_tokens ?? raw.totalTokens);
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  const usage: ChatUsage = {};
  if (promptTokens !== undefined) usage.promptTokens = promptTokens;
  if (completionTokens !== undefined) usage.completionTokens = completionTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  return usage;
}

// ---------------------------------------------------------------------------
// Response accumulation
// ---------------------------------------------------------------------------

interface ToolAcc {
  id: string;
  name: string;
  args: string;
}

class ChatAccumulator {
  content = "";
  reasoning = "";
  finishReason = "";
  usage?: ChatUsage;
  private toolCalls = new Map<number, ToolAcc>();
  private opts: ChatOptions;
  private markEmitted: () => void;

  constructor(opts: ChatOptions, markEmitted: () => void) {
    this.opts = opts;
    this.markEmitted = markEmitted;
  }

  handleChunk(chunk: any): void {
    if (!chunk || typeof chunk !== "object") return;
    if (chunk.error) {
      throw markNonRetryable(new Error(`LLM API error: ${formatApiError(chunk.error)}`));
    }
    const usage = mapUsage(chunk.usage);
    if (usage) this.usage = usage;

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue;
      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        this.finishReason = choice.finish_reason;
      }
      // Streaming chunks use `delta`; non-streaming responses use `message`.
      const payload = choice.delta ?? choice.message;
      if (payload && typeof payload === "object") this.handleMessageDelta(payload);
    }
  }

  private handleMessageDelta(delta: any): void {
    if (typeof delta.content === "string" && delta.content.length > 0) {
      this.markEmitted();
      this.content += delta.content;
      this.opts.onContent?.(delta.content);
    }

    let reasoningDelta: any = delta.reasoning_content;
    if (typeof reasoningDelta !== "string" || reasoningDelta.length === 0) {
      reasoningDelta = delta.reasoning;
    }
    if (typeof reasoningDelta === "string" && reasoningDelta.length > 0) {
      this.markEmitted();
      this.reasoning += reasoningDelta;
      this.opts.onReasoning?.(reasoningDelta);
    }

    if (Array.isArray(delta.tool_calls)) {
      for (let i = 0; i < delta.tool_calls.length; i++) {
        this.handleToolCallDelta(delta.tool_calls[i], i);
      }
    }
  }

  private handleToolCallDelta(tc: any, arrayIndex: number): void {
    if (!tc || typeof tc !== "object") return;
    this.markEmitted();
    const index =
      typeof tc.index === "number" && Number.isFinite(tc.index) ? Math.trunc(tc.index) : arrayIndex;
    let acc = this.toolCalls.get(index);
    if (!acc) {
      acc = { id: "", name: "", args: "" };
      this.toolCalls.set(index, acc);
    }
    if (typeof tc.id === "string" && tc.id && !acc.id) {
      acc.id = tc.id;
    }

    const fn = tc.function && typeof tc.function === "object" ? tc.function : tc;
    if (typeof fn.name === "string" && fn.name) {
      if (!acc.name) acc.name = fn.name;
      else if (fn.name !== acc.name) acc.name += fn.name;
    }
    if (typeof fn.arguments === "string") {
      if (fn.arguments.length > 0) acc.args += fn.arguments;
    } else if (fn.arguments && typeof fn.arguments === "object") {
      acc.args += JSON.stringify(fn.arguments);
    }
  }

  result(): ChatResult {
    const toolCalls: ToolCall[] = [...this.toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, acc]) => acc)
      .filter((acc) => acc.name.length > 0 || acc.args.length > 0)
      .map((acc) => ({
        id: acc.id || generateToolCallId(),
        type: "function" as const,
        function: { name: acc.name, arguments: acc.args },
      }));

    const result: ChatResult = {
      content: this.content,
      reasoning: this.reasoning,
      toolCalls,
      finishReason: this.finishReason || (toolCalls.length > 0 ? "tool_calls" : "stop"),
    };
    if (this.usage) result.usage = this.usage;
    return result;
  }
}

// ---------------------------------------------------------------------------
// Body reading / SSE parsing
// ---------------------------------------------------------------------------

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>, reason?: any): void {
  try {
    void reader.cancel(reason).catch(() => {});
  } catch {
    // Ignore: reader may already be closed/cancelled.
  }
}

async function readBodyText(res: Response, signal?: AbortSignal): Promise<string> {
  if (!res.body) {
    try {
      return await res.text();
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      throw err;
    }
  }
  const reader: any = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  const onAbort = () => cancelReader(reader, abortError(signal));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw abortError(signal);
      const { value, done } = await reader.read();
      if (done) break;
      if (signal?.aborted) throw abortError(signal);
      if (value) out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } catch (err) {
    cancelReader(reader);
    if (signal?.aborted) throw abortError(signal);
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore.
    }
  }
  if (signal?.aborted) throw abortError(signal);
  return out;
}

function parseSseText(text: string, acc: ChatAccumulator): void {
  const lines = text.split(/\r?\n/);
  let sawEvent = false;
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      let payload = line.slice(5);
      if (payload.startsWith(" ")) payload = payload.slice(1);
      payload = payload.trim();
      if (!payload) continue;
      if (payload === "[DONE]") continue;
      let chunk: any;
      try {
        chunk = JSON.parse(payload);
      } catch {
        throw new Error(`Invalid JSON in LLM SSE stream: ${truncateText(payload, 200)}`);
      }
      acc.handleChunk(chunk);
      sawEvent = true;
      continue;
    }
    if (line.startsWith("event:") || line.startsWith("id:") || line.startsWith("retry:")) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("{")) {
      try {
        acc.handleChunk(JSON.parse(trimmed));
        sawEvent = true;
      } catch (err) {
        if (isNonRetryable(err)) throw err;
      }
    }
  }
  if (!sawEvent) throw new Error("LLM returned an unrecognized response body");
}

async function consumeSse(
  res: Response,
  opts: ChatOptions,
  acc: ChatAccumulator,
): Promise<void> {
  if (!res.body) throw new Error("LLM response has no body");
  const reader: any = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let doneSeen = false;

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      let payload = line.slice(5);
      if (payload.startsWith(" ")) payload = payload.slice(1);
      payload = payload.trim();
      if (!payload) return;
      if (payload === "[DONE]") {
        doneSeen = true;
        return;
      }
      let chunk: any;
      try {
        chunk = JSON.parse(payload);
      } catch {
        throw new Error(`Invalid JSON in LLM SSE stream: ${truncateText(payload, 200)}`);
      }
      acc.handleChunk(chunk);
      return;
    }
    if (line.startsWith("event:") || line.startsWith("id:") || line.startsWith("retry:")) return;
    // Tolerate proxies that drop the `data:` prefix on JSON lines.
    const trimmed = line.trim();
    if (trimmed.startsWith("{")) {
      try {
        acc.handleChunk(JSON.parse(trimmed));
      } catch (err) {
        if (isNonRetryable(err)) throw err;
      }
    }
  };

  const onAbort = () => cancelReader(reader, abortError(opts.signal));
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (!doneSeen) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      const { value, done } = await reader.read();
      if (done) break;
      if (opts.signal?.aborted) throw abortError(opts.signal);
      if (value) buffer += decoder.decode(value, { stream: true });
      let nlIndex: number;
      while ((nlIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        processLine(line);
        if (doneSeen) break;
      }
    }
    if (opts.signal?.aborted) throw abortError(opts.signal);
    if (doneSeen) {
      cancelReader(reader);
    } else {
      buffer += decoder.decode();
      if (buffer.length > 0) processLine(buffer);
    }
    if (opts.signal?.aborted) throw abortError(opts.signal);
  } catch (err) {
    cancelReader(reader);
    if (opts.signal?.aborted) throw abortError(opts.signal);
    if (isAbortError(err)) throw err;
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore.
    }
  }
}

async function parseResponse(res: Response, opts: ChatOptions, acc: ChatAccumulator): Promise<void> {
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    await consumeSse(res, opts, acc);
    return;
  }

  const text = await readBodyText(res, opts.signal);
  if (opts.signal?.aborted) throw abortError(opts.signal);
  const trimmed = text.trim();
  if (!trimmed) throw new Error("LLM returned an empty response body");

  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Some proxies mislabel an SSE body as JSON; salvage it if it looks like SSE.
    if (/(^|\n)\s*data:/.test(text)) {
      parseSseText(text, acc);
      return;
    }
    throw new Error(`Invalid JSON in LLM response: ${truncateText(trimmed, 200)}`);
  }

  if (parsed && typeof parsed === "object" && (parsed as any).error) {
    throw markNonRetryable(new Error(`LLM API error: ${formatApiError((parsed as any).error)}`));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw markNonRetryable(new Error(`Unexpected LLM response: ${truncateText(trimmed, 200)}`));
  }
  if (!Array.isArray((parsed as any).choices)) {
    throw markNonRetryable(new Error(`Unexpected LLM response (missing choices): ${truncateText(trimmed, 200)}`));
  }
  acc.handleChunk(parsed);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build the JSON body for /chat/completions.
 *
 * `opts.messages` is passed through untouched, so a message whose `content` is
 * an array of multimodal parts (text + image_url, see `buildUserContent`)
 * reaches the wire verbatim, while plain string content keeps serializing as
 * `"content": "..."`.
 */
function buildRequestBody(opts: ChatOptions): Record<string, any> {
  const body: Record<string, any> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
  };
  if (Array.isArray(opts.tools) && opts.tools.length > 0) body.tools = opts.tools;
  if (typeof opts.maxTokens === "number" && Number.isFinite(opts.maxTokens)) {
    body.max_tokens = opts.maxTokens;
  }
  if (typeof opts.temperature === "number" && Number.isFinite(opts.temperature)) {
    body.temperature = opts.temperature;
  }
  return body;
}

function describeNetworkError(err: unknown, endpoint: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error && err.name && err.name !== "Error" ? `${err.name}: ` : "";
  const wrapped = new Error(
    `LLM request failed (${name}${message || "network error"}) for ${endpoint}`,
  );
  if (err instanceof Error && err.cause !== undefined) (wrapped as any).cause = err.cause;
  return wrapped;
}

/**
 * Stream an OpenAI-compatible chat completion.
 *
 * Retries transient failures (network errors, 408/409/425/429/5xx) up to 4
 * attempts total with exponential backoff. `onRetry(attempt, message)` is
 * invoked with the 1-based number of the attempt that just failed.
 */
export const streamChat: ChatFn = async (opts: ChatOptions): Promise<ChatResult> => {
  const endpoint = resolveChatEndpoint(opts.baseUrl);
  const requestBody = buildRequestBody(opts);
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) throw abortError(opts.signal);

    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "User-Agent": `inception/${VERSION}`,
          ...(opts.headers ?? {}),
          ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
        },
        body: JSON.stringify(requestBody),
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      if (isAbortError(err)) throw err;
      const networkError = describeNetworkError(err, endpoint);
      lastError = networkError;
      if (attempt < MAX_ATTEMPTS) {
        opts.onRetry?.(attempt, networkError.message);
        await sleep(retryDelayMs(attempt), opts.signal);
        continue;
      }
      throw networkError;
    }

    if (!res.ok) {
      let rawBody = "";
      try {
        rawBody = await readBodyText(res, opts.signal);
      } catch (err) {
        if (opts.signal?.aborted) throw abortError(opts.signal);
        rawBody = "";
      }
      if (opts.signal?.aborted) throw abortError(opts.signal);

      const message = formatHttpError(res.status, res.statusText, rawBody);
      if (isRetryableStatus(res.status) && attempt < MAX_ATTEMPTS) {
        lastError = new Error(message);
        opts.onRetry?.(attempt, message);
        await sleep(retryDelayMs(attempt), opts.signal);
        continue;
      }
      const httpError = new Error(message) as Error & { status?: number };
      httpError.status = res.status;
      throw httpError;
    }

    let emitted = false;
    const acc = new ChatAccumulator(opts, () => {
      emitted = true;
    });
    try {
      await parseResponse(res, opts, acc);
      return acc.result();
    } catch (err) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      if (isAbortError(err)) throw err;
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (!isNonRetryable(normalized) && !emitted && attempt < MAX_ATTEMPTS) {
        lastError = normalized;
        opts.onRetry?.(attempt, normalized.message);
        await sleep(retryDelayMs(attempt), opts.signal);
        continue;
      }
      throw normalized;
    }
  }

  throw lastError ?? new Error("LLM request failed after maximum retries");
};

// ---------------------------------------------------------------------------
// Multimodal content helpers (images in user messages)
// ---------------------------------------------------------------------------

/**
 * Build the `content` for a user message, carrying text plus images as data
 * URLs (OpenAI multimodal shape).
 *
 * No images (or an empty list) returns the plain `text` string, so text-only
 * messages serialize exactly as before. With images the result is an array:
 * the text part first (omitted when `text` is empty), then one `image_url`
 * part per image, in order.
 *
 * Reading the file into a data URL happens in the runtime — this only takes
 * already-prepared data URLs.
 */
export function buildUserContent(
  text: string,
  images?: { path: string; dataUrl: string }[],
): string | LlmContentPart[] {
  const list = Array.isArray(images) ? images : [];
  if (list.length === 0) return text;
  const parts: LlmContentPart[] = [];
  if (text) parts.push({ type: "text", text });
  for (const image of list) {
    parts.push({ type: "image_url", image_url: { url: image.dataUrl } });
  }
  return parts;
}

/** `data:image/<mime>;base64,<payload>` — the shape buildUserContent expects. */
const IMAGE_DATA_URL_RE = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=._-]+)*;base64,[a-z0-9+/=\s]+$/i;

/** True when `s` is a base64 image data URL (e.g. `data:image/png;base64,iVBOR…`). */
export function isImageDataUrl(s: string): boolean {
  if (typeof s !== "string") return false;
  return IMAGE_DATA_URL_RE.test(s.trim());
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/**
 * MIME type for an image file path, or null when the extension is not one of
 * the supported image types (png, jpg/jpeg, gif, webp — case-insensitive).
 */
export function imageMimeFromPath(path: string): string | null {
  if (typeof path !== "string") return null;
  const clean = path.trim().replace(/[?#].*$/, "");
  // Only look at the basename so directory names with dots don't confuse us.
  const base = clean.slice(Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  // A leading dot (".png") is a dotfile without an extension, not an image name.
  if (dot <= 0) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME_BY_EXT, ext) ? IMAGE_MIME_BY_EXT[ext] : null;
}

// ---------------------------------------------------------------------------
// Tool argument parsing
// ---------------------------------------------------------------------------

/**
 * Parse the raw JSON arguments string from a tool call.
 *
 * Empty/whitespace arguments (common for no-argument tools) yield `{}`.
 * A single surrounding Markdown code fence is tolerated. The parsed value must
 * be a JSON object (not null, array or primitive).
 */
export function parseToolArguments(
  raw: string,
): { ok: true; value: any } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: `Tool arguments must be a string (got ${typeof raw})` };
  }
  let text = raw.trim();
  if (text === "") return { ok: true, value: {} };

  const fenced = text.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/);
  if (fenced) {
    text = fenced[1].trim();
    if (text === "") return { ok: true, value: {} };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid JSON in tool arguments: ${detail}` };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const kind = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
    return { ok: false, error: `Tool arguments must be a JSON object, got ${kind}` };
  }

  return { ok: true, value: parsed };
}
