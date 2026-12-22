import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { normalized, readSpec } from "../../test/upstream/spec";
import { extractDisruptionBudget, extractNode, extractPod } from "../common/core/extractors";
import { type Cluster, createApi } from "./api";

const readData = (name: string) =>
  JSON.parse(gunzipSync(readFileSync(new URL(`../common/upstream/${name}.json.gz`, import.meta.url))).toString("utf8"));

const answers = readSpec<Record<string, any>>("demo-answers");
const notify = new Set<() => void>();
const clusters = (readData("demo-clusters") as any[]).map(
  ({ context, nodes, pods, pdbs }): Cluster => ({
    context,
    read: async () => ({ nodes: nodes.map(extractNode), pods: pods.map(extractPod) }),
    readDisruptionBudgets: async () => pdbs.map(extractDisruptionBudget),
    readUsage: async () => ({ available: false, reason: "none", nodes: {}, pods: {} }),
    subscribe: (onChange) => {
      notify.add(onChange);

      return () => notify.delete(onChange);
    },
  }),
);
const complete = vi.fn(async () => ({ text: '{"recommendations":[]}', usage: null }));
const api = createApi({
  clusters,
  prices: Promise.resolve(readData("prices")),
  advisor: { status: async () => ({ enabled: true, model: "m" }), complete },
});
const same = (actual: unknown, wanted: unknown) => expect(normalized(actual)).toEqual(normalized(wanted));

describe.each(clusters)("the api of $context answers like the HTTP API", ({ context }) => {
  const expected = answers[context];

  it("reads and simulates", async () => {
    same(await api.resources(context), expected.combined);
    same(await api.pending(context), expected.pending);
    same(await api.consolidation(context), expected.consolidation);
    for (const [node, result] of Object.entries(expected.drain)) {
      same(await api.drain(context, node), result);
    }
    for (const { spec, result } of expected.fit) {
      same(await api.fit(context, spec), result);
    }
    for (const { workload, result } of expected.replicas) {
      const [namespace, kind, name] = workload;

      same(await api.replicas(context, { namespace, kind, name }, 20), result);
    }
  });
});

const [{ context }] = clusters;

it("adds hypothetical nodes to a simulation", async () => {
  const nodes = [{ shape: { cpu: "64", memory: "256Gi" }, count: 2 }];

  expect((await api.pending(context, nodes)).hypotheticalNodes).toHaveLength(2);
});

it("rejects what is not there", async () => {
  await expect(api.drain(context, "nope")).rejects.toThrow("Node nope not found");
  await expect(api.resources("nope")).rejects.toThrow("Unknown cluster: nope");
  await expect(api.replicas(context, { namespace: "a", kind: "DaemonSet", name: "b" }, 1)).rejects.toThrow(
    "no replica count",
  );
});

it("asks the model once for the same question", async () => {
  expect((await api.advisor(context, true, null)).cached).toBe(false);
  expect((await api.advisor(context, true, null)).cached).toBe(true);
  expect(complete).toHaveBeenCalledTimes(1);
});

it("reports a burst of changes at most once a second", async () => {
  vi.useFakeTimers();

  const stream = api.events(context);
  const onChanged = vi.fn();

  stream.addEventListener("changed", onChanged);
  for (let i = 0; i < 5; i++) {
    notify.forEach((f) => f());
  }
  vi.advanceTimersByTime(1100);
  expect(onChanged).toHaveBeenCalledTimes(1);
  stream.close();
  expect(notify.size).toBe(0);
  vi.useRealTimers();
});
