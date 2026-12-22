import { CORDON_TAINT, PRESSURE_CONDITIONS } from "./node-status";
import { parseQuantity, toNumber } from "./quantity";
import { type Amounts, convertCpu, convertMemory, extractExtended, type Quantities } from "./resources";

import type {
  ContainerResources,
  DisruptionBudget,
  LabelSelector,
  Labels,
  NodeResources,
  NodeSelectorTerm,
  PodAffinityTerm,
  PodResources,
  Requirement,
  Taint,
  Toleration,
  TopologySpread,
} from "./dtos";

// The fields of the API objects that are read here, as the API server sends them.

interface ApiMetadata {
  name: string;
  namespace?: string;
  labels?: Labels;
  annotations?: Labels;
  ownerReferences?: { kind: string; name: string; controller?: boolean }[];
}

interface ApiContainer {
  name: string;
  restartPolicy?: string;
  resources?: { requests?: Quantities; limits?: Quantities };
}

interface ApiPodAffinity {
  requiredDuringSchedulingIgnoredDuringExecution?: PodAffinityTerm[];
}

export interface ApiPod {
  metadata: ApiMetadata;
  spec: {
    nodeName?: string;
    containers?: ApiContainer[];
    initContainers?: ApiContainer[];
    nodeSelector?: Labels;
    tolerations?: Toleration[];
    affinity?: {
      nodeAffinity?: { requiredDuringSchedulingIgnoredDuringExecution?: { nodeSelectorTerms?: NodeSelectorTerm[] } };
      podAffinity?: ApiPodAffinity;
      podAntiAffinity?: ApiPodAffinity;
    };
    topologySpreadConstraints?: {
      maxSkew: number;
      topologyKey: string;
      whenUnsatisfiable: string;
      labelSelector?: LabelSelector;
      minDomains?: number;
      matchLabelKeys?: string[];
      nodeAffinityPolicy?: string;
      nodeTaintsPolicy?: string;
    }[];
    schedulingGates?: { name: string }[];
  };
  status?: { phase?: string; qosClass?: string };
}

export interface ApiNode {
  metadata: ApiMetadata;
  spec?: { unschedulable?: boolean; taints?: Taint[]; providerID?: string };
  status: { allocatable?: Quantities; conditions?: { type: string; status: string }[] };
}

export interface ApiDisruptionBudget {
  metadata: ApiMetadata;
  spec?: { selector?: LabelSelector };
  status?: { disruptionsAllowed?: number };
}

/** The kubelet marks a static pod with it: no drain evicts such a pod and nothing reschedules it. */
const MIRROR_POD_ANNOTATION = "kubernetes.io/config.mirror";
const POD_TEMPLATE_HASH_LABEL = "pod-template-hash";

function merge(a: Amounts, b: Amounts, combine: (x: number, y: number) => number): Amounts {
  return Object.fromEntries(Object.keys({ ...a, ...b }).map((key) => [key, combine(a[key] ?? 0, b[key] ?? 0)]));
}

const add = (a: Amounts, b: Amounts) => merge(a, b, (x, y) => x + y);
const max = (a: Amounts, b: Amounts) => merge(a, b, Math.max);
const totals = (c: ContainerResources): Amounts => ({ cpu: c.cpu, memory: c.memory, ...c.extended });

const requirement = ({ key, operator, values }: Requirement): Requirement => ({
  key,
  operator,
  values: [...(values ?? [])],
});

/** null stays null: an unset selector matches no pod, while an empty one matches every pod. */
function labelSelector(
  selector: LabelSelector | null | undefined,
): { matchLabels: Labels; matchExpressions: Requirement[] } | null {
  return selector
    ? {
        matchLabels: { ...selector.matchLabels },
        matchExpressions: (selector.matchExpressions ?? []).map(requirement),
      }
    : null;
}

function podAffinityTerms(rule: ApiPodAffinity | undefined): PodAffinityTerm[] {
  return (rule?.requiredDuringSchedulingIgnoredDuringExecution ?? []).map((term) => ({
    labelSelector: labelSelector(term.labelSelector),
    namespaces: [...(term.namespaces ?? [])],
    namespaceSelector: labelSelector(term.namespaceSelector),
    topologyKey: term.topologyKey,
  }));
}

function topologySpread(pod: ApiPod, labels: Labels): TopologySpread[] {
  return (pod.spec.topologySpreadConstraints ?? [])
    .filter((c) => c.whenUnsatisfiable === "DoNotSchedule")
    .map((c) => {
      const selector = labelSelector(c.labelSelector);

      // matchLabelKeys ANDs the pod's own values in, so the pods of an old
      // ReplicaSet do not count against the new ones.
      selector?.matchExpressions.push(
        ...(c.matchLabelKeys ?? [])
          .filter((key) => key in labels)
          .map((key) => ({ key, operator: "In", values: [labels[key]] })),
      );

      return {
        maxSkew: c.maxSkew,
        topologyKey: c.topologyKey,
        minDomains: c.minDomains ?? null,
        labelSelector: selector,
        nodeAffinityPolicy: c.nodeAffinityPolicy || "Honor",
        nodeTaintsPolicy: c.nodeTaintsPolicy || "Ignore",
      };
    });
}

