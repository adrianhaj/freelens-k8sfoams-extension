import {
  buildAdvisorMessages,
  buildChatMessages,
  type Message,
  parseRecommendations,
  RECOMMENDATIONS_FORMAT,
  type Recommendation,
} from "../common/core/advisor";
import { combined } from "../common/core/mapper";
import { type FetchPrices, PriceBook, type PriceSnapshot } from "../common/core/pricing";
import { parseExtraNodes, parsePodSpec, parseReplicaCount } from "../common/core/requests";
import * as scheduler from "../common/core/scheduler";
import { buildSummary, type SummaryOptions, unredact, unredactStream } from "../common/core/summary";

import type { DisruptionBudget, NodeResources, PodResources } from "../common/core/dtos";
import type { AdvisorStatus, Completion, CompletionRequest, TokenUsage } from "../common/ipc";

export interface Snapshot {
  nodes: NodeResources[];
  pods: PodResources[];
}

type Amount = { cpu: number; memory: number };

export interface Usage {
  available: boolean;
  /** Why there is no usage. */
  reason: string | null;
  nodes: Record<string, Amount>;
  /** By "namespace/name". */
  pods: Record<string, Amount>;
}

/** One cluster on the dashboard, real or generated. */
export interface Cluster {
  context: string;
  read(): Promise<Snapshot>;
  /** null when they cannot be read. */
  readDisruptionBudgets(): Promise<DisruptionBudget[] | null>;
  readUsage(): Promise<Usage>;
  /** Returns the function that unsubscribes. */
  subscribe(onChange: () => void): () => void;
}

export interface Advisor {
  status(): Promise<AdvisorStatus>;
  complete(request: Omit<CompletionRequest, "streamId">, onDelta?: (text: string) => void): Promise<Completion>;
}

export interface ApiOptions {
  clusters: Cluster[];
  prices: Promise<PriceSnapshot>;
  fetchPrices?: FetchPrices;
  fitPresets?: unknown[];
  advisor?: Advisor;
}

/** A burst of changes within this time becomes one. */
const DEBOUNCE = 1000;

const NO_ADVISOR: Advisor = {
  status: async () => ({ enabled: false, model: null }),
  complete: async () => {
    throw new Error("The advisor is not configured");
  },
};

/** Reports changes in the way of the EventSource that the frontend was written for. */
class ChangeStream {
  onerror: (() => void) | null = null;
  readyState = 1;
  private readonly unsubscribe: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private lastSent = 0;
  private readonly events = new EventTarget();

  constructor(subscribe: Cluster["subscribe"]) {
    this.unsubscribe = subscribe(() => {
      this.timer ??= setTimeout(
        () => {
          this.timer = undefined;
          this.lastSent = Date.now();
          this.events.dispatchEvent(new Event("changed"));
        },
        Math.max(0, this.lastSent + DEBOUNCE - Date.now()),
      );
    });
    queueMicrotask(() => this.events.dispatchEvent(new Event("ready")));
  }

  addEventListener(type: "ready" | "changed", listener: () => void) {
    this.events.addEventListener(type, listener);
  }

  close() {
    this.readyState = 2;
    this.unsubscribe();
    clearTimeout(this.timer);
  }
}

