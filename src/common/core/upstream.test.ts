import { describe, expect, it } from "vitest";
import { type Case, normalized, readSpec } from "../../../test/upstream/spec";
import { buildChatMessages, parseRecommendations, type Section, searchDocs } from "./advisor";
import { awsProductPrice, gcpRates, isAzureLinuxOnDemand } from "./cloud-prices";
import { extractDisruptionBudget, extractNode, extractPod } from "./extractors";
import { availableResources, combined } from "./mapper";
import { nodeWarnings, strandedDevices } from "./node-status";
import { nodeTopology } from "./node-topology";
import { podFindings } from "./pod-audit";
import { gcpLookup, gcpShape, providerOf } from "./pricing";
import { parseExtraNodes, parsePodSpec, parseReplicaCount } from "./requests";
import * as scheduler from "./scheduler";
import { buildSummary, redactText, unredact } from "./summary";

const cases = readSpec<Record<string, Case[]>>("cases");

const docs = readSpec<Section[]>("docs");

const roomsByNode = (free: Map<string, unknown>) => Object.fromEntries(free);

// Upstream's DTOs always have every field. Here the optional ones may be absent.
const POD_FIELDS =
  "labels qosClass ownerKind ownerName podAffinity podAntiAffinity topologySpread schedulingGates".split(" ");
const NODE_FIELDS = ["conditions", "providerId"];
const withAllFields = (dto: object, fields: string[]) => ({
  ...(fields === NODE_FIELDS && { unschedulable: false }),
  ...Object.fromEntries(fields.map((field) => [field, null])),
  ...dto,
});

// One upstream test replaces the workload rules with a fake one.
const isFaked = (c: Case) => JSON.stringify(c.result ?? null).includes('"wl-rule"');

const PORTS: Record<string, (...args: any[]) => unknown> = {
  node_topology: nodeTopology,
  node_warnings: nodeWarnings,
  stranded_devices: strandedDevices,
  pod_findings: podFindings,
  extract_pod_requested_resources: extractPod,
  extract_node_resources: extractNode,
  extract_disruption_budget: extractDisruptionBudget,
  tolerates: scheduler.tolerates,
  fmt_memory: scheduler.formatMemory,
  free_capacity: (nodes, pods) => roomsByNode(scheduler.freeCapacity(nodes, pods)),
  filter_node: (pod, node, free) => scheduler.filterNode(pod, node, free),
  hypothetical_nodes: scheduler.hypotheticalNodes,
  simulate_fit: scheduler.simulateFit,
  simulate_pending: scheduler.simulatePending,
  simulate_drain: scheduler.simulateDrain,
  simulate_consolidation: scheduler.simulateConsolidation,
  simulate_replicas: scheduler.simulateReplicas,
  combined: (nodes, pods) => combined(nodes, pods),
  available_resources: (nodes) => availableResources(nodes),
  provider_of: providerOf,
  gcp_shape: gcpShape,
  gcp_lookup: gcpLookup,
  gcp_rates: gcpRates,
  aws_product_price: awsProductPrice,
  azure_linux_on_demand: isAzureLinuxOnDemand,
  parse_pod_spec: (body) => withAllFields(parsePodSpec(body), POD_FIELDS),
  parse_extra_nodes: (entries) =>
    parseExtraNodes(entries).map((e) => ({ ...e, ...(e.shape && { shape: withAllFields(e.shape, NODE_FIELDS) }) })),
  parse_replica_count: parseReplicaCount,
  parse_recommendations: parseRecommendations,
  build_summary: (cluster, redact, pending, consolidation, mentioned, scope) => {
    const { payload, mapping } = buildSummary(cluster, { redact, pending, consolidation, mentioned, scope });

    return [payload, mapping];
  },
  unredact,
  redact_text: redactText,
  search_docs: (query, budget) => searchDocs(query, budget, docs),
  build_chat_messages: (question, history, payload, mapping) => {
    const { messages, sources } = buildChatMessages(question, history, payload, mapping, docs);

    return [messages, sources];
  },
};

// Python writes 2.0 where JavaScript writes 2, and quotes a wrong value in its own syntax.
const withoutPointZero = (value: unknown) => JSON.parse(JSON.stringify(value).replace(/(\d)\.0(?=[,}\]\\])/g, "$1"));
const beforeValue = (message: string) => message.split(/:? ?(?:cpu=|\{|Expecting|got|severity|category)/)[0];

describe.each(Object.entries(PORTS))("%s answers like upstream", (name, port) => {
  it.each(cases[name].filter((c) => !isFaked(c)).map((c, i) => [i, c] as const))(
    "case %i",
    (_i, { args, result, error }) => {
      if (error !== undefined) {
        expect(() => port(...args)).toThrow(beforeValue(error));
      } else {
        expect(withoutPointZero(normalized(port(...args)))).toEqual(withoutPointZero(normalized(result)));
      }
    },
  );
});
