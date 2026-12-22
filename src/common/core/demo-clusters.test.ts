import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { normalized, readSpec } from "../../../test/upstream/spec";
import { extractDisruptionBudget, extractNode, extractPod } from "./extractors";
import { combined } from "./mapper";
import { PriceBook } from "./pricing";
import { parsePodSpec } from "./requests";
import * as scheduler from "./scheduler";
import { buildSummary } from "./summary";

const readData = (name: string) =>
  JSON.parse(gunzipSync(readFileSync(new URL(`../upstream/${name}.json.gz`, import.meta.url))).toString("utf8"));

const answers = readSpec<Record<string, any>>("demo-answers");
const prices = new PriceBook(readData("prices"));

describe.each(readData("demo-clusters") as any[])("the demo cluster $context answers like upstream", (cluster) => {
  const nodes = cluster.nodes.map(extractNode);
  const pods = cluster.pods.map(extractPod);
  const pdbs = cluster.pdbs.map(extractDisruptionBudget);
  const expected = answers[cluster.context];
  const map = combined(nodes, pods, prices);
  const same = (actual: unknown, wanted: unknown) => expect(normalized(actual)).toEqual(normalized(wanted));

  it("resources", () => same(map, expected.combined));
  it("pending", () => same(scheduler.simulatePending(nodes, pods), expected.pending));
  it("consolidation", () => same(scheduler.simulateConsolidation(nodes, pods, pdbs), expected.consolidation));
  it.each(Object.keys(expected.drain))("drain of %s", (node) =>
    same(scheduler.simulateDrain(node, nodes, pods, pdbs), expected.drain[node]),
  );
  it.each(expected.fit as any[])("fit of $spec", ({ spec, result }) =>
    same(scheduler.simulateFit(parsePodSpec(spec), nodes, pods), result),
  );
  it.each(expected.replicas as any[])("replicas of $workload", ({ workload: [namespace, kind, name], result }) =>
    same(scheduler.simulateReplicas(namespace, kind, name, 20, nodes, pods), result),
  );
  it.each(expected.summary as any[])("summary, redacted: $redact, about: $mentioned", ({ result, ...options }) => {
    const { payload, mapping } = buildSummary(map, {
      ...options,
      pending: expected.pending,
      consolidation: expected.consolidation,
    });

    same([payload, mapping], result);
  });
});
