// The advisor's prompt payload: a compact summary of combined(), about as big
// for any cluster. Everything is aggregated and every list is capped at TOP_N.

import { compare, count, groupBy, round, sortBy, sum } from "./python";
import { isDevice } from "./resources";

import type { Combined, CombinedNode, CombinedPod } from "./mapper";
import type { simulateConsolidation, simulatePending } from "./scheduler";

const TOP_N = 10;
/** Objects named in a question that get their own details. */
const MENTIONED = 3;
const UNITS = { cpu: "cores", memory: "GiB", hourlyCost: "USD" };
const PLACEHOLDER = /\b(?:node|ns|workload|pool)-\d+\b/g;

type Pending = ReturnType<typeof simulatePending>;
type Consolidation = ReturnType<typeof simulateConsolidation>;
/** Placeholder → real name. It never leaves the extension. */
export type NameMapping = Record<string, string>;

type Workload = [namespace: string, kind: string, name: string];
type NameKind = "node" | "pool" | "ns" | "workload";
type Placed = { pod: CombinedPod; node: CombinedNode };

/** The pod's controller. A naked pod is its own workload. */
function workloadOf(pod: CombinedPod): Workload {
  return [pod.namespace, pod.owner?.kind ?? "Pod", pod.owner ? (pod.owner.name ?? "None") : pod.name];
}

// Written like a Python tuple, because upstream breaks ties in this order.
const tuple = (parts: string[]) => `(${parts.map((part) => `'${part}'`).join(", ")})`;
const workloadKey = (pod: CombinedPod) => tuple(workloadOf(pod));

/** Real names, or stable placeholders such as `ns-1`, numbered in sorted order. */
class Names {
  readonly mapping: NameMapping = {};
  private readonly ids = new Map<string, string>();

  constructor(
    { nodes }: Combined,
    readonly redact: boolean,
    waitingNamespaces: string[],
  ) {
    const pods = nodes.flatMap((n) => n.pods);
    const add = (kind: NameKind, names: Iterable<[key: string, real: string]>) =>
      sortBy(new Map(names), ([key]) => [key]).forEach(([key, real], i) => {
        this.ids.set(`${kind} ${key}`, `${kind}-${i + 1}`);
        if (redact) {
          this.mapping[`${kind}-${i + 1}`] = real;
        }
      });
    const plain = (names: (string | null)[]) => names.flatMap((n) => (n === null ? [] : [[n, n] as [string, string]]));

    add("node", plain(nodes.map((n) => n.name)));
    add("pool", plain(nodes.map((n) => n.topology.nodePool)));
    add("ns", plain([...pods.map((p) => p.namespace), ...waitingNamespaces]));
    add(
      "workload",
      pods.map(workloadOf).map(([, kind, name]) => [tuple([kind, name]), name]),
    );
  }

  get(kind: Exclude<NameKind, "workload">, name: string | null): string | null {
    return this.redact && name !== null ? (this.ids.get(`${kind} ${name}`) as string) : name;
  }

  workload([, kind, name]: Workload): string {
    return this.redact ? (this.ids.get(`workload ${tuple([kind, name])}`) as string) : name;
  }
}

const cores = (millicores: number) => round(millicores / 1000, 2);
const gib = (kb: number) => round((kb * 1000) / 2 ** 30, 1);
const percent = (part: number, whole: number) => (whole ? round((100 * part) / whole, 1) : null);

const sorted = <T>(counts: Map<string, T>) => Object.fromEntries(sortBy(counts, ([key]) => [key]));
const tally = (values: Iterable<string>) => sorted(count(values));
const top = (counts: Map<string, number>) => sortBy(counts, ([key, n]) => [-n, key]).slice(0, TOP_N);

function allocation(nodes: CombinedNode[]) {
  const of = (resource: "cpu" | "memory", unit: (amount: number) => number) => {
    const allocatable = sum(nodes.map((n) => n[resource]));
    const requested = sum(nodes.flatMap((n) => n.pods.map((p) => p[resource])));

    return {
      allocatable: unit(allocatable),
      requested: unit(requested),
      requestedPct: percent(requested, allocatable),
    };
  };
  const priced = nodes.flatMap((n) => (n.price ? [n.price.hourly] : []));

  return {
    cpu: of("cpu", cores),
    memory: of("memory", gib),
    hourlyCost: priced.length > 0 ? round(sum(priced), 2) : null,
    unpricedNodes: nodes.length - priced.length,
  };
}