/** The calls that the k8sfoams frontend makes, answered in this process instead of by its HTTP server. */
export function createApi({ clusters, prices, fetchPrices, fitPresets = [], advisor = NO_ADVISOR }: ApiOptions) {
  const listeners = new Set<() => void>();
  const priceBook = prices.then(
    (snapshot) => new PriceBook(snapshot, fetchPrices, () => listeners.forEach((notify) => notify())),
  );
  const lastAdvice = new Map<string, { key: string; recommendations: Recommendation[]; usage: TokenUsage | null }>();

  const clusterOf = (context: string): Cluster => {
    const cluster = clusters.find((c) => c.context === context);

    if (!cluster) {
      throw new Error(`Unknown cluster: ${context}`);
    }

    return cluster;
  };

  const summarize = async (context: string, options: Pick<SummaryOptions, "redact" | "scope" | "mentioned">) => {
    const cluster = clusterOf(context);
    const { nodes, pods } = await cluster.read();

    return buildSummary(combined(nodes, pods, await priceBook), {
      ...options,
      ...(!options.scope && {
        pending: scheduler.simulatePending(nodes, pods),
        consolidation: scheduler.simulateConsolidation(nodes, pods, await cluster.readDisruptionBudgets()),
      }),
    });
  };

  const advisorMessages = async (context: string, redact: boolean, scope: string[] | null) => {
    const { payload, mapping } = await summarize(context, { redact, scope });

    if (payload.scope?.pods === 0) {
      throw new Error("No pods match. Change the query or the pin, or clear them to ask about the whole cluster");
    }

    return { messages: buildAdvisorMessages(payload), mapping };
  };

  return {
    isStatic: false,
    contexts: async () => clusters.map(({ context }, i) => ({ context, active: i === 0 })),
    resources: async (context: string) => {
      const { nodes, pods } = await clusterOf(context).read();

      return combined(nodes, pods, await priceBook);
    },
    usage: async (context: string) => clusterOf(context).readUsage(),
    fit: async (context: string, spec: { extraNodes?: unknown }) => {
      const pod = parsePodSpec(spec);
      const extraNodes = parseExtraNodes(spec.extraNodes);
      const { nodes, pods } = await clusterOf(context).read();

      return scheduler.simulateFit(pod, nodes, pods, extraNodes);
    },
    drain: async (context: string, nodeName: string, extraNodes?: unknown) => {
      const extra = parseExtraNodes(extraNodes);
      const cluster = clusterOf(context);
      const { nodes, pods } = await cluster.read();
      const result = scheduler.simulateDrain(nodeName, nodes, pods, await cluster.readDisruptionBudgets(), extra);

      if (!result) {
        throw new Error(`Node ${nodeName} not found`);
      }

      return result;
    },
    pending: async (context: string, extraNodes?: unknown) => {
      const extra = parseExtraNodes(extraNodes);
      const { nodes, pods } = await clusterOf(context).read();

      return scheduler.simulatePending(nodes, pods, extra);
    },
    consolidation: async (context: string) => {
      const cluster = clusterOf(context);
      const { nodes, pods } = await cluster.read();

      return scheduler.simulateConsolidation(nodes, pods, await cluster.readDisruptionBudgets());
    },
    replicas: async (context: string, workload: { namespace: string; kind: string; name: string }, count: unknown) => {
      const { namespace, kind, name } = workload;
      const copies = parseReplicaCount(count);

      if (kind in scheduler.DRAIN_SKIPPED_OWNERS) {
        throw new Error(`${kind} pods have no replica count to scale`);
      }

      const { nodes, pods } = await clusterOf(context).read();
      const result = scheduler.simulateReplicas(namespace, kind, name, copies, nodes, pods);

      if (!result) {
        throw new Error(`Workload ${namespace}/${kind}/${name} not found`);
      }

      return result;
    },
    events: (context: string) =>
      new ChangeStream((onChange) => {
        const unsubscribe = clusterOf(context).subscribe(onChange);

        listeners.add(onChange);

        return () => {
          listeners.delete(onChange);
          unsubscribe();
        };
      }),
    fitPresets: async () => fitPresets,
    advisorStatus: () => advisor.status(),
    advisorPreview: async (context: string, redact: boolean, scope: string[] | null) => ({
      model: (await advisor.status()).model,
      messages: (await advisorMessages(context, redact, scope)).messages,
    }),
    advisor: async (context: string, redact: boolean, scope: string[] | null) => {
      const { model } = await advisor.status();
      const { messages, mapping } = await advisorMessages(context, redact, scope);
      const key = JSON.stringify([model, messages]);
      const cached = lastAdvice.get(context);

      // The same question again spends no tokens.
      if (cached?.key === key) {
        return { model, cached: true, recommendations: cached.recommendations, usage: cached.usage };
      }

      const { text, usage } = await advisor.complete({ messages, responseFormat: RECOMMENDATIONS_FORMAT });
      const recommendations = unredact(parseRecommendations(text), mapping);

      lastAdvice.set(context, { key, recommendations, usage });

      return { model, cached: false, recommendations, usage };
    },
    assistant: async (
      context: string,
      { question, history, redact }: { question: string; history: Message[]; redact: boolean },
      onDelta: (text: string) => void,
    ) => {
      const { model } = await advisor.status();
      const previous = history.findLast((turn) => turn.role === "user")?.content ?? "";
      const { payload, mapping } = await summarize(context, { redact, mentioned: `${question}\n${previous}` });
      const { messages, sources } = buildChatMessages(question, history, payload, mapping);
      const stream = unredactStream(mapping, onDelta);
      const { text, usage } = await advisor.complete({ messages }, stream.push);

      stream.end();

      return { model, answer: unredact(text.trim(), mapping), sources, usage };
    },
  };
}

export type DashboardApi = ReturnType<typeof createApi>;
