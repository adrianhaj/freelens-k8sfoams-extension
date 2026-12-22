// What the user typed into the simulators, checked before a simulation runs.

import { convertCpu, convertExtended, convertMemory, isExtended } from "./resources";
import { type ExtraNodes, MAX_EXTRA_NODES, MAX_REPLICAS } from "./scheduler";

import type { NodeResources, NodeSelectorTerm, PodResources, Requirement, Taint, Toleration } from "./dtos";

const OPERATORS = ["In", "NotIn", "Exists", "DoesNotExist", "Gt", "Lt"];
const TAINT_EFFECTS = ["NoSchedule", "PreferNoSchedule", "NoExecute"];
/** The kubelet's default maxPods. */
const DEFAULT_MAX_PODS = 110;

type Json = Record<string, unknown>;

const show = (value: unknown) => JSON.stringify(value);
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isObjects = (value: unknown): value is Json[] => Array.isArray(value) && value.every(isObject);
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");
const isStringMap = (value: unknown): value is Record<string, string> =>
  isObject(value) && isStrings(Object.values(value));
const isPositiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;

function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** One matchExpressions entry, validated as the API server would. */
function parseRequirement(r: unknown): Requirement {
  check(isObject(r) && r.key && typeof r.key === "string", `Node affinity requirement needs a key: ${show(r)}`);

  const operator = r.operator as string;
  const values = r.values || [];

  check(OPERATORS.includes(operator), `Node affinity operator must be one of ${OPERATORS.join(", ")}: ${show(r)}`);
  check(isStrings(values), `Node affinity values must be a list of strings: ${show(r)}`);
  if (operator === "In" || operator === "NotIn") {
    check(values.length > 0, `${operator} needs at least one value: ${show(r)}`);
  } else if (operator === "Exists" || operator === "DoesNotExist") {
    check(values.length === 0, `${operator} takes no values: ${show(r)}`);
  } else {
    check(
      values.length === 1 && /^[+-]?[0-9]+$/.test(values[0]),
      `${operator} needs exactly one integer value: ${show(r)}`,
    );
  }

  return { key: r.key as string, operator, values: [...values] };
}

function parseNodeAffinity(terms: unknown): NodeSelectorTerm[] {
  check(isObjects(terms), "nodeAffinity must be a list of nodeSelectorTerms");

  return terms.map(({ matchExpressions }) => {
    check(
      Array.isArray(matchExpressions) && matchExpressions.length > 0,
      "Every nodeAffinity term needs a non-empty matchExpressions list",
    );

    return { matchExpressions: matchExpressions.map(parseRequirement), matchFields: [] };
  });
}

function parseQuantities(body: Json) {
  const wanted = body.extended || {};

  check(isObject(wanted), "extended must map resource names to quantities");

  const invalid = Object.keys(wanted).filter((name) => !isExtended(name));
  const given = `cpu=${show(body.cpu)}, memory=${show(body.memory)}, extended=${show(wanted)}`;

  check(invalid.length === 0, `Not an extended resource: ${invalid.join(", ")}`);

  let cpu: number;
  let memory: number;
  let extended: [string, number][];

  try {
    cpu = convertCpu(String(body.cpu || "0"));
    memory = convertMemory(String(body.memory || "0"));
    extended = Object.entries(wanted).map(([name, quantity]) => [name, convertExtended(name, String(quantity))]);
  } catch {
    throw new Error(`Invalid quantity: ${given}`);
  }
  // A negative request would fit every node.
  check(
    cpu >= 0 && memory >= 0 && extended.every(([, amount]) => amount >= 0),
    `Quantities must not be negative: ${given}`,
  );

  return { cpu, memory, extended: Object.fromEntries(extended.filter(([, amount]) => amount)) };
}

/** The hypothetical pod of the fit form. */
export function parsePodSpec(body: unknown): PodResources {
  check(isObject(body), "Request body must be a JSON object");

  const nodeSelector = body.nodeSelector || {};
  const tolerations = body.tolerations || [];

  check(isStringMap(nodeSelector), "nodeSelector must map label keys to string values");
  check(isObjects(tolerations), "tolerations must be a list of objects");

  const nodeAffinity = parseNodeAffinity(body.nodeAffinity || []);

  return {
    name: "hypothetical",
    nodeName: null,
    ...parseQuantities(body),
    containers: [],
    initContainers: [],
    namespace: "",
    nodeSelector,
    tolerations: tolerations.map(
      ({ key = null, operator = null, value = null, effect = null }) =>
        ({ key, operator, value, effect }) as Toleration,
    ),
    nodeAffinity,
  };
}

function parseTaints(taints: unknown): Taint[] {
  check(isObjects(taints), "taints must be a list of objects");

  return taints.map((t) => {
    check(t.key && typeof t.key === "string", `Taint needs a key: ${show(t)}`);
    check(
      TAINT_EFFECTS.includes(t.effect as string),
      `Taint effect must be one of ${TAINT_EFFECTS.join(", ")}: ${show(t)}`,
    );
    check(t.value == null || typeof t.value === "string", `Taint value must be a string: ${show(t)}`);

    return { key: t.key as string, value: (t.value as string) || null, effect: t.effect as string };
  });
}

function parseNodeShape(shape: unknown): NodeResources {
  check(isObject(shape), "shape must be a JSON object");

  const labels = shape.labels || {};
  const { pods = DEFAULT_MAX_PODS } = shape;

  check(isStringMap(labels), "shape labels must map label keys to string values");
  check(isPositiveInteger(pods), `shape pods must be a positive integer, got ${show(pods)}`);

  const { cpu, memory, extended } = parseQuantities(shape);

  check(cpu && memory, "shape needs a non-zero cpu and memory");

  return {
    name: "",
    cpu,
    memory,
    taints: parseTaints(shape.taints || []),
    extended,
    labels: { ...labels },
    allocatablePods: pods,
  };
}

/** The hypothetical nodes of a simulation, each entry with either a `template` node or a `shape`. */
export function parseExtraNodes(entries: unknown): ExtraNodes[] {
  if (entries === undefined || entries === null) {
    return [];
  }
  check(isObjects(entries), "extraNodes must be a list of objects");

  const parsed = entries.map((entry) => {
    const { count = 1, template, shape } = entry;

    check(isPositiveInteger(count), `extraNodes count must be a positive integer: ${show(entry)}`);
    check(
      "template" in entry !== "shape" in entry,
      `Every extraNodes entry needs either a template or a shape: ${show(entry)}`,
    );
    if ("shape" in entry) {
      return { shape: parseNodeShape(shape), count };
    }
    check(template && typeof template === "string", `template must be a node name: ${show(entry)}`);

    return { template: template as string, count };
  });
  const total = parsed.reduce((nodes, { count }) => nodes + count, 0);

  check(total <= MAX_EXTRA_NODES, `At most ${MAX_EXTRA_NODES} hypothetical nodes per simulation, got ${total}`);

  return parsed;
}

export function parseReplicaCount(value: unknown): number {
  const count = Number(value || Number.NaN);

  check(
    Number.isInteger(count) && count >= 1 && count <= MAX_REPLICAS,
    `count must be an integer from 1 to ${MAX_REPLICAS}, got ${show(value)}`,
  );

  return count;
}
