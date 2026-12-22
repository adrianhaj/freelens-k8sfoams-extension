import { nodeTopology, SPOT } from "./node-topology";

import type { NodeResources, PodResources } from "./dtos";

/** A pod over this share of a node has nowhere else to go. */
const MONOLITH_SHARE = 0.8;
/** How far a pod's CPU and memory shares may drift apart before they strand capacity. */
const RATIO_ASYMMETRY_FACTOR = 4;
/** Below this share a pod is too small to strand anything. */
const RATIO_MIN_SHARE = 0.1;
/** A memory limit over this many times the request lets the node be overcommitted. */
const LIMIT_REQUEST_FACTOR = 4;
const SPOF_MIN_REPLICAS = 2;
/** Controllers whose replicas are interchangeable, so spreading them is the point. */
const SPOF_KINDS = ["Deployment", "StatefulSet", "ReplicaSet"];
const SINGLE_REPLICA_KINDS = ["Deployment", "StatefulSet"];

export interface Workload {
  namespace: string;
  kind: string;
  name: string;
  pods: PodResources[];
}

export const podKey = (pod: { namespace: string; name: string }) => `${pod.namespace}/${pod.name}`;

const share = (requested: number, capacity: number) => (capacity ? requested / capacity : 0);

/** Best-practice violations of a pod on its node, in a fixed order. */
export function podFindings(pod: PodResources, node: NodeResources): string[] {
  const findings: string[] = [];
  // Init containers finish before the pod runs, so they say nothing about steady state.
  const containers = pod.containers ?? [];

  if (containers.some((c) => !c.cpu || !c.memory)) {
    findings.push("missing-requests");
  }
  if (containers.some((c) => c.memoryLimit == null)) {
    findings.push("missing-limits");
  }
  if (containers.some((c) => c.memory && c.memoryLimit != null && c.memoryLimit > LIMIT_REQUEST_FACTOR * c.memory)) {
    findings.push("limit-overcommit");
  }

  const cpu = share(pod.cpu, node.cpu);
  const memory = share(pod.memory, node.memory);
  const high = Math.max(cpu, memory);
  const low = Math.min(cpu, memory);

  if (high > MONOLITH_SHARE) {
    findings.push("monolith");
  }
  // A zero on either axis is already a missing-requests finding, and has no ratio.
  if (low > 0 && high >= RATIO_MIN_SHARE && high / low >= RATIO_ASYMMETRY_FACTOR) {
    findings.push("ratio-asymmetry");
  }
  if (pod.ownerKind == null) {
    findings.push("naked-pod");
  }

  return findings;
}

/** The failure domains every replica shares. */
function spof(pods: PodResources[], nodes: Map<string, NodeResources>, multiZone: boolean): string[] {
  const findings: string[] = [];
  const names = new Set(pods.map((p) => p.nodeName));
  const topology = pods.map((p) => nodeTopology(nodes.get(p.nodeName as string)?.labels));

  if (names.size === 1) {
    findings.push("spof-node");
  } else if (multiZone) {
    const zones = new Set(topology.map((t) => t.zone));

    if (zones.size === 1 && !zones.has(null)) {
      findings.push("spof-zone");
    }
  }
  if (topology.every((t) => t.capacityType === SPOT)) {
    findings.push("spof-spot");
  }

  return findings;
}

/** Rules that need every scheduled replica of a workload at once, by podKey(). */
export function workloadFindings(workloads: Workload[], nodes: Map<string, NodeResources>): Map<string, string[]> {
  // With a single zone there is no other zone to spread to.
  const zones = new Set([...nodes.values()].map((n) => nodeTopology(n.labels).zone).filter((zone) => zone !== null));
  const result = new Map<string, string[]>();

  for (const { kind, pods } of workloads) {
    const findings = [
      ...(SINGLE_REPLICA_KINDS.includes(kind) && pods.length === 1 ? ["single-replica"] : []),
      ...(SPOF_KINDS.includes(kind) && pods.length >= SPOF_MIN_REPLICAS ? spof(pods, nodes, zones.size > 1) : []),
    ];

    if (findings.length > 0) {
      for (const pod of pods) {
        result.set(podKey(pod), findings);
      }
    }
  }

  return result;
}
