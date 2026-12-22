import type { Labels } from "./dtos";

// Where each fact lives, first match wins. The beta labels still show up on
// clusters upgraded in place.
const ZONE = ["topology.kubernetes.io/zone", "failure-domain.beta.kubernetes.io/zone"];
const REGION = ["topology.kubernetes.io/region", "failure-domain.beta.kubernetes.io/region"];
const INSTANCE_TYPE = ["node.kubernetes.io/instance-type", "beta.kubernetes.io/instance-type"];
const NODE_POOL = [
  "karpenter.sh/nodepool",
  "eks.amazonaws.com/nodegroup",
  "cloud.google.com/gke-nodepool",
  "kubernetes.azure.com/agentpool",
  "agentpool",
];
const CAPACITY_TYPE = ["karpenter.sh/capacity-type", "eks.amazonaws.com/capacityType"];

export const SPOT = "spot";
const CAPACITY_VALUES: Record<string, string> = {
  spot: SPOT,
  "on-demand": "on-demand",
  on_demand: "on-demand",
  ondemand: "on-demand",
};

export interface NodeTopology {
  zone: string | null;
  region: string | null;
  instanceType: string | null;
  nodePool: string | null;
  capacityType: string | null;
}

function first(labels: Labels, keys: string[]): string | null {
  return keys.map((key) => labels[key]).find(Boolean) ?? null;
}

function capacityType(labels: Labels): string | null {
  const value = first(labels, CAPACITY_TYPE);

  if (value) {
    return CAPACITY_VALUES[value.toLowerCase()] ?? null;
  }
  // GKE and AKS mark only the spot nodes, so an unmarked node there stays unknown.
  return labels["cloud.google.com/gke-spot"] === "true" || labels["kubernetes.azure.com/scalesetpriority"] === "spot"
    ? SPOT
    : null;
}

export function nodeTopology(labels: Labels | null | undefined): NodeTopology {
  const known = labels ?? {};

  return {
    zone: first(known, ZONE),
    region: first(known, REGION),
    instanceType: first(known, INSTANCE_TYPE),
    nodePool: first(known, NODE_POOL),
    capacityType: capacityType(known),
  };
}
