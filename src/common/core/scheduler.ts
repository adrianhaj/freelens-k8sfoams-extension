// Dry-run scheduler: the filter phase of kube-scheduler against free allocatable.
//
// It covers the predicates that decide most placements: node condition, cordon,
// nodeSelector, required node affinity, taints, pod count, CPU, memory, extended
// resources, DoNotSchedule topology spread, and required pod affinity and
// anti-affinity. Drains also honour PodDisruptionBudgets. A non-empty
// namespaceSelector and volume zones are out of scope, so "fits" is necessary
// and not sufficient. Preferred terms only score nodes, so they filter none out.

import { nodeTopology } from "./node-topology";
import { podKey } from "./pod-audit";
import { count, groupBy, round, sortBy, sum, toFixed } from "./python";
import { type Amounts, isBytes } from "./resources";

import type {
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

const FILTER_EFFECTS = ["NoSchedule", "NoExecute"];

// The extractor drops the cordon taint, since spec.unschedulable says the same.
// A pod that tolerates these, as every DaemonSet pod does, still fits.
const CORDON_TAINT: Taint = { key: "node.kubernetes.io/unschedulable", value: null, effect: "NoSchedule" };
const NOT_READY_TAINT: Taint = { key: "node.kubernetes.io/not-ready", value: null, effect: "NoSchedule" };

/** Owners whose pods stay during a drain. */
export const DRAIN_SKIPPED_OWNERS: Record<string, string> = { DaemonSet: "daemonset", Node: "static" };

const REASON_ORDER = [
  "cordoned",
  "not-ready",
  "node-selector",
  "node-affinity",
  "taint",
  "insufficient-pods",
  "insufficient-cpu",
  "insufficient-memory",
  "insufficient-extended",
  "topology-spread",
  "pod-affinity",
  "pod-anti-affinity",
];

const CONTROL_PLANE_LABELS = ["node-role.kubernetes.io/control-plane", "node-role.kubernetes.io/master"];

/** Each copy of a replica simulation filters every node, so their number is bounded. */
export const MAX_REPLICAS = 100;
export const MAX_EXTRA_NODES = 50;

const HOSTNAME_LABEL = "kubernetes.io/hostname";
// Taints a fresh node does not start with: conditions, and marks of autoscalers about to remove a node.
const TRANSIENT_TAINT_PREFIXES = ["node.kubernetes.io/", "node.cloudprovider.kubernetes.io/"];
const TRANSIENT_TAINT_KEYS = [
  "ToBeDeletedByClusterAutoscaler",
  "DeletionCandidateOfClusterAutoscaler",
  "karpenter.sh/disrupted",
  "karpenter.sh/disruption",
];

export interface Room {
  cpu: number;
  memory: number;
  /** null when the node reports no pod limit, so there is no pod count check. */
  pods: number | null;
  extended: Amounts;
}

export interface Reason {
  slug: string;
  message: string;
}

/** A hypothetical node of a request: copies of an existing node, or of a custom shape. */
export interface ExtraNodes {
  template?: string;
  shape?: NodeResources;
  count: number;
}

export interface PodRef {
  pod: string;
  namespace: string;
}

interface SizedPod extends PodRef {
  cpu: number;
  memory: number;
}

interface ReasonCount {
  slug: string;
  nodes: number;
}

type Placed = SizedPod & { to: string; hypothetical: boolean };
type Unplaced = SizedPod & { reasons: ReasonCount[] };
type Evicted<T> = T & { unmanaged: boolean };
type Free = Map<string, Room>;
/** Pods alike in namespace, labels and anti-affinity, each with the labels of its node. */
type Members = { pod: PodResources; labels: Labels }[];

export class UnknownTemplate extends Error {}

function allocatable(node: NodeResources): Room {
  return {
    cpu: node.cpu,
    memory: node.memory,
    pods: node.allocatablePods ?? null,
    extended: { ...node.extended },
  };
}

function reserve(room: Room, pod: PodResources): void {
  room.cpu -= pod.cpu;
  room.memory -= pod.memory;
  if (room.pods !== null) {
    room.pods -= 1;
  }
  for (const [name, amount] of Object.entries(pod.extended ?? {})) {
    room.extended[name] = (room.extended[name] ?? 0) - amount;
  }
}

function roomOf(free: Free, name: string): Room {
  return free.get(name) as Room;
}

export function freeCapacity(nodes: NodeResources[], pods: PodResources[]): Free {
  const free: Free = new Map(nodes.map((n) => [n.name, allocatable(n)]));

  for (const pod of pods) {
    const room = pod.nodeName === null ? undefined : free.get(pod.nodeName);

    if (room) {
      reserve(room, pod);
    }
  }

  return free;
}

const formatCpu = (millicores: number) => `${Math.max(0, round(millicores))}m`;

/** Binary units, like `kubectl describe node`. The input is in decimal kB. */
export function formatMemory(kb: number): string {
  const mib = (Math.max(0, kb) * 1000) / (1024 * 1024);

  return mib >= 1024 ? `${toFixed(mib / 1024, 1)}Gi` : `${toFixed(mib)}Mi`;
}

function formatExtended(name: string, amount: number): string {
  return isBytes(name) ? formatMemory(amount) : String(Number(Math.max(0, amount).toPrecision(6)));
}

/** Port of the API's Toleration.ToleratesTaint. */
export function tolerates(toleration: Toleration, taint: Taint): boolean {
  if (toleration.effect && toleration.effect !== taint.effect) {
    return false;
  }
  // An empty key matches every key. With Exists it tolerates every taint.
  if (toleration.key && toleration.key !== taint.key) {
    return false;
  }

  return toleration.operator === "Exists" || (toleration.value || "") === (taint.value || "");
}

const isTolerated = (pod: PodResources, taint: Taint) => (pod.tolerations ?? []).some((t) => tolerates(t, taint));

const INTEGER = /^\s*[+-]?\d+\s*$/;

function requirementMatches({ operator, values }: Requirement, value: string | undefined): boolean {
  const wanted = values ?? [];

  switch (operator) {
    case "In":
      return value !== undefined && wanted.includes(value);
    case "NotIn":
      return value === undefined || !wanted.includes(value);
    case "Exists":
      return value !== undefined;
    case "DoesNotExist":
      return value === undefined;
    case "Gt":
    case "Lt": {
      const [bound] = wanted;

      if (value === undefined || bound === undefined || !INTEGER.test(value) || !INTEGER.test(bound)) {
        return false;
      }

      return operator === "Gt" ? Number(value) > Number(bound) : Number(value) < Number(bound);
    }
    default:
      return false;
  }
}

/** Expressions and fields are ANDed. An empty term matches no node. */
function nodeSelectorTermMatches(term: NodeSelectorTerm, node: NodeResources): boolean {
  const expressions = term.matchExpressions ?? [];
  const fields = term.matchFields ?? [];

  return (
    expressions.length + fields.length > 0 &&
    expressions.every((r) => requirementMatches(r, node.labels?.[r.key])) &&
    // metadata.name is the only field a node selector may match on.
    fields.every((r) => r.key === "metadata.name" && requirementMatches(r, node.name))
  );
}

function formatRequirement({ key, operator, values }: Requirement): string {
  const list = values ?? [];

  if (operator === "In" || operator === "NotIn") {
    return `${key} ${operator} (${list.join(",")})`;
  }

  return list.length > 0 ? `${key} ${operator} ${list[0]}` : `${key} ${operator}`;
}

const formatTerm = (term: NodeSelectorTerm) =>
  [...(term.matchExpressions ?? []), ...(term.matchFields ?? [])].map(formatRequirement).join(", ");

function selectsEverything(selector: LabelSelector | null | undefined): boolean {
  return !!selector && Object.keys(selector.matchLabels ?? {}).length === 0 && !selector.matchExpressions?.length;
}

/** null matches no pod, an empty selector every pod. */
function labelSelectorMatches(selector: LabelSelector | null | undefined, labels: Labels | null | undefined): boolean {
  return (
    !!selector &&
    Object.entries(selector.matchLabels ?? {}).every(([key, value]) => labels?.[key] === value) &&
    (selector.matchExpressions ?? []).every((r) => requirementMatches(r, labels?.[r.key]))
  );
}

/**
 * Whether the term of a pod in `ownerNamespace` selects `pod`. A non-empty
 * namespaceSelector needs namespace labels, which are not read, so then only
 * the listed namespaces count.
 */
function podTermMatches(term: PodAffinityTerm, ownerNamespace: string, pod: PodResources): boolean {
  const namespaces = term.namespaces?.length ? term.namespaces : [ownerNamespace];

  return (
    (selectsEverything(term.namespaceSelector) || namespaces.includes(pod.namespace)) &&
    labelSelectorMatches(term.labelSelector, pod.labels)
  );
}

function formatSelector({ labelSelector }: PodAffinityTerm): string {
  if (!labelSelector) {
    return "no labels";
  }

  return (
    [
      ...Object.entries(labelSelector.matchLabels ?? {}).map(([key, value]) => `${key}=${value}`),
      ...(labelSelector.matchExpressions ?? []).map(formatRequirement),
    ].join(", ") || "any labels"
  );
}

const domainKey = (topologyKey: string, value: string) => JSON.stringify([topologyKey, value]);

/** Where the pods that one incoming pod's inter-pod rules care about run. */
class Domains {
  /** Domains with a pod that matches every affinity term, as kube-scheduler counts them. */
  readonly affine = new Set<string>();
  anyAffine = false;
  /** Domain → the first pod there that the incoming pod's anti-affinity selects. */
  readonly repelled = new Map<string, PodResources>();
  /** topologyKey → value → the first pod there whose own anti-affinity selects the incoming pod. */
  readonly repelling = new Map<string, Map<string, PodResources>>();

  constructor(private readonly pod: PodResources) {}

  add(sample: PodResources, members: Members): void {
    const { pod } = this;
    const affinity = pod.podAffinity ?? [];
    const isAffine = affinity.length > 0 && affinity.every((t) => podTermMatches(t, pod.namespace, sample));
    const repelled = (pod.podAntiAffinity ?? []).filter((t) => podTermMatches(t, pod.namespace, sample));
    const repelling = (sample.podAntiAffinity ?? []).filter((t) => podTermMatches(t, sample.namespace, pod));

    this.anyAffine ||= isAffine;
    for (const { pod: other, labels } of members) {
      if (isAffine) {
        for (const { topologyKey } of affinity) {
          if (topologyKey in labels) {
            this.affine.add(domainKey(topologyKey, labels[topologyKey]));
          }
        }
      }
      for (const { topologyKey } of repelled) {
        const key = domainKey(topologyKey, labels[topologyKey]);

        if (topologyKey in labels && !this.repelled.has(key)) {
          this.repelled.set(key, other);
        }
      }
      for (const { topologyKey } of repelling) {
        if (topologyKey in labels) {
          const byValue = this.repelling.get(topologyKey) ?? new Map<string, PodResources>();

          this.repelling.set(topologyKey, byValue);
          if (!byValue.has(labels[topologyKey])) {
            byValue.set(labels[topologyKey], other);
          }
        }
      }
    }
  }
}

function fitsNodeAffinity(pod: PodResources, node: NodeResources): boolean {
  const terms = pod.nodeAffinity ?? [];

  return (
    Object.entries(pod.nodeSelector ?? {}).every(([key, value]) => node.labels?.[key] === value) &&
    (terms.length === 0 || terms.some((t) => nodeSelectorTermMatches(t, node)))
  );
}

/**
 * A DaemonSet pod as its DaemonSet asks for it: the controller pins each pod to
 * its node with a metadata.name field.
 */
function unpinned(pod: PodResources): PodResources {
  return {
    ...pod,
    nodeAffinity: (pod.nodeAffinity ?? [])
      .filter((t) => t.matchExpressions?.length)
      .map((t) => ({ ...t, matchFields: [] })),
  };
}

function toleratesNode(pod: PodResources, node: NodeResources): boolean {
  return [...(node.taints ?? []), ...(node.unschedulable ? [CORDON_TAINT] : [])].every(
    (t) => !FILTER_EFFECTS.includes(t.effect) || isTolerated(pod, t),
  );
}

/**
 * The pods that match each spread constraint of one incoming pod, per topology
 * domain. As in kube-scheduler, only nodes with every constraint's topology key
 * hold domains, and the Honor policies leave out nodes the pod cannot run on.
 */
class Spread {
  /** Per constraint: node name → its domain, and domain → matching pods. */
  private readonly constraints: { constraint: TopologySpread; domainOf: Map<string, string> }[];
  readonly counts: Map<string, number>[];

  constructor(
    private readonly pod: PodResources,
    nodes: NodeResources[],
  ) {
    const constraints = pod.topologySpread ?? [];
    const labelled = nodes.filter((n) => constraints.every((c) => c.topologyKey in (n.labels ?? {})));

    this.constraints = constraints.map((constraint) => ({
      constraint,
      domainOf: new Map(
        labelled
          .filter((n) => constraint.nodeAffinityPolicy !== "Honor" || fitsNodeAffinity(pod, n))
          .filter((n) => constraint.nodeTaintsPolicy !== "Honor" || toleratesNode(pod, n))
          .map((n) => [n.name, (n.labels as Labels)[constraint.topologyKey]]),
      ),
    }));
    this.counts = this.constraints.map(({ domainOf }) => new Map([...domainOf.values()].map((value) => [value, 0])));
  }

  add(sample: PodResources, members: Members): void {
    if (sample.namespace !== this.pod.namespace) {
      return;
    }
    this.constraints.forEach(({ constraint, domainOf }, i) => {
      if (!labelSelectorMatches(constraint.labelSelector, sample.labels)) {
        return;
      }
      for (const { pod } of members) {
        const value = domainOf.get(pod.nodeName as string);

        if (value !== undefined) {
          this.counts[i].set(value, (this.counts[i].get(value) ?? 0) + 1);
        }
      }
    });
  }
}

const sortedEntries = (labels: Labels | null | undefined) => sortBy(Object.entries(labels ?? {}), ([key]) => [key]);

/** Pods with the same key look the same to every inter-pod term, as replicas of a workload do. */
const likeness = (pod: PodResources) =>
  JSON.stringify([pod.namespace, sortedEntries(pod.labels), pod.podAntiAffinity ?? []]);

/**
 * Which pod runs on which node, for the inter-pod predicates. A simulation calls
 * place() for every pod it binds, so the next one sees it. Pods are grouped by
 * likeness, so a term is matched once per group.
 */
export class Placement {
  private readonly labels: Map<string, Labels>;
  private readonly pods: PodResources[];
  private groups?: Map<string, { sample: PodResources; members: Members }>;
  private readonly indexes = new Map<string, Domains | Spread>();
  // One pod is filtered against every node in a row, so its key is built once.
  private readonly keys = new WeakMap<PodResources, { domains: string; spread: string }>();
  hasAntiAffinity: boolean;

  constructor(
    private readonly nodes: NodeResources[],
    pods: PodResources[],
  ) {
    this.labels = new Map(nodes.map((n) => [n.name, n.labels ?? {}]));
    this.pods = pods.filter((p) => p.nodeName !== null && this.labels.has(p.nodeName));
    this.hasAntiAffinity = this.pods.some((p) => p.podAntiAffinity?.length);
  }

  private member(pod: PodResources) {
    return { pod, labels: this.labels.get(pod.nodeName as string) as Labels };
  }

  private join(groups: NonNullable<Placement["groups"]>, pod: PodResources): void {
    const key = likeness(pod);
    const group = groups.get(key);

    if (group) {
      group.members.push(this.member(pod));
    } else {
      groups.set(key, { sample: pod, members: [this.member(pod)] });
    }
  }

  place(pod: PodResources, nodeName: string): void {
    const bound = { ...pod, nodeName };

    this.pods.push(bound);
    this.hasAntiAffinity ||= !!pod.podAntiAffinity?.length;
    if (this.groups) {
      this.join(this.groups, bound);
      for (const index of this.indexes.values()) {
        index.add(bound, [this.member(bound)]);
      }
    }
  }

  private index<T extends Domains | Spread>(key: string, create: () => T): T {
    const known = this.indexes.get(key);

    if (known) {
      return known as T;
    }
    if (!this.groups) {
      this.groups = new Map();
      for (const pod of this.pods) {
        this.join(this.groups, pod);
      }
    }

    const index = create();

    for (const { sample, members } of this.groups.values()) {
      index.add(sample, members);
    }
    this.indexes.set(key, index);

    return index;
  }

  private keysOf(pod: PodResources) {
    let keys = this.keys.get(pod);

    if (!keys) {
      const { namespace, labels, topologySpread, nodeSelector, nodeAffinity, tolerations } = pod;

      keys = {
        domains: `domains${likeness(pod)}${JSON.stringify(pod.podAffinity ?? [])}`,
        spread: `spread${JSON.stringify([
          namespace,
          sortedEntries(labels),
          topologySpread,
          nodeSelector,
          nodeAffinity,
          tolerations,
        ])}`,
      };
      this.keys.set(pod, keys);
    }

    return keys;
  }

  domains(pod: PodResources): Domains {
    return this.index(this.keysOf(pod).domains, () => new Domains(pod));
  }

  spread(pod: PodResources): Spread {
    return this.index(this.keysOf(pod).spread, () => new Spread(pod, this.nodes));
  }
}

function spreadReasons(pod: PodResources, node: NodeResources, placement: Placement): Reason[] {
  const constraints = pod.topologySpread ?? [];
  const labels = node.labels ?? {};
  const missing = constraints.find((c) => !(c.topologyKey in labels));

  if (constraints.length === 0) {
    return [];
  }
  if (missing) {
    return [{ slug: "topology-spread", message: `Topology spread: node has no ${missing.topologyKey} label` }];
  }

  const { counts } = placement.spread(pod);

  for (const [i, c] of constraints.entries()) {
    const key = c.topologyKey;
    // Fewer domains than minDomains: the missing ones count as empty.
    const tooFew = !!c.minDomains && counts[i].size < c.minDomains;
    const minimum = tooFew || counts[i].size === 0 ? 0 : Math.min(...counts[i].values());
    const matching = counts[i].get(labels[key]) ?? 0;
    const skew = matching + (labelSelectorMatches(c.labelSelector, pod.labels) ? 1 : 0) - minimum;

    if (skew > c.maxSkew) {
      return [
        {
          slug: "topology-spread",
          message:
            `Topology spread: ${key}=${labels[key]} would have skew ${skew}, over maxSkew ${c.maxSkew} ` +
            `(${matching} matching pod${matching === 1 ? "" : "s"} there, ${minimum} in the emptiest ${key})`,
        },
      ];
    }
  }

  return [];
}

function interPodReasons(pod: PodResources, node: NodeResources, placement: Placement): Reason[] {
  const affinity = pod.podAffinity ?? [];
  const antiAffinity = pod.podAntiAffinity ?? [];

  if (affinity.length === 0 && antiAffinity.length === 0 && !placement.hasAntiAffinity) {
    return [];
  }

  const domains = placement.domains(pod);
  const labels = node.labels ?? {};
  const reasons: Reason[] = [];
  const missing = affinity.find((t) => !(t.topologyKey in labels));
  const unmet = affinity.find((t) => !domains.affine.has(domainKey(t.topologyKey, labels[t.topologyKey])));
  // Otherwise the first pod of a group with affinity to itself would stay Pending forever.
  const isFirst = !domains.anyAffine && affinity.every((t) => podTermMatches(t, pod.namespace, pod));

  if (missing) {
    reasons.push({ slug: "pod-affinity", message: `Pod affinity: node has no ${missing.topologyKey} label` });
  } else if (unmet && !isFirst) {
    reasons.push({
      slug: "pod-affinity",
      message: `Pod affinity: no pod matching ${formatSelector(unmet)} in the same ${unmet.topologyKey}`,
    });
  }

  for (const t of antiAffinity) {
    const other =
      t.topologyKey in labels ? domains.repelled.get(domainKey(t.topologyKey, labels[t.topologyKey])) : undefined;

    if (other) {
      return [
        ...reasons,
        {
          slug: "pod-anti-affinity",
          message: `Pod anti-affinity: ${podKey(other)} matches ${formatSelector(t)} in the same ${t.topologyKey}`,
        },
      ];
    }
  }
  for (const [key, byValue] of domains.repelling) {
    const other = byValue.get(labels[key]);

    if (other) {
      return [
        ...reasons,
        {
          slug: "pod-anti-affinity",
          message: `Pod anti-affinity: ${podKey(other)} repels it in the same ${key}`,
        },
      ];
    }
  }

  return reasons;
}

/** Why `pod` cannot run on `node`, in filter order. Empty means that it fits. */
export function filterNode(
  pod: PodResources,
  node: NodeResources,
  free: Room,
  placement: Placement = new Placement([node], []),
): Reason[] {
  const reasons: Reason[] = [];
  const add = (slug: string, message: string) => reasons.push({ slug, message });
  const labels = node.labels ?? {};

  if (node.unschedulable && !isTolerated(pod, CORDON_TAINT)) {
    add("cordoned", "Node is cordoned (unschedulable)");
  }
  if (node.conditions?.Ready === false && !isTolerated(pod, NOT_READY_TAINT)) {
    add("not-ready", "Node is not Ready");
  }

  for (const [key, value] of Object.entries(pod.nodeSelector ?? {})) {
    if (labels[key] !== value) {
      const has = key in labels ? `node has ${key}=${labels[key]}` : `node has no ${key} label`;

      add("node-selector", `Node selector mismatch: requires ${key}=${value}, ${has}`);
    }
  }

  const terms = pod.nodeAffinity ?? [];

  if (terms.length > 0 && !terms.some((t) => nodeSelectorTermMatches(t, node))) {
    add("node-affinity", `Node affinity mismatch: requires ${terms.map(formatTerm).join(" or ")}`);
  }
  for (const taint of node.taints ?? []) {
    if (FILTER_EFFECTS.includes(taint.effect) && !isTolerated(pod, taint)) {
      add("taint", `Untolerated taint: ${taint.key}${taint.value ? `=${taint.value}` : ""}:${taint.effect}`);
    }
  }

  if (free.pods !== null && free.pods < 1) {
    add("insufficient-pods", "Too many pods: node pod limit reached");
  }
  if (pod.cpu > free.cpu) {
    add("insufficient-cpu", `Insufficient CPU: requires ${formatCpu(pod.cpu)}, available ${formatCpu(free.cpu)}`);
  }
  if (pod.memory > free.memory) {
    add(
      "insufficient-memory",
      `Insufficient memory: requires ${formatMemory(pod.memory)}, available ${formatMemory(free.memory)}`,
    );
  }
  for (const [name, amount] of sortBy(Object.entries(pod.extended ?? {}), ([key]) => [key])) {
    const available = free.extended[name] ?? 0;

    if (amount > available) {
      add(
        "insufficient-extended",
        `Insufficient ${name}: requires ${formatExtended(name, amount)}, available ${formatExtended(name, available)}`,
      );
    }
  }

  return [...reasons, ...spreadReasons(pod, node, placement), ...interPodReasons(pod, node, placement)];
}

function publicFree(free: Room): Room {
  return {
    cpu: Math.max(0, free.cpu),
    memory: Math.max(0, free.memory),
    pods: free.pods === null ? null : Math.max(0, free.pods),
    extended: Object.fromEntries(Object.entries(free.extended).map(([name, amount]) => [name, Math.max(0, amount)])),
  };
}

function isTransient({ key }: Taint): boolean {
  return TRANSIENT_TAINT_PREFIXES.some((prefix) => key?.startsWith(prefix)) || TRANSIENT_TAINT_KEYS.includes(key);
}

/** The fake nodes of a what-if run: Ready, schedulable, each with its own hostname label. */
export function hypotheticalNodes(specs: ExtraNodes[], nodes: NodeResources[]): NodeResources[] {
  const numbered = new Map<string, number>();

  return specs.flatMap(({ template, shape, count: copies }) => {
    const base = template === undefined || template === null ? shape : nodes.find((n) => n.name === template);

    if (!base) {
      throw new UnknownTemplate(`Template node not found: ${template}`);
    }

    const kind = nodeTopology(base.labels).instanceType ?? "custom";

    return Array.from({ length: copies }, () => {
      const number = (numbered.get(kind) ?? 0) + 1;
      const name = `hypothetical-${kind}-${number}`;

      numbered.set(kind, number);

      return {
        name,
        cpu: base.cpu,
        memory: base.memory,
        unschedulable: false,
        taints: (base.taints ?? []).filter((t) => !isTransient(t)),
        conditions: { Ready: true },
        extended: { ...base.extended },
        labels: { ...base.labels, [HOSTNAME_LABEL]: name },
        allocatablePods: base.allocatablePods ?? null,
        providerId: null,
      };
    });
  });
}

/**
 * The DaemonSet pods a fresh `node` would run. A copy of a template runs the
 * template's own. A custom shape runs one of every DaemonSet that selects and
 * tolerates it.
 */
function daemonPods(node: NodeResources, template: string | undefined, pods: PodResources[]): PodResources[] {
  const daemons = pods.filter((p) => p.ownerKind === "DaemonSet" && p.nodeName !== null);
  let own: PodResources[];

  if (template) {
    own = daemons.filter((p) => p.nodeName === template);
  } else {
    const byDaemonSet = groupBy(
      sortBy(daemons, (p) => [p.name]),
      (p) => JSON.stringify([p.namespace, p.ownerName]),
    );

    own = [...byDaemonSet.values()]
      .map(([sample]) => sample)
      .filter((p) => fitsNodeAffinity(unpinned(p), node) && toleratesNode(p, node));
  }

  return own.map((p) => ({ ...p, name: `${p.ownerName || p.name}-${node.name}`, nodeName: node.name }));
}

function describeHypothetical(node: NodeResources, template: string | undefined, daemons: PodResources[]) {
  return {
    name: node.name,
    template: template ?? null,
    cpu: node.cpu,
    memory: node.memory,
    pods: node.allocatablePods ?? null,
    extended: { ...node.extended },
    labels: { ...node.labels },
    taints: [...(node.taints ?? [])],
    topology: nodeTopology(node.labels),
    daemonPods: daemons.map((p) => ({
      pod: p.name,
      namespace: p.namespace,
      cpu: p.cpu,
      memory: p.memory,
      extended: { ...p.extended },
    })),
  };
}

function withHypothetical(specs: ExtraNodes[], nodes: NodeResources[], pods: PodResources[]) {
  const extra = hypotheticalNodes(specs, nodes);
  const templates = specs.flatMap((spec) => Array.from({ length: spec.count }, () => spec.template));
  const daemons = extra.map((node, i) => daemonPods(node, templates[i], pods));

  return {
    nodes: [...nodes, ...extra],
    pods: [...pods, ...daemons.flat()],
    fake: new Set(extra.map((n) => n.name)),
    hypotheticalNodes: extra.map((node, i) => describeHypothetical(node, templates[i], daemons[i])),
  };
}

/** A verdict per node for one hypothetical pod. */
export function simulateFit(pod: PodResources, nodes: NodeResources[], pods: PodResources[], extra: ExtraNodes[] = []) {
  const all = withHypothetical(extra, nodes, pods);
  const free = freeCapacity(all.nodes, all.pods);
  const placement = new Placement(all.nodes, all.pods);
  const results = all.nodes.map((node) => {
    const reasons = filterNode(pod, node, roomOf(free, node.name), placement);

    return {
      node: node.name,
      fits: reasons.length === 0,
      reasons,
      free: publicFree(roomOf(free, node.name)),
      hypothetical: all.fake.has(node.name),
    };
  });

  return {
    fits: results.filter((r) => r.fits).length,
    total: results.length,
    nodes: results,
    hypotheticalNodes: all.hypotheticalNodes,
  };
}

/** How many nodes rejected the pod for each reason, as the scheduler tallies it. */
function unschedulableSummary(reasonsPerNode: Reason[][]): ReasonCount[] {
  const counts = count(reasonsPerNode.flatMap((reasons) => [...new Set(reasons.map((r) => r.slug))]));

  return REASON_ORDER.filter((slug) => counts.has(slug)).map((slug) => ({ slug, nodes: counts.get(slug) as number }));
}

/** The share left on the tighter axis after placing the pod. */
function headroom(pod: PodResources, alloc: Room, free: Room): number {
  return Math.min(
    alloc.cpu ? (free.cpu - pod.cpu) / alloc.cpu : 0,
    alloc.memory ? (free.memory - pod.memory) / alloc.memory : 0,
  );
}

/** First-fit decreasing: by dominant share of the largest node, then by name. */
function biggestFirst(pods: PodResources[], alloc: Free): PodResources[] {
  const rooms = [...alloc.values()];
  const cpu = Math.max(0, ...rooms.map((r) => r.cpu)) || 1;
  const memory = Math.max(0, ...rooms.map((r) => r.memory)) || 1;

  return sortBy(pods, (p) => [-Math.max(p.cpu / cpu, p.memory / memory), p.name]);
}

/** One simulated cluster: the room left and the pods bound so far. */
class Simulation {
  readonly free: Free;
  readonly alloc: Free;
  readonly placement: Placement;

  constructor(
    readonly nodes: NodeResources[],
    pods: PodResources[],
  ) {
    this.free = freeCapacity(nodes, pods);
    this.alloc = new Map(nodes.map((n) => [n.name, allocatable(n)]));
    this.placement = new Placement(nodes, pods);
  }

  reasons(pod: PodResources): Reason[][] {
    return this.nodes.map((n) => filterNode(pod, n, roomOf(this.free, n.name), this.placement));
  }

  /** Binds `pod` to the passing node with the most headroom left, or says why there is none. */
  bind(pod: PodResources): { target: string } | { target: null; reasons: ReasonCount[] } {
    const rejections = this.reasons(pod);
    const passing = this.nodes.filter((_, i) => rejections[i].length === 0);
    const best = sortBy(passing, (n) => [
      headroom(pod, roomOf(this.alloc, n.name), roomOf(this.free, n.name)),
      n.name,
    ]).at(-1);

    if (!best) {
      return { target: null, reasons: unschedulableSummary(rejections) };
    }
    reserve(roomOf(this.free, best.name), pod);
    this.placement.place(pod, best.name);

    return { target: best.name };
  }
}

/** Where the pods that wait for a node would go. Gated pods are only listed. */
export function simulatePending(nodes: NodeResources[], pods: PodResources[], extra: ExtraNodes[] = []) {
  const all = withHypothetical(extra, nodes, pods);
  const simulation = new Simulation(all.nodes, all.pods);
  const unbound = all.pods.filter((p) => p.nodeName === null);
  const placements: Placed[] = [];
  const pending: Unplaced[] = [];

  for (const pod of biggestFirst(
    unbound.filter((p) => !p.schedulingGates?.length),
    simulation.alloc,
  )) {
    const entry = { pod: pod.name, namespace: pod.namespace, cpu: pod.cpu, memory: pod.memory };
    const bound = simulation.bind(pod);

    if (bound.target === null) {
      pending.push({ ...entry, reasons: bound.reasons });
    } else {
      placements.push({ ...entry, to: bound.target, hypothetical: all.fake.has(bound.target) });
    }
  }

  return {
    fits: pending.length === 0,
    total: placements.length + pending.length,
    nodes: all.nodes.length,
    placements,
    pending,
    gated: sortBy(
      unbound
        .filter((p) => p.schedulingGates?.length)
        .map((p) => ({ pod: p.name, namespace: p.namespace, gates: [...(p.schedulingGates ?? [])] })),
      (g) => [g.namespace, g.pod],
    ),
    hypotheticalNodes: all.hypotheticalNodes,
  };
}

function drain(
  nodeName: string,
  nodes: NodeResources[],
  pods: PodResources[],
  pdbs: DisruptionBudget[] | null,
  fake: ReadonlySet<string> = new Set(),
) {
  const simulation = new Simulation(
    nodes.filter((n) => n.name !== nodeName),
    pods,
  );
  const skipped: (PodRef & { reason: string })[] = [];
  const evicted: PodResources[] = [];

  for (const pod of pods.filter((p) => p.nodeName === nodeName)) {
    const reason = DRAIN_SKIPPED_OWNERS[pod.ownerKind ?? ""];

    if (reason) {
      skipped.push({ pod: pod.name, namespace: pod.namespace, reason });
    } else {
      evicted.push(pod);
    }
  }

  // The evictions of one drain share the budgets, which refill only once the pods run elsewhere.
  const allowance = new Map((pdbs ?? []).map((b) => [b, b.disruptionsAllowed]));
  const placements: Evicted<Placed>[] = [];
  const pending: Evicted<Unplaced>[] = [];
  const blocked: (PodRef & { pdb: string; disruptionsAllowed: number; multiplePdbs: boolean })[] = [];

  for (const pod of biggestFirst(evicted, simulation.alloc)) {
    const ref = { pod: pod.name, namespace: pod.namespace };
    const budgets = (pdbs ?? []).filter(
      (b) => b.namespace === pod.namespace && labelSelectorMatches(b.selector, pod.labels),
    );
    const exhausted = budgets.find((b) => (allowance.get(b) ?? 0) < 1);

    // The eviction API refuses a pod that several budgets select, whatever they allow.
    if (budgets.length > 1) {
      blocked.push({
        ...ref,
        pdb: budgets.map((b) => b.name).join(", "),
        disruptionsAllowed: Math.min(...budgets.map((b) => b.disruptionsAllowed)),
        multiplePdbs: true,
      });
      continue;
    }
    if (exhausted) {
      blocked.push({
        ...ref,
        pdb: exhausted.name,
        disruptionsAllowed: exhausted.disruptionsAllowed,
        multiplePdbs: false,
      });
      continue;
    }
    for (const b of budgets) {
      allowance.set(b, (allowance.get(b) ?? 0) - 1);
    }

    // Nothing recreates a naked pod after the drain deletes it.
    const entry = { ...ref, cpu: pod.cpu, memory: pod.memory, unmanaged: pod.ownerKind == null };
    const bound = simulation.bind(pod);

    if (bound.target === null) {
      pending.push({ ...entry, reasons: bound.reasons });
    } else {
      placements.push({ ...entry, to: bound.target, hypothetical: fake.has(bound.target) });
    }
  }

  return {
    node: nodeName,
    fits: pending.length === 0,
    remainingNodes: simulation.nodes.length,
    placements,
    pending,
    skipped,
    // Pods `kubectl drain` would keep retrying to evict.
    blocked,
    pdbsChecked: pdbs !== null,
  };
}

/** Moves the pods of a node to the rest. `pdbs` is null when they could not be read. Returns null for an unknown node. */
export function simulateDrain(
  nodeName: string,
  nodes: NodeResources[],
  pods: PodResources[],
  pdbs: DisruptionBudget[] | null = null,
  extra: ExtraNodes[] = [],
) {
  if (!nodes.some((n) => n.name === nodeName)) {
    return null;
  }

  const all = withHypothetical(extra, nodes, pods);

  return { ...drain(nodeName, all.nodes, all.pods, pdbs, all.fake), hypotheticalNodes: all.hypotheticalNodes };
}

type Drain = ReturnType<typeof drain>;

/** Why `node` cannot go even on its own. `pods` is 0 for a blocker of the node itself. */
function blockersOf(node: NodeResources, { placements, pending, blocked }: Drain) {
  const isControlPlane = CONTROL_PLANE_LABELS.some((key) => key in (node.labels ?? {}));

  return [
    ...(isControlPlane ? [{ slug: "control-plane", pods: 0 }] : []),
    ...[
      { slug: "pending", pods: pending.length },
      { slug: "pdb", pods: blocked.length },
      { slug: "unmanaged", pods: [...placements, ...pending].filter((p) => p.unmanaged).length },
    ].filter((b) => b.pods > 0),
  ];
}

/**
 * Which nodes could be emptied onto the rest, alone and together. The nodes
 * removable alone are drained one after another, least utilised first like
 * cluster-autoscaler, each against what the previous steps left. Each step gets
 * the budgets afresh, as its pods run again before the next node goes.
 */
export function simulateConsolidation(
  nodes: NodeResources[],
  pods: PodResources[],
  pdbs: DisruptionBudget[] | null = null,
) {
  const verdicts = nodes.map((node) => {
    const result = drain(node.name, nodes, pods, pdbs);
    const moved = [...result.placements, ...result.pending];
    const { cpu, memory, extended } = allocatable(node);
    const blockers = blockersOf(node, result);
    const movedCpu = sum(moved.map((p) => p.cpu));
    const movedMemory = sum(moved.map((p) => p.memory));

    return {
      node: node.name,
      removable: blockers.length === 0,
      blockers,
      evictable: moved.length,
      cpu: movedCpu,
      memory: movedMemory,
      utilisation: Math.max(cpu ? movedCpu / cpu : 0, memory ? movedMemory / memory : 0),
      allocatable: { cpu, memory, extended },
      inPlan: false,
      conflictWith: null as string[] | null,
    };
  });

  const plan: (Pick<Drain, "node" | "placements" | "skipped"> & { freed: Omit<Room, "pods"> })[] = [];
  let left = nodes;
  let working = pods;

  for (const verdict of sortBy(
    verdicts.filter((v) => v.removable),
    (v) => [v.utilisation, v.node],
  )) {
    const { fits, blocked, placements, skipped } = drain(verdict.node, left, working, pdbs);

    if (!fits || blocked.length > 0) {
      verdict.conflictWith = plan.map((step) => step.node);
      continue;
    }

    const moves = new Map(placements.map((p) => [`${p.namespace}/${p.pod}`, p.to]));

    left = left.filter((n) => n.name !== verdict.node);
    working = working.map((p) => (moves.has(podKey(p)) ? { ...p, nodeName: moves.get(podKey(p)) as string } : p));
    verdict.inPlan = true;
    plan.push({ node: verdict.node, placements, skipped, freed: verdict.allocatable });
  }

  const extended: Amounts = {};

  for (const [name, amount] of plan.flatMap((step) => Object.entries(step.freed.extended))) {
    extended[name] = (extended[name] ?? 0) + amount;
  }

  return {
    total: nodes.length,
    nodes: verdicts,
    plan,
    freed: {
      nodes: plan.length,
      cpu: sum(plan.map((step) => step.freed.cpu)),
      memory: sum(plan.map((step) => step.freed.memory)),
      extended,
    },
    pdbsChecked: pdbs !== null,
  };
}

/**
 * Places `copies` more replicas of a workload, one after another, with its first
 * pod by name as the template. A copy that fits nowhere changes nothing, so
 * placement stops there. null when no pod belongs to the workload.
 */
export function simulateReplicas(
  namespace: string,
  kind: string,
  name: string,
  copies: number,
  nodes: NodeResources[],
  pods: PodResources[],
) {
  const [template] = sortBy(
    pods.filter((p) => p.namespace === namespace && p.ownerKind === kind && p.ownerName === name),
    (p) => [p.name],
  );

  if (!template) {
    return null;
  }

  const simulation = new Simulation(nodes, pods);
  const placements: string[] = [];

  while (placements.length < copies) {
    const { target } = simulation.bind({ ...template, name: `${name}-sim-${placements.length + 1}`, nodeName: null });

    if (target === null) {
      break;
    }
    placements.push(target);
  }

  const placed = count(placements);
  const reasons = simulation.reasons(template);
  const fits = placements.length === copies;

  return {
    workload: { namespace, kind, name },
    template: {
      pod: template.name,
      cpu: template.cpu,
      memory: template.memory,
      extended: { ...template.extended },
      nodeSelector: { ...template.nodeSelector },
      tolerations: [...(template.tolerations ?? [])],
      nodeAffinity: [...(template.nodeAffinity ?? [])],
      podAffinity: [...(template.podAffinity ?? [])],
      podAntiAffinity: [...(template.podAntiAffinity ?? [])],
      topologySpread: [...(template.topologySpread ?? [])],
    },
    requested: copies,
    placed: placements.length,
    fits,
    total: nodes.length,
    placements,
    // Whether each node could take one more copy: why the next replica stays Pending.
    nodes: nodes.map((n, i) => ({ node: n.name, replicas: placed.get(n.name) ?? 0, reasons: reasons[i] })),
    pending: fits ? [] : unschedulableSummary(reasons),
  };
}
