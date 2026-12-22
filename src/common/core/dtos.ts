import type { Amounts } from "./resources";

export type Labels = Record<string, string>;

export interface Requirement {
  key: string;
  operator: string;
  values?: string[] | null;
}

export interface LabelSelector {
  matchLabels?: Labels | null;
  matchExpressions?: Requirement[] | null;
}

export interface NodeSelectorTerm {
  matchExpressions?: Requirement[] | null;
  matchFields?: Requirement[] | null;
}

export interface PodAffinityTerm {
  labelSelector?: LabelSelector | null;
  namespaces?: string[] | null;
  namespaceSelector?: LabelSelector | null;
  topologyKey: string;
}

export interface TopologySpread {
  maxSkew: number;
  topologyKey: string;
  minDomains?: number | null;
  labelSelector: LabelSelector | null;
  nodeAffinityPolicy: string;
  nodeTaintsPolicy: string;
}

export interface Taint {
  key: string;
  value?: string | null;
  effect: string;
}

export interface Toleration {
  key?: string | null;
  operator?: string | null;
  value?: string | null;
  effect?: string | null;
}

/** cpu in millicores, memory in decimal kB, `extended` as counts, or kB for byte-sized resources. */
export interface ContainerResources {
  name: string;
  cpu: number;
  memory: number;
  /** null when unset: an unset limit means unbounded, which is what the audit flags. */
  memoryLimit?: number | null;
  extended?: Amounts | null;
}

export interface PodResources {
  name: string;
  /** null for a pod no node runs yet. */
  nodeName: string | null;
  /** The effective request: what the scheduler reserves. */
  cpu: number;
  memory: number;
  containers: ContainerResources[];
  initContainers: ContainerResources[];
  namespace: string;
  labels?: Labels | null;
  qosClass?: string | null;
  extended?: Amounts | null;
  nodeSelector?: Labels | null;
  tolerations?: Toleration[] | null;
  /** The workload that recreates the pod: "Node" for a static pod, null for a naked one. */
  ownerKind?: string | null;
  ownerName?: string | null;
  /** The required terms only: preferred ones only score nodes. */
  nodeAffinity?: NodeSelectorTerm[] | null;
  podAffinity?: PodAffinityTerm[] | null;
  podAntiAffinity?: PodAffinityTerm[] | null;
  /** The DoNotSchedule constraints, with matchLabelKeys folded into the selector. */
  topologySpread?: TopologySpread[] | null;
  /** The gates that keep an unbound pod out of the scheduler. */
  schedulingGates?: string[] | null;
}

export interface NodeResources {
  name: string;
  /** Allocatable, not capacity. */
  cpu: number;
  memory: number;
  unschedulable?: boolean;
  taints?: Taint[] | null;
  conditions?: Record<string, boolean> | null;
  extended?: Amounts | null;
  labels?: Labels | null;
  /** null when the node reports no pod limit. */
  allocatablePods?: number | null;
  /** spec.providerID, which names the cloud for pricing. */
  providerId?: string | null;
}

export interface DisruptionBudget {
  name: string;
  namespace: string;
  /** null selects no pod. */
  selector: LabelSelector | null;
  disruptionsAllowed: number;
}
