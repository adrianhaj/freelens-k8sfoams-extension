import type { Completion, CompletionRequest, TokenUsage } from "../common/ipc";

/** A local model can need minutes. */
const TIMEOUT = 600_000;

export interface Connection {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null }; delta?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  error?: { message?: string } | string;
}

function usageOf({ usage }: ChatResponse): TokenUsage | null {
  const { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } = usage ?? {};

  return prompt === undefined || completion === undefined || total === undefined ? null : { prompt, completion, total };
}

const errorOf = ({ error }: ChatResponse) => (typeof error === "string" ? error : error?.message);

async function rejection(response: Response): Promise<Error> {
  if (response.status === 401) {
    return new Error("The LLM provider rejected the API key");
  }
  if (response.status === 429) {
    return new Error("The LLM provider is rate limiting this key. Try again later");
  }

  const text = await response.text();
  let message: string | undefined;

  try {
    message = errorOf(JSON.parse(text));
  } catch {
    message = text.slice(0, 300);
  }

  return new Error(`The LLM provider answered ${response.status}: ${message ?? ""}`);
}

/** The JSON of each `data:` line of a Server-Sent Events body. */
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatResponse> {
  const decoder = new TextDecoder();
  let rest = "";

  for await (const chunk of body) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);

    rest = lines.pop() ?? "";
    for (const line of lines) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";

      if (data && data !== "[DONE]") {
        yield JSON.parse(data);
      }
    }
  }
}

/** One chat completion of an OpenAI-compatible API, in pieces when there is an `onDelta`. Never retries. */
export async function complete(
  fetch: typeof globalThis.fetch,
  { baseUrl, model, apiKey }: Connection,
  { messages, responseFormat }: CompletionRequest,
  onDelta?: (text: string) => void,
): Promise<Completion> {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  let response: Response;

  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0,
        ...(responseFormat && { response_format: responseFormat }),
        ...(onDelta && { stream: true, stream_options: { include_usage: true } }),
      }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (error) {
    throw (error as Error).name === "TimeoutError"
      ? new Error(`The model did not answer within ${TIMEOUT / 1000} s`)
      : new Error(`Cannot reach the LLM provider at ${baseUrl}`);
  }
  if (!response.ok) {
    throw await rejection(response);
  }

  let text = "";
  let usage: TokenUsage | null = null;

  if (onDelta && response.body) {
    for await (const event of events(response.body)) {
      const problem = errorOf(event);
      const delta = event.choices?.[0]?.delta?.content;

      if (problem) {
        throw new Error(`The model stopped answering: ${problem}`);
      }
      usage = usageOf(event) ?? usage;
      if (delta) {
        text += delta;
        onDelta(delta);
      }
    }
  } else {
    const body = (await response.json()) as ChatResponse;

    text = body.choices?.[0]?.message?.content ?? "";
    usage = usageOf(body);
  }
  if (!text.trim()) {
    throw new Error("The model returned an empty answer");
  }

  return { text, usage };
}