/** Who recreates the pod: a controller, "Node" for a static pod, or nobody. */
function owner({ metadata }: ApiPod, labels: Labels): { ownerKind: string | null; ownerName: string | null } {
  if (MIRROR_POD_ANNOTATION in (metadata.annotations ?? {})) {
    return { ownerKind: "Node", ownerName: null };
  }

  const controller = metadata.ownerReferences?.find((reference) => reference.controller);

  if (!controller) {
    return { ownerKind: null, ownerName: null };
  }

  // A Deployment names its ReplicaSet <deployment>-<pod-template-hash>, so it
  // is known without reading apps/v1.
  const suffix = `-${labels[POD_TEMPLATE_HASH_LABEL]}`;

  return controller.kind === "ReplicaSet" && labels[POD_TEMPLATE_HASH_LABEL] && controller.name?.endsWith(suffix)
    ? { ownerKind: "Deployment", ownerName: controller.name.slice(0, -suffix.length) }
    : { ownerKind: controller.kind, ownerName: controller.name ?? null };
}

function containerResources({ name, resources }: ApiContainer): ContainerResources {
  const requests = resources?.requests ?? {};
  const limits = resources?.limits ?? {};

  return {
    name,
    cpu: "cpu" in requests ? convertCpu(requests.cpu) : 0,
    memory: "memory" in requests ? convertMemory(requests.memory) : 0,
    memoryLimit: "memory" in limits ? convertMemory(limits.memory) : null,
    // Extended resources may be set as limits only. The request then defaults to the limit.
    extended: { ...extractExtended(limits), ...extractExtended(requests) },
  };
}

export function extractPod(pod: ApiPod): PodResources {
  const { metadata, spec, status } = pod;
  const labels = metadata.labels ?? {};
  const containers = (spec.containers ?? []).map(containerResources);
  const initContainers: ContainerResources[] = [];
  let sidecars: Amounts = {};
  let maxInit: Amounts = {};

  // Init containers run one by one. A native sidecar (restartPolicy Always)
  // keeps running, so it joins the regular containers and adds to every init
  // container after it, as in the scheduler's PodRequests.
  for (const init of spec.initContainers ?? []) {
    const c = containerResources(init);

    if (init.restartPolicy === "Always") {
      containers.push(c);
      sidecars = add(sidecars, totals(c));
      maxInit = max(maxInit, sidecars);
    } else {
      initContainers.push(c);
      maxInit = max(maxInit, add(sidecars, totals(c)));
    }
  }

  const effective = max(containers.map(totals).reduce(add, {}), maxInit);
  const { cpu = 0, memory = 0, ...extended } = effective;
  const { affinity } = spec;

  return {
    name: metadata.name,
    nodeName: spec.nodeName || null,
    cpu,
    memory,
    containers,
    initContainers,
    namespace: metadata.namespace ?? "",
    labels,
    qosClass: status?.qosClass ?? null,
    extended: Object.fromEntries(Object.entries(extended).filter(([, amount]) => amount)),
    nodeSelector: { ...spec.nodeSelector },
    tolerations: (spec.tolerations ?? []).map(({ key, operator, value, effect }) => ({
      key: key ?? null,
      operator: operator ?? null,
      value: value ?? null,
      effect: effect ?? null,
    })),
    ...owner(pod, labels),
    nodeAffinity: (affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms ?? []).map(
      (term) => ({
        matchExpressions: (term.matchExpressions ?? []).map(requirement),
        matchFields: (term.matchFields ?? []).map(requirement),
      }),
    ),
    podAffinity: podAffinityTerms(affinity?.podAffinity),
    podAntiAffinity: podAffinityTerms(affinity?.podAntiAffinity),
    topologySpread: topologySpread(pod, labels),
    schedulingGates: (spec.schedulingGates ?? []).map((gate) => gate.name),
  };
}

export function extractNode({ metadata, spec, status }: ApiNode): NodeResources {
  const allocatable = status.allocatable ?? {};
  const statusOf = Object.fromEntries((status.conditions ?? []).map((c) => [c.type, c.status]));

  return {
    name: metadata.name,
    cpu: convertCpu(allocatable.cpu ?? 0),
    memory: convertMemory(allocatable.memory ?? 0),
    unschedulable: !!spec?.unschedulable,
    taints: (spec?.taints ?? [])
      .filter((taint) => taint.key !== CORDON_TAINT)
      .map(({ key, value, effect }) => ({ key, value: value ?? null, effect })),
    conditions: {
      ...Object.fromEntries(PRESSURE_CONDITIONS.map((name) => [name, statusOf[name] === "True"])),
      // "Unknown" means the kubelet stopped reporting. No Ready condition at all counts as healthy.
      Ready: (statusOf.Ready ?? "True") === "True",
    },
    extended: extractExtended(allocatable),
    labels: { ...metadata.labels },
    allocatablePods: "pods" in allocatable ? Math.trunc(toNumber(parseQuantity(allocatable.pods))) : null,
    providerId: spec?.providerID ?? null,
  };
}

export function extractDisruptionBudget({ metadata, spec, status }: ApiDisruptionBudget): DisruptionBudget {
  return {
    name: metadata.name,
    namespace: metadata.namespace ?? "",
    selector: labelSelector(spec?.selector),
    // No status yet: the controller has not processed the budget, so nothing may be evicted.
    disruptionsAllowed: status?.disruptionsAllowed ?? 0,
  };
}