function pools(nodes: CombinedNode[], names: Names) {
  const groups = groupBy(nodes, (n) => n.topology.nodePool);

  return sortBy(groups, ([pool, members]) => [-members.length, pool ?? "None"])
    .slice(0, TOP_N)
    .map(([pool, members]) => {
      const facts = (key: keyof CombinedNode["topology"]) =>
        [...new Set(members.flatMap((n) => n.topology[key] || []))].sort(compare);

      return {
        pool: names.get("pool", pool),
        nodes: members.length,
        instanceTypes: facts("instanceType"),
        capacityTypes: facts("capacityType"),
        zones: facts("zone"),
        warnings: tally(members.flatMap((n) => n.warnings)),
        ...allocation(members),
      };
    });
}

function zones(nodes: CombinedNode[]) {
  return sortBy(
    groupBy(nodes, (n) => n.topology.zone || "unknown"),
    ([zone]) => [zone],
  )
    .slice(0, TOP_N)
    .map(([zone, members]) => {
      const { cpu, memory } = allocation(members);

      return { zone, nodes: members.length, cpu: cpu.requestedPct, memory: memory.requestedPct };
    });
}

function nodesByWarning(nodes: CombinedNode[], names: Names) {
  const byWarning = groupBy(
    nodes.flatMap((n) => n.warnings.map((warning) => ({ warning, node: n.name }))),
    (w) => w.warning,
  );

  return sorted(
    new Map(
      [...byWarning].map(([warning, hits]) => [
        warning,
        {
          count: hits.length,
          nodes: hits
            .map((h) => h.node)
            .sort(compare)
            .slice(0, TOP_N)
            .map((n) => names.get("node", n)),
        },
      ]),
    ),
  );
}

function podsByFinding(pods: CombinedPod[], names: Names) {
  const workloads = new Map(pods.map((p) => [workloadKey(p), workloadOf(p)]));
  const byFinding = groupBy(
    pods.flatMap((p) => p.findings.map((finding) => ({ finding, workload: workloadKey(p) }))),
    (f) => f.finding,
  );

  return sorted(
    new Map(
      [...byFinding].map(([finding, hits]) => {
        const counts = count(hits.map((h) => h.workload));

        return [
          finding,
          {
            pods: hits.length,
            workloads: counts.size,
            top: top(counts).map(([key, n]) => {
              const workload = workloads.get(key) as Workload;

              return {
                namespace: names.get("ns", workload[0]),
                kind: workload[1],
                name: names.workload(workload),
                pods: n,
              };
            }),
          },
        ];
      }),
    ),
  );
}

function qos(pods: CombinedPod[], names: Names) {
  const risky = groupBy(
    pods.filter((p) => p.qos === "BestEffort" || p.qos === "Burstable"),
    (p) => p.namespace,
  );
  const namespaces = [...risky].map(([namespace, ps]) => {
    const { BestEffort = 0, Burstable = 0 }: Record<string, number> = tally(ps.map((p) => p.qos as string));

    return { namespace, BestEffort, Burstable };
  });

  return {
    pods: tally(pods.map((p) => p.qos ?? "None")),
    riskiestNamespaces: sortBy(namespaces, (n) => [-n.BestEffort, -n.Burstable, n.namespace])
      .slice(0, TOP_N)
      .map((n) => ({ ...n, namespace: names.get("ns", n.namespace) })),
  };
}

/** Per device resource: totals, and how the free units are scattered. */
function devices(nodes: CombinedNode[]) {
  const resources = [...new Set(nodes.flatMap((n) => Object.keys(n.extended)))].filter(isDevice).sort(compare);

  return Object.fromEntries(
    resources.map((resource) => {
      const holders = nodes.filter((n) => n.extended[resource]);
      const used = holders.map((n) => sum(n.pods.map((p) => p.extended[resource] ?? 0)));
      const free = count(holders.map((n, i) => n.extended[resource] - used[i]));

      return [
        resource,
        {
          nodes: holders.length,
          allocatable: sum(holders.map((n) => n.extended[resource])),
          requested: sum(used),
          nodesByFreeUnits: Object.fromEntries(sortBy(free, ([units]) => [units])),
        },
      ];
    }),
  );
}

const requestedBy = (pods: CombinedPod[]) => ({
  cpu: cores(sum(pods.map((p) => p.cpu))),
  memory: gib(sum(pods.map((p) => p.memory))),
});

function namespaces(pods: CombinedPod[], names: Names) {
  return sortBy(
    groupBy(pods, (p) => p.namespace),
    ([namespace, ps]) => [-sum(ps.map((p) => p.cpu)), namespace],
  )
    .slice(0, TOP_N)
    .map(([namespace, ps]) => ({
      namespace: names.get("ns", namespace),
      pods: ps.length,
      workloads: new Set(ps.map(workloadKey)).size,
      ...requestedBy(ps),
    }));
}

