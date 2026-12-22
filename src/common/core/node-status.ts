import { type Amounts, isDevice } from "./resources";

import type { NodeResources, Taint } from "./dtos";

/** Conditions that are "True" when the node is unhealthy, unlike Ready. */
export const PRESSURE_CONDITIONS = ["MemoryPressure", "DiskPressure", "PIDPressure"];

const PRESSURE_SLUGS: Record<string, string> = {
  MemoryPressure: "memory-pressure",
  DiskPressure: "disk-pressure",
  PIDPressure: "pid-pressure",
};

/** Effects that keep the scheduler away. PreferNoSchedule is only a hint. */
export const BLOCKING_EFFECTS = ["NoSchedule", "NoExecute"];

/** Kubernetes adds this taint on cordon, and spec.unschedulable already says the same. */
export const CORDON_TAINT = "node.kubernetes.io/unschedulable";

/** CPU or memory requested past this share leaves no room for another pod. */
const STRANDED_SHARE = 0.9;

/** Why a node is a bad scheduling target, worst first, as slugs the frontend labels. */
export function nodeWarnings(
  unschedulable: boolean,
  taints: Taint[] | null | undefined,
  conditions: Record<string, boolean> | null | undefined,
): string[] {
  const known = conditions ?? {};

  return [
    ...(unschedulable ? ["cordoned"] : []),
    // Only an explicit false: a node with no Ready condition is not called down.
    ...(known.Ready === false ? ["not-ready"] : []),
    ...PRESSURE_CONDITIONS.filter((name) => known[name]).map((name) => PRESSURE_SLUGS[name]),
    ...((taints ?? []).some((taint) => BLOCKING_EFFECTS.includes(taint.effect)) ? ["tainted"] : []),
  ];
}

/** True when the node has free devices but no CPU or memory left to run them. */
export function strandedDevices(node: NodeResources, used: Amounts): boolean {
  const freeDevices = Object.entries(node.extended ?? {}).some(
    ([name, allocatable]) => isDevice(name) && allocatable > (used[name] ?? 0),
  );
  const full = (capacity: number, requested = 0) => !!capacity && requested >= STRANDED_SHARE * capacity;

  return freeDevices && (full(node.cpu, used.cpu) || full(node.memory, used.memory));
}
