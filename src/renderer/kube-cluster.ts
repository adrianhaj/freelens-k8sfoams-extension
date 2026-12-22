import {
  type ApiDisruptionBudget,
  type ApiNode,
  type ApiPod,
  extractDisruptionBudget,
  extractNode,
  extractPod,
} from "../common/core/extractors";
import { podKey } from "../common/core/pod-audit";
import { sum } from "../common/core/python";
import { convertCpu, convertMemory, type Quantities } from "../common/core/resources";

import type { Renderer } from "@freelensapp/extensions";

import type { Cluster, Usage } from "./api";

const PAGE_SIZE = 500;
const MIN_RETRY_DELAY = 500;
const MAX_RETRY_DELAY = 30_000;
/** How long the watches stay open after the page closes, so that coming back is instant. */
const IDLE_TIMEOUT = 5 * 60_000;
/** Finished pods keep their requests in the API but reserve nothing. */
const ACTIVE_PODS = "status.phase!=Succeeded,status.phase!=Failed";
const GONE = 410;

const METRICS_HINTS: Record<number, string> = {
  403: "you may not list metrics.k8s.io pods and nodes",
  404: "metrics-server is not installed",
  503: "metrics-server is not ready",
};

/** The part of the host's client that is used here. */
export type KubeClient = Pick<Renderer.K8sApi.KubeJsonApi, "getResponse">;

type Query = Record<string, string | number | boolean>;

interface ListPage<T> {
  items?: T[];
  metadata?: { resourceVersion?: string; continue?: string };
}

type WatchEvent<T> =
  | { type: "ADDED" | "MODIFIED" | "DELETED" | "BOOKMARK"; object: T & { metadata: { resourceVersion?: string } } }
  | { type: "ERROR"; object: { code?: number; message?: string } };

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const statusOf = (error: unknown) => (error instanceof HttpError ? error.status : undefined);

async function request(client: KubeClient, path: string, query: Query, signal?: AbortSignal) {
  const response = await client.getResponse(path, { query }, { signal });

  if (!response.ok) {
    const text = await response.text();
    let message = text.trim();

    try {
      message = JSON.parse(text).message || message;
    } catch {
      // Not a Kubernetes Status, for example the error page of a proxy.
    }
    throw new HttpError(response.status, message || `${path} answered ${response.status}`);
  }

  return response;
}

/** Every item of a LIST, page by page, and the version a WATCH can go on from. */
async function listAll<T>(client: KubeClient, path: string, query: Query = {}, signal?: AbortSignal) {
  const items: T[] = [];
  let token: string | undefined;

  for (;;) {
    const pageQuery = { ...query, limit: PAGE_SIZE, ...(token && { continue: token }) };
    const page = (await (await request(client, path, pageQuery, signal)).json()) as ListPage<T>;

    items.push(...(page.items ?? []));
    token = page.metadata?.continue;
    if (!token) {
      return { items, resourceVersion: page.metadata?.resourceVersion };
    }
  }
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let rest = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        return;
      }

      const parts = (rest + decoder.decode(value, { stream: true })).split("\n");

      rest = parts.pop() ?? "";
      yield* parts.filter(Boolean);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function messageOf(error: unknown): string {
  const { message } = (error ?? {}) as { message?: string };

  return message || String(error);
}

/** Keeps the items of one resource current with a LIST and a WATCH. */
class Informer<Raw, Item extends { name: string }> {
  private items = new Map<string, { item: Item; json: string }>();
  private error?: Error;
  private readonly synced = Promise.withResolvers<void>();

  constructor(
    private readonly client: KubeClient,
    private readonly path: string,
    private readonly query: Query,
    private readonly extract: (raw: Raw) => Item | null,
    private readonly keyOf: (raw: Raw) => string,
    private readonly onChange: () => void,
  ) {}

  /** The current items, once the first LIST has answered. */
  async read(): Promise<Item[]> {
    await this.synced.promise;
    if (this.error) {
      throw this.error;
    }

    return [...this.items.values()].map(({ item }) => item);
  }

  /** Lists and watches until `signal` aborts. A failed watch keeps the last items, only a failed LIST is reported. */
  async run(signal: AbortSignal): Promise<void> {
    let resourceVersion: string | undefined;
    let failures = 0;

    while (!signal.aborted) {
      try {
        resourceVersion ??= await this.list(signal).catch((error) => {
          if (!signal.aborted) {
            this.fail(new Error(messageOf(error)));
          }
          throw error;
        });
        resourceVersion = await this.watch(resourceVersion, signal);
        failures = 0;
      } catch {
        resourceVersion = undefined;
        failures += 1;
      }
      if (!signal.aborted) {
        // Also after a normal end, so a server that ends each stream at once is not flooded.
        await new Promise((done) => setTimeout(done, Math.min(MAX_RETRY_DELAY, MIN_RETRY_DELAY * 2 ** failures)));
      }
    }
  }

  private fail(error: Error) {
    const isNew = this.error?.message !== error.message;

    this.error = error;
    this.synced.resolve();
    if (isNew) {
      this.onChange();
    }
  }

  private async list(signal: AbortSignal): Promise<string | undefined> {
    const { items, resourceVersion } = await listAll<Raw>(this.client, this.path, this.query, signal);
    const before = this.items;
    const hadError = this.error !== undefined;

    this.items = new Map();
    this.error = undefined;
    for (const raw of items) {
      this.put(raw);
    }
    this.synced.resolve();
    if (
      hadError ||
      before.size !== this.items.size ||
      [...this.items].some(([key, { json }]) => before.get(key)?.json !== json)
    ) {
      this.onChange();
    }

    return resourceVersion;
  }