/** How many waiting pods would fit now, and why the rest cannot. */
function pendingSummary({ pending, placements, gated }: Pending, names: Names) {
  const slugs = (pods: Pending["pending"]) => tally(pods.flatMap((p) => [...new Set(p.reasons.map((r) => r.slug))]));
  const byNamespace = groupBy(pending, (p) => p.namespace);

  return {
    unschedulable: pending.length,
    wouldFit: placements.length,
    gated: gated.length,
    podsByReason: slugs(pending),
    namespaces: top(count(pending.map((p) => p.namespace))).map(([namespace, pods]) => ({
      namespace: names.get("ns", namespace),
      pods,
      podsByReason: slugs(byNamespace.get(namespace) ?? []),
    })),
  };
}

/** Which nodes could be emptied together, what that frees, and what blocks the rest. */
function consolidationSummary(consolidation: Consolidation, nodes: CombinedNode[], names: Names) {
  const { plan, freed, pdbsChecked } = consolidation;
  const prices = new Map(nodes.map((n) => [n.name, n.price?.hourly]));
  const saving = plan.map((step) => prices.get(step.node));

  return {
    removableAlone: consolidation.nodes.filter((v) => v.removable).length,
    plan: {
      nodes: plan.length,
      cpu: cores(freed.cpu),
      memory: gib(freed.memory),
      hourlySaving: saving.includes(undefined) ? null : round(sum(saving as number[]), 2),
      names: plan.slice(0, TOP_N).map((step) => names.get("node", step.node)),
    },
    nodesByBlocker: tally(consolidation.nodes.flatMap((v) => v.blockers.map((b) => b.slug))),
    pdbsChecked,
  };
}

const findingsOf = (pods: CombinedPod[]) => tally(pods.flatMap((p) => p.findings));
const qosOf = (pods: CombinedPod[]) => tally(pods.map((p) => p.qos ?? "None"));

function topWorkloads(pods: CombinedPod[], names: Names) {
  return sortBy(groupBy(pods, workloadKey).values(), (ps) => [-sum(ps.map((p) => p.cpu)), ...workloadOf(ps[0])])
    .slice(0, TOP_N)
    .map((ps) => {
      const workload = workloadOf(ps[0]);

      return {
        namespace: names.get("ns", workload[0]),
        kind: workload[1],
        name: names.workload(workload),
        pods: ps.length,
        ...requestedBy(ps),
        findings: findingsOf(ps),
      };
    });
}

function nodeDetails(node: CombinedNode, names: Names) {
  const { nodePool, zone, instanceType, capacityType } = node.topology;

  return {
    kind: "Node",
    name: names.get("node", node.name),
    pool: names.get("pool", nodePool),
    zone,
    instanceType,
    capacityType,
    warnings: [...node.warnings],
    taints: node.taints.map((t) => `${t.key}:${t.effect}`),
    ...allocation([node]),
    pods: node.pods.length,
    topWorkloads: topWorkloads(node.pods, names),
  };
}

function namespaceDetails(namespace: string, pods: CombinedPod[], names: Names) {
  return {
    kind: "Namespace",
    name: names.get("ns", namespace),
    pods: pods.length,
    qos: qosOf(pods),
    findings: findingsOf(pods),
    topWorkloads: topWorkloads(pods, names),
  };
}

function workloadDetails(placed: Placed[], names: Names) {
  const pods = placed.map((p) => p.pod);
  const workload = workloadOf(pods[0]);
  const [first] = sortBy(pods, (p) => [p.name]);

  return {
    kind: workload[1],
    namespace: names.get("ns", workload[0]),
    name: names.workload(workload),
    pods: pods.length,
    nodes: [...new Set(placed.map(({ node }) => names.get("node", node.name) as string))].sort(compare).slice(0, TOP_N),
    qos: qosOf(pods),
    findings: findingsOf(pods),
    podRequests: {
      cpu: cores(first.cpu),
      memory: gib(first.memory),
      // A container's name can carry the name of its workload.
      containers: first.containers.map((c, i) => ({
        name: names.redact ? `container-${i + 1}` : c.name,
        init: c.init,
        cpu: cores(c.cpu),
        memory: gib(c.memory),
      })),
    },
  };
}

/** Any of `names` as a whole name, longest first: `api` inside `payments-api` does not match. */
function wholeNames(names: Iterable<string>): RegExp {
  const alternatives = [...names]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  return new RegExp(`(?<![\\w.-])(?:${alternatives.join("|")})(?![\\w-]|\\.\\w)`, "g");
}

