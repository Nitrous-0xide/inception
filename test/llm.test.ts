import { afterEach, describe, expect, test } from "bun:test";
import { parseToolArguments, streamChat } from "../src/llm";
import type { ChatOptions } from "../src/types";

type MockServer = ReturnType<typeof Bun.serve>;

const servers: MockServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    try {
      server.stop(true);
    } catch {
      // Ignore cleanup errors.
    }
  }
});

function mockServer(fetchHandler: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: fetchHandler,
  });
  servers.push(server);
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
  };
}

function baseOpts(baseUrl: string, overrides: Partial<ChatOptions> = {}): ChatOptions {
  return {
    baseUrl,
    apiKey: "test-key",
    model: "test-model",
    messages: [
      { role: "system", content: "You are a test." },
      { role: "user", content: "Hello" },
    ],
    tools: [],
    ...overrides,
  };
}

function chunkedResponse(parts: Uint8Array[], contentType = "text/event-stream"): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= parts.length) {
        controller.close();
        return;
      }
      controller.enqueue(parts[index++]);
      // Yield so chunks are delivered as separate network reads.
      await Bun.sleep(1);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  throw new Error("Expected promise to reject, but it resolved");
}

describe("streamChat", () => {
  test("streams SSE content, reasoning and fragmented tool calls", async () => {
    const events: any[] = [
      { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Let me " } }] },
      { choices: [{ index: 0, delta: { reasoning: "think." } }] },
      { choices: [{ index: 0, delta: { content: "Hel" } }] },
      { choices: [{ index: 0, delta: { content: "lo 👋" } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_abc",
                  type: "function",
                  function: { name: "read", arguments: '{"pa' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 1,
                  type: "function",
                  function: { name: "sh", arguments: '{"command":"echo ' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 1, function: { name: "ell", arguments: 'hi"}' } }],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } },
      "[DONE]",
    ];

    const sseText =
      ": keepalive\n\n" +
      events
        .map((ev) => `data: ${typeof ev === "string" ? ev : JSON.stringify(ev)}\n\n`)
        .join("");

    // Split the raw UTF-8 bytes at arbitrary boundaries (may split SSE lines and emoji).
    const bytes = new TextEncoder().encode(sseText);
    const parts: Uint8Array[] = [];
    const sizes = [7, 3, 11, 5, 13, 2, 17, 19, 23];
    let pos = 0;
    let sizeIndex = 0;
    while (pos < bytes.length) {
      const size = sizes[sizeIndex % sizes.length];
      parts.push(bytes.slice(pos, pos + size));
      pos += size;
      sizeIndex++;
    }

    const seenRequests: Array<{
      method: string;
      path: string;
      auth: string | null;
      contentType: string | null;
    }> = [];
    let capturedBody: any = null;

    const { baseUrl } = mockServer(async (req) => {
      const url = new URL(req.url);
      seenRequests.push({
        method: req.method,
        path: url.pathname,
        auth: req.headers.get("authorization"),
        contentType: req.headers.get("content-type"),
      });
      capturedBody = await req.json();
      return chunkedResponse(parts);
    });

    const contentDeltas: string[] = [];
    const reasoningDeltas: string[] = [];
    const tools = [
      {
        type: "function" as const,
        function: {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ];

    const result = await streamChat(
      baseOpts(baseUrl, {
        tools,
        maxTokens: 512,
        temperature: 0.25,
        onContent: (d) => contentDeltas.push(d),
        onReasoning: (d) => reasoningDeltas.push(d),
      }),
    );

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0].method).toBe("POST");
    expect(seenRequests[0].path).toBe("/v1/chat/completions");
    expect(seenRequests[0].auth).toBe("Bearer test-key");
    expect(seenRequests[0].contentType).toContain("application/json");

    expect(capturedBody.model).toBe("test-model");
    expect(capturedBody.stream).toBe(true);
    expect(capturedBody.max_tokens).toBe(512);
    expect(capturedBody.temperature).toBe(0.25);
    expect(capturedBody.tools).toEqual(tools);
    expect(capturedBody.messages).toHaveLength(2);

    expect(contentDeltas).toEqual(["Hel", "lo 👋"]);
    expect(reasoningDeltas).toEqual(["Let me ", "think."]);
    expect(result.content).toBe("Hello 👋");
    expect(result.reasoning).toBe("Let me think.");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 20, totalTokens: 30 });

    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]).toEqual({
      id: "call_abc",
      type: "function",
      function: { name: "read", arguments: '{"path":"README.md"}' },
    });
    expect(result.toolCalls[1].type).toBe("function");
    expect(result.toolCalls[1].function).toEqual({
      name: "shell",
      arguments: '{"command":"echo hi"}',
    });
    // Missing id must be generated.
    expect(result.toolCalls[1].id).toMatch(/^call_/);
    expect(result.toolCalls[1].id).not.toBe(result.toolCalls[0].id);
  });

  test("accepts a non-streaming JSON response", async () => {
    let capturedBody: any = null;
    const { baseUrl } = mockServer(async (req) => {
      capturedBody = await req.json();
      return jsonResponse({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Final answer",
              reasoning_content: "Because reasons",
              tool_calls: [
                {
                  id: "call_x",
                  type: "function",
                  function: { name: "write", arguments: '{"path":"a.txt","content":"hi"}' },
                },
                {
                  type: "function",
                  function: { name: "noop", arguments: "" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
      });
    });

    const contentDeltas: string[] = [];
    const reasoningDeltas: string[] = [];
    const result = await streamChat(
      baseOpts(baseUrl, {
        onContent: (d) => contentDeltas.push(d),
        onReasoning: (d) => reasoningDeltas.push(d),
      }),
    );

    expect(capturedBody.stream).toBe(true);
    // Empty tools array should be omitted from the request body.
    expect(capturedBody.tools).toBeUndefined();

    expect(contentDeltas).toEqual(["Final answer"]);
    expect(reasoningDeltas).toEqual(["Because reasons"]);
    expect(result.content).toBe("Final answer");
    expect(result.reasoning).toBe("Because reasons");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.usage).toEqual({ promptTokens: 5, completionTokens: 7, totalTokens: 12 });
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]).toEqual({
      id: "call_x",
      type: "function",
      function: { name: "write", arguments: '{"path":"a.txt","content":"hi"}' },
    });
    expect(result.toolCalls[1].type).toBe("function");
    expect(result.toolCalls[1].function).toEqual({ name: "noop", arguments: "" });
    expect(result.toolCalls[1].id).toMatch(/^call_/);
  });

  test("defaults finishReason to stop and omits usage when absent", async () => {
    const { baseUrl } = mockServer(() =>
      jsonResponse({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
    );
    const result = await streamChat(baseOpts(baseUrl));
    expect(result.content).toBe("ok");
    expect(result.reasoning).toBe("");
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toBeUndefined();
  });

  test("retries transient HTTP failures and succeeds", async () => {
    let attempts = 0;
    const { baseUrl } = mockServer(() => {
      attempts++;
      if (attempts === 1) {
        return jsonResponse({ error: { message: "boom one" } }, 500);
      }
      if (attempts === 2) {
        return new Response("slow down", {
          status: 429,
          headers: { "content-type": "text/plain" },
        });
      }
      return jsonResponse({
        choices: [{ message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
      });
    });

    const retries: Array<{ attempt: number; message: string }> = [];
    const result = await streamChat(
      baseOpts(baseUrl, {
        onRetry: (attempt, message) => retries.push({ attempt, message }),
      }),
    );

    expect(attempts).toBe(3);
    expect(result.content).toBe("recovered");
    expect(retries).toHaveLength(2);
    expect(retries[0].attempt).toBe(1);
    expect(retries[0].message).toContain("500");
    expect(retries[0].message).toContain("boom one");
    expect(retries[1].attempt).toBe(2);
    expect(retries[1].message).toContain("429");
    expect(retries[1].message).toContain("slow down");
  });

  test("does not retry non-retryable HTTP errors and reports useful details", async () => {
    let attempts = 0;
    const { baseUrl } = mockServer(() => {
      attempts++;
      return jsonResponse({ error: { message: "bad model" } }, 400);
    });

    const retries: Array<{ attempt: number; message: string }> = [];
    const err = await rejection(
      streamChat(
        baseOpts(baseUrl, {
          onRetry: (attempt, message) => retries.push({ attempt, message }),
        }),
      ),
    );

    expect(attempts).toBe(1);
    expect(retries).toHaveLength(0);
    expect(err.message).toContain("400");
    expect(err.message).toContain("bad model");
    expect((err as any).status).toBe(400);
  });

  test("stops after 4 attempts on persistent retryable errors", async () => {
    let attempts = 0;
    const { baseUrl } = mockServer(() => {
      attempts++;
      return new Response("service unavailable", {
        status: 503,
        headers: { "content-type": "text/plain" },
      });
    });

    const retries: Array<{ attempt: number; message: string }> = [];
    const err = await rejection(
      streamChat(
        baseOpts(baseUrl, {
          onRetry: (attempt, message) => retries.push({ attempt, message }),
        }),
      ),
    );

    expect(attempts).toBe(4);
    expect(retries.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(err.message).toContain("503");
    expect(err.message).toContain("service unavailable");
  });

  test("aborts before sending when the signal is already aborted", async () => {
    let requests = 0;
    const { baseUrl } = mockServer(() => {
      requests++;
      return jsonResponse({ choices: [] });
    });

    const controller = new AbortController();
    controller.abort();

    const err = await rejection(
      streamChat(baseOpts(baseUrl, { signal: controller.signal })),
    );
    expect(err.name).toBe("AbortError");
    expect(requests).toBe(0);
  });

  test("aborts mid-stream without retrying", async () => {
    const encoder = new TextEncoder();
    let requests = 0;
    const { baseUrl } = mockServer(() => {
      requests++;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
            ),
          );
          // Intentionally never close: simulates an open SSE stream.
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const controller = new AbortController();
    let seen = "";
    const retries: unknown[] = [];

    const err = await rejection(
      streamChat(
        baseOpts(baseUrl, {
          signal: controller.signal,
          onContent: (delta) => {
            seen += delta;
            controller.abort();
          },
          onRetry: (...args) => retries.push(args),
        }),
      ),
    );

    expect(err.name).toBe("AbortError");
    expect(seen).toBe("partial");
    expect(requests).toBe(1);
    expect(retries).toHaveLength(0);
  });
});

describe("parseToolArguments", () => {
  test("parses a JSON object", () => {
    const result = parseToolArguments('{"path":"a.txt","options":{"recursive":true},"n":3}');
    expect(result).toEqual({
      ok: true,
      value: { path: "a.txt", options: { recursive: true }, n: 3 },
    });
  });

  test("treats empty or whitespace-only arguments as an empty object", () => {
    expect(parseToolArguments("")).toEqual({ ok: true, value: {} });
    expect(parseToolArguments("   \n\t ")).toEqual({ ok: true, value: {} });
  });

  test("tolerates a surrounding markdown code fence", () => {
    expect(parseToolArguments('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseToolArguments('```\n{"b":2}\n```')).toEqual({ ok: true, value: { b: 2 } });
    expect(parseToolArguments("```json\n \n```")).toEqual({ ok: true, value: {} });
  });

  test("rejects invalid JSON with an error message", () => {
    for (const raw of ['{"a":', "{a:1}", '{"a":1} trailing', '{"a":1}{"b":2}']) {
      const result = parseToolArguments(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/JSON/i);
    }
  });

  test("rejects non-object JSON values", () => {
    for (const raw of ["null", "123", '"hello"', "true", "[1,2,3]"]) {
      const result = parseToolArguments(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/object/i);
    }
  });

  test("rejects non-string input gracefully", () => {
    const result = parseToolArguments(42 as any);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/string/i);
  });
});
