import { nodeWarnings, strandedDevices } from "./node-status";
import { nodeTopology } from "./node-topology";
import { podFindings, podKey, type Workload, workloadFindings } from "./pod-audit";
import { type PriceBook, providerOf } from "./pricing";
import { compare, count, groupBy } from "./python";

import type { ContainerResources, NodeResources, PodResources } from "./dtos";
import type { Amounts } from "./resources";

/** Pods that share a controller. Pending, static and naked pods are in none. */
function workloadsOf(placed: PodResources[]): Workload[] {
  const owned = placed.filter((p) => p.ownerKind && p.ownerKind !== "Node" && p.ownerName);

  return [...groupBy(owned, (p) => JSON.stringify([p.namespace, p.ownerKind, p.ownerName])).values()].map((pods) => ({
    namespace: pods[0].namespace,
    kind: pods[0].ownerKind as string,
    name: pods[0].ownerName as string,
    pods,
  }));
}

function requested(pods: PodResources[]): Amounts {
  const used: Amounts = {};

  for (const pod of pods) {
    for (const [name, amount] of Object.entries({ cpu: pod.cpu, memory: pod.memory, ...pod.extended })) {
      used[name] = (used[name] ?? 0) + amount;
    }
  }

  return used;
}

const container = (c: ContainerResources, init: boolean) => ({
  name: c.name,
  init,
  cpu: c.cpu || 0,
  memory: c.memory || 0,
  extended: { ...c.extended },
});

/** cpu and memory, then every extended resource some node can actually allocate. */
export function availableResources(nodes: NodeResources[]): string[] {
  const extended = nodes.flatMap((n) => Object.entries(n.extended ?? {}).filter(([, amount]) => amount > 0));

  return ["cpu", "memory", ...[...new Set(extended.map(([name]) => name))].sort(compare)];
}

/** What the page shows of a cluster: every node with its pods, health, audit findings and price. */
export function combined(nodes: NodeResources[], pods: PodResources[], prices?: PriceBook) {
  const podsByNode = groupBy(pods, (p) => p.nodeName);
  const podsOn = (node: NodeResources) => podsByNode.get(node.name) ?? [];
  const shared = workloadFindings(workloadsOf(nodes.flatMap(podsOn)), new Map(nodes.map((n) => [n.name, n])));

  const mapped = nodes.map((node) => {
    const taints = [...(node.taints ?? [])];
    const conditions = { ...node.conditions };
    const topology = nodeTopology(node.labels);

    return {
      name: node.name,
      cpu: node.cpu || 0,
      memory: node.memory || 0,
      pods: podsOn(node).map((pod) => ({
        name: pod.name,
        cpu: pod.cpu || 0,
        memory: pod.memory || 0,
        containers: [
          ...(pod.containers ?? []).map((c) => container(c, false)),
          ...(pod.initContainers ?? [])
            .filter((c) => c.cpu || c.memory || Object.values(c.extended ?? {}).some(Boolean))
            .map((c) => container(c, true)),
        ],
        namespace: pod.namespace,
        labels: pod.labels ?? {},
        qos: pod.qosClass ?? null,
        hasInitContainers: (pod.initContainers ?? []).length > 0,
        findings: [...podFindings(pod, node), ...(shared.get(podKey(pod)) ?? [])],
        extended: { ...pod.extended },
        owner: pod.ownerKind ? { kind: pod.ownerKind, name: pod.ownerName ?? null } : null,
      })),
      unschedulable: !!node.unschedulable,
      taints,
      conditions,
      warnings: [
        ...nodeWarnings(!!node.unschedulable, taints, conditions),
        ...(strandedDevices(node, requested(podsOn(node))) ? ["stranded-devices"] : []),
      ],
      extended: { ...node.extended },
      topology,
      price: prices?.price(providerOf(node.providerId), topology.region, topology.instanceType) ?? null,
    };
  });

  // A node on no known cloud (kind, bare metal) is not "missing" a price: nothing could price it.
  const unpriced = nodes.flatMap((node, i) => {
    const provider = providerOf(node.providerId);
    const { region, instanceType } = mapped[i].topology;

    return provider && mapped[i].price === null ? [JSON.stringify([provider, region, instanceType])] : [];
  });

  return {
    resources: availableResources(nodes),
    nodes: mapped,
    pendingPods: (podsByNode.get(null) ?? []).filter((p) => !p.schedulingGates?.length).length,
    pricing: prices
      ? {
          ...prices.status(),
          missing: [...count(unpriced)]
            .sort(([a], [b]) => compare(a, b))
            .map(([key, nodeCount]) => {
              const [provider, region, instanceType] = JSON.parse(key);

              return { provider, region, instanceType, count: nodeCount };
            }),
        }
      : null,
  };
}

export type Combined = ReturnType<typeof combined>;
export type CombinedNode = Combined["nodes"][number];
export type CombinedPod = CombinedNode["pods"][number];