/** Details of the nodes, namespaces and workloads named in `text`. A pod's name stands for its workload. */
function mentionedDetails(text: string, { nodes }: Combined, names: Names) {
  const placed = nodes.flatMap((node) => node.pods.map((pod) => ({ pod, node })));
  const byName = new Map<string, Map<string, () => object>>();
  const add = (name: string, id: string, details: () => object) => {
    const known = byName.get(name) ?? new Map<string, () => object>();

    byName.set(name, known);
    if (!known.has(id)) {
      known.set(id, details);
    }
  };

  if (!text) {
    return [];
  }
  for (const node of nodes) {
    add(node.name, `node ${node.name}`, () => nodeDetails(node, names));
  }
  for (const { pod } of placed) {
    const { namespace } = pod;
    const key = workloadKey(pod);
    const details = () =>
      workloadDetails(
        placed.filter((p) => workloadKey(p.pod) === key),
        names,
      );

    add(namespace, `ns ${namespace}`, () =>
      namespaceDetails(
        namespace,
        placed.map((p) => p.pod).filter((p) => p.namespace === namespace),
        names,
      ),
    );
    add(workloadOf(pod)[2], `workload ${key}`, details);
    add(pod.name, `workload ${key}`, details);
  }
  if (byName.size === 0) {
    return [];
  }

  const wanted = new Map(
    [...text.matchAll(wholeNames(byName.keys()))].flatMap(([name]) => [...(byName.get(name) ?? [])]),
  );

  return [...wanted.values()].slice(0, MENTIONED).map((details) => details());
}

export interface SummaryOptions {
  /** Placeholders instead of real names. */
  redact: boolean;
  pending?: Pending | null;
  consolidation?: Consolidation | null;
  /** Free text: the objects it names get their own details. */
  mentioned?: string;
  /** "namespace/pod" names: narrows the summary to them, without the cluster-wide simulations. */
  scope?: string[] | null;
}

/** Labels are never in the payload, redacted or not. */
export function buildSummary(cluster: Combined, options: SummaryOptions) {
  const { redact, mentioned = "", scope } = options;
  const wanted = scope && new Set(scope);
  const scoped = wanted
    ? {
        ...cluster,
        nodes: cluster.nodes
          .map((n) => ({ ...n, pods: n.pods.filter((p) => wanted.has(`${p.namespace}/${p.name}`)) }))
          .filter((n) => n.pods.length > 0),
      }
    : cluster;
  const pending = wanted ? null : options.pending;
  const consolidation = wanted ? null : options.consolidation;
  const waiting = pending ? [...pending.pending, ...pending.gated].map((p) => p.namespace) : [];
  const names = new Names(scoped, redact, waiting);
  const { nodes } = scoped;
  const pods = nodes.flatMap((n) => n.pods);
  const details = mentionedDetails(mentioned, scoped, names);

  return {
    payload: {
      units: UNITS,
      redacted: redact,
      totals: {
        nodes: nodes.length,
        pods: pods.length,
        pendingPods: wanted ? null : cluster.pendingPods,
        ...allocation(nodes),
      },
      pools: pools(nodes, names),
      zones: zones(nodes),
      nodeWarnings: nodesByWarning(nodes, names),
      findings: podsByFinding(pods, names),
      qos: qos(pods, names),
      devices: devices(nodes),
      namespaces: namespaces(pods, names),
      ...(wanted && { scope: { pods: pods.length, ofPods: cluster.nodes.flatMap((n) => n.pods).length } }),
      ...(pending && { pending: pendingSummary(pending, names) }),
      ...(consolidation && { consolidation: consolidationSummary(consolidation, nodes, names) }),
      ...(details.length > 0 && { mentioned: details }),
    },
    mapping: names.mapping,
  };
}

/** `value` with every placeholder in every string swapped back for its real name. */
export function unredact<T>(value: T, mapping: NameMapping): T {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER, (name) => mapping[name] ?? name) as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => unredact(v, mapping)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unredact(v, mapping)])) as T;
  }

  return value;
}

/** The inverse of unredact(). */
export function redactText(text: string, mapping: NameMapping): string {
  const placeholders = new Map(
    sortBy(Object.entries(mapping), ([placeholder]) => [placeholder])
      .reverse()
      .map(([placeholder, real]) => [real, placeholder]),
  );

  return placeholders.size > 0
    ? text.replace(wholeNames(placeholders.keys()), (name) => placeholders.get(name) as string)
    : text;
}

/**
 * unredact() over a streamed answer. A trailing run of name characters is held
 * back until it ends, so a placeholder split over two deltas is still swapped.
 */
export function unredactStream(mapping: NameMapping, onText: (text: string) => void) {
  let held = "";
  const emit = (text: string) => text && onText(unredact(text, mapping));

  return {
    push(delta: string) {
      held += delta;

      const cut = held.search(/[\w-]*$/);

      emit(held.slice(0, cut));
      held = held.slice(cut);
    },
    end() {
      emit(held);
      held = "";
    },
  };
}
