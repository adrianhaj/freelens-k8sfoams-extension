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
import { simulatePending } from "../common/core/scheduler";
import demoClustersUrl from "../common/upstream/demo-clusters.json.gz?inline";
import pricesUrl from "../common/upstream/prices.json.gz?inline";

import type { DisruptionBudget, NodeResources, PodResources } from "../common/core/dtos";
import type { PriceSnapshot } from "../common/core/pricing";
import type { Cluster, Usage } from "./api";

const CHURN_INTERVAL = 10_000;

/** Unpacks a gzipped JSON file that the bundle holds as a data: URL. */
async function unpack<T>(dataUrl: string): Promise<T> {
  const bytes = Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (char) => char.charCodeAt(0));

  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).json();
}

export const loadPrices = (): Promise<PriceSnapshot> => unpack(pricesUrl);

interface DemoData {
  context: string;
  nodes: ApiNode[];
  pods: ApiPod[];
  pdbs: ApiDisruptionBudget[];
  usage: Usage;
}

/** A generated cluster of k8sfoams. While somebody watches it, its pods get replaced now and then. */
export class DemoCluster implements Cluster {
  readonly context: string;
  private readonly nodes: NodeResources[];
  private pods: PodResources[];
  private readonly budgets: DisruptionBudget[];
  private readonly podUsage: Map<string, { cpu: number; memory: number }>;

  constructor({ context, nodes, pods, pdbs, usage }: DemoData) {
    this.context = context;
    this.nodes = nodes.map(extractNode);
    this.pods = pods.map(extractPod);
    this.budgets = pdbs.map(extractDisruptionBudget);
    this.podUsage = new Map(Object.entries(usage.pods));
  }

  async read() {
    return { nodes: this.nodes, pods: this.pods };
  }

  async readDisruptionBudgets() {
    return this.budgets;
  }

  async readUsage(): Promise<Usage> {
    const running = this.pods.filter((p) => p.nodeName !== null && this.podUsage.has(podKey(p)));
    const usageOf = (pod: PodResources) => this.podUsage.get(podKey(pod)) as { cpu: number; memory: number };

    return {
      available: true,
      reason: null,
      pods: Object.fromEntries(running.map((p) => [podKey(p), usageOf(p)])),
      nodes: Object.fromEntries(
        this.nodes.map((node) => {
          const usages = running.filter((p) => p.nodeName === node.name).map(usageOf);

          // The share of the kubelet and of the system, as in k8sfoams.
          return [
            node.name,
            {
              cpu: Math.round(node.cpu * 0.03) + sum(usages.map((u) => u.cpu)),
              memory: Math.round(node.memory * 0.05) + sum(usages.map((u) => u.memory)),
            },
          ];
        }),
      ),
    };
  }

  subscribe(onChange: () => void) {
    const timer = setInterval(() => {
      this.churn();
      onChange();
    }, CHURN_INTERVAL);

    return () => clearInterval(timer);
  }

  /** Replaces a pod of a Deployment. The new one is Pending until the next step. */
  churn(random = Math.random): void {
    const pending = this.pods.filter((p) => p.nodeName === null && this.podUsage.has(podKey(p)));

    if (pending.length > 0) {
      const { placements } = simulatePending(this.nodes, this.pods);
      const targets = new Map(placements.map((p) => [`${p.namespace}/${p.pod}`, p.to]));

      this.pods = this.pods.map((p) => (pending.includes(p) ? { ...p, nodeName: targets.get(podKey(p)) ?? null } : p));

      return;
    }

    const candidates = this.pods.filter((p) => p.nodeName !== null && p.ownerKind === "Deployment");
    const old = candidates[Math.floor(random() * candidates.length)];

    if (!old) {
      return;
    }

    const suffix = random().toString(36).slice(2, 7);
    const replacement = { ...old, name: old.name.replace(/[^-]+$/, suffix), nodeName: null };
    const usage = this.podUsage.get(podKey(old));

    if (usage) {
      this.podUsage.set(podKey(replacement), usage);
    }
    this.pods = this.pods.map((p) => (p === old ? replacement : p));
  }
}

export async function loadDemoClusters(): Promise<DemoCluster[]> {
  return (await unpack<DemoData[]>(demoClustersUrl)).map((data) => new DemoCluster(data));
}
