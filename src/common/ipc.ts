import type { Message } from "./core/advisor";

/** The channels between the renderer and main. */
export const FETCH_PRICES = "fetch-prices";
export const ADVISOR_STATUS = "advisor-status";
export const ADVISOR_COMPLETE = "advisor-complete";
/** Broadcast by main: request id, then a piece of the answer. */
export const ADVISOR_DELTA = "advisor-delta";

/** An error as a value, because Electron rewrites the message of one thrown over IPC. */
export type Answer<T> = { ok: T } | { error: string };

export interface AdvisorStatus {
  enabled: boolean;
  model: string | null;
}

export interface TokenUsage {
  prompt: number;
  completion: number;
  total: number;
}

export interface CompletionRequest {
  messages: Message[];
  responseFormat?: object;
  /** Set to get the answer in pieces on ADVISOR_DELTA too. */
  streamId?: string;
}

export interface Completion {
  text: string;
  usage: TokenUsage | null;
}

export async function answer<T>(run: () => Promise<T>): Promise<Answer<T>> {
  try {
    return { ok: await run() };
  } catch (error) {
    return { error: error instanceof Error && error.message ? error.message : String(error) };
  }
}

export function unwrap<T>(result: Answer<T>): T {
  if ("error" in result) {
    throw new Error(result.error);
  }

  return result.ok;
}
