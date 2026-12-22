import { expect, it, vi } from "vitest";
import { complete } from "./llm";

const connection = { baseUrl: "http://localhost:11434/v1/", model: "qwen", apiKey: "secret" };
const messages = [{ role: "user" as const, content: "Hi" }];
const usage = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 };

it("streams the answer, also when an event is split over two chunks", async () => {
  const events = [
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\nda',
    'ta: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
    `data: {"choices":[],"usage":${JSON.stringify(usage)}}\n\ndata: [DONE]\n\n`,
  ];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(new TextEncoder().encode(event));
      }
      controller.close();
    },
  });
  const fetch = vi.fn().mockResolvedValue(new Response(body));
  const onDelta = vi.fn();

  expect(await complete(fetch, connection, { messages }, onDelta)).toEqual({
    text: "Hello",
    usage: { prompt: 1, completion: 2, total: 3 },
  });
  expect(onDelta.mock.calls).toEqual([["Hel"], ["lo"]]);

  const [url, init] = fetch.mock.calls[0];

  expect(url).toBe("http://localhost:11434/v1/chat/completions");
  expect(init.headers.Authorization).toBe("Bearer secret");
});

it.each([
  [new Response("", { status: 401 }), "rejected the API key"],
  [Response.json({ error: { message: "no such model" } }, { status: 404 }), "answered 404: no such model"],
  [Response.json({ choices: [{ message: { content: " " } }] }), "empty answer"],
])("says what went wrong", async (response, message) => {
  await expect(complete(async () => response, connection, { messages })).rejects.toThrow(message);
});

it("does not repeat the key in an error", async () => {
  const offline = async () => {
    throw new TypeError("fetch failed: Bearer secret");
  };

  await expect(complete(offline, connection, { messages })).rejects.toThrow(
    "Cannot reach the LLM provider at http://localhost:11434/v1/",
  );
});