  /** Follows the changes until the server ends the stream. Returns the version to go on from. */
  private async watch(from: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    const query = { ...this.query, watch: true, allowWatchBookmarks: true, resourceVersion: from ?? "" };
    const { body } = await request(this.client, this.path, query, signal);
    let resourceVersion = from;

    if (!body) {
      throw new Error(`The watch of ${this.path} has no body`);
    }
    for await (const line of lines(body)) {
      const event: WatchEvent<Raw> = JSON.parse(line);

      if (event.type === "ERROR") {
        if (event.object.code === GONE) {
          return undefined;
        }
        throw new Error(event.object.message ?? `The watch of ${this.path} failed`);
      }
      resourceVersion = event.object.metadata.resourceVersion;
      if (event.type === "BOOKMARK") {
        continue;
      }

      const isChanged = event.type === "DELETED" ? this.items.delete(this.keyOf(event.object)) : this.put(event.object);

      if (isChanged) {
        this.onChange();
      }
    }

    return resourceVersion;
  }

  /** Whether the item differs from the known one. A node reports its status every few seconds, mostly unchanged. */
  private put(raw: Raw): boolean {
    const key = this.keyOf(raw);
    const item = this.extract(raw);

    if (!item) {
      return this.items.delete(key);
    }

    const json = JSON.stringify(item);
    const isChanged = this.items.get(key)?.json !== json;

    this.items.set(key, { item, json });

    return isChanged;
  }
}

const usageOf = (usage: Quantities = {}) => ({
  cpu: convertCpu(usage.cpu ?? 0),
  memory: convertMemory(usage.memory ?? 0),
});

const isActive = (pod: ApiPod) => pod.status?.phase !== "Succeeded" && pod.status?.phase !== "Failed";

/** The cluster of a Freelens frame. Its watches start with the first read. */
export class KubeCluster implements Cluster {
  private readonly listeners = new Set<() => void>();
  private watches?: {
    nodes: Informer<ApiNode, ReturnType<typeof extractNode>>;
    pods: Informer<ApiPod, ReturnType<typeof extractPod>>;
    controller: AbortController;
  };
  private idleTimer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly context: string,
    private readonly client: KubeClient,
  ) {}

  /** Called while the page is open. */
  open(): void {
    clearTimeout(this.idleTimer);
  }

  close(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), IDLE_TIMEOUT);
  }

  stop(): void {
    clearTimeout(this.idleTimer);
    this.watches?.controller.abort();
    this.watches = undefined;
  }

  async read() {
    this.watches ??= this.start();

    const [nodes, pods] = await Promise.all([this.watches.nodes.read(), this.watches.pods.read()]);

    return { nodes, pods };
  }

  subscribe(onChange: () => void) {
    this.listeners.add(onChange);

    return () => this.listeners.delete(onChange);
  }

  async readDisruptionBudgets() {
    try {
      const { items } = await listAll<ApiDisruptionBudget>(this.client, "/apis/policy/v1/poddisruptionbudgets");

      return items.map(extractDisruptionBudget);
    } catch (error) {
      if ([403, 404].includes(statusOf(error) ?? 0)) {
        return null;
      }
      throw new Error(messageOf(error));
    }
  }

  async readUsage(): Promise<Usage> {
    type Metrics = { metadata: { name: string; namespace: string }; usage?: Quantities };

    try {
      const [nodes, pods] = await Promise.all([
        listAll<Metrics>(this.client, "/apis/metrics.k8s.io/v1beta1/nodes"),
        listAll<Metrics & { containers?: { usage?: Quantities }[] }>(this.client, "/apis/metrics.k8s.io/v1beta1/pods"),
      ]);

      return {
        available: true,
        reason: null,
        nodes: Object.fromEntries(nodes.items.map(({ metadata, usage }) => [metadata.name, usageOf(usage)])),
        pods: Object.fromEntries(
          pods.items.map(({ metadata, containers = [] }) => {
            const usages = containers.map((c) => usageOf(c.usage));

            return [podKey(metadata), { cpu: sum(usages.map((u) => u.cpu)), memory: sum(usages.map((u) => u.memory)) }];
          }),
        ),
      };
    } catch (error) {
      const status = statusOf(error);

      if (!status) {
        throw new Error(messageOf(error));
      }

      return {
        available: false,
        reason: `metrics.k8s.io answered ${status}: ${METRICS_HINTS[status] ?? messageOf(error)}`,
        nodes: {},
        pods: {},
      };
    }
  }

  private start() {
    const controller = new AbortController();
    const onChange = () => this.listeners.forEach((notify) => notify());
    const nodes = new Informer(
      this.client,
      "/api/v1/nodes",
      {},
      extractNode,
      (raw: ApiNode) => raw.metadata.name,
      onChange,
    );
    const pods = new Informer(
      this.client,
      "/api/v1/pods",
      { fieldSelector: ACTIVE_PODS },
      (raw: ApiPod) => (isActive(raw) ? extractPod(raw) : null),
      (raw: ApiPod) => `${raw.metadata.namespace}/${raw.metadata.name}`,
      onChange,
    );

    void nodes.run(controller.signal);
    void pods.run(controller.signal);

    return { nodes, pods, controller };
  }
}
