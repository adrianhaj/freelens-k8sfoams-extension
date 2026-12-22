import { afterEach, describe, expect, it, vi } from "vitest";
import { type KubeClient, KubeCluster } from "./kube-cluster";

const node = (name: string, cpu = "4") => ({
  metadata: { name, resourceVersion: "2" },
  status: { allocatable: { cpu, memory: "8Gi", pods: "110" } },
});
const pod = (name: string, phase = "Running") => ({
  metadata: { name, namespace: "default", resourceVersion: "3" },
  spec: { nodeName: "a", containers: [{ name: "app", resources: { requests: { cpu: "1" } } }] },
  status: { phase },
});
const list = (items: unknown[], next?: string) =>
  Response.json({ items, metadata: { resourceVersion: "1", ...(next && { continue: next }) } });

type Watch = { path: string; from: string; send: (event: object) => void; end: () => void };

/** An API server that answers a LIST with `lists` and leaves each WATCH open for the test to feed. */
function fakeServer(lists: (path: string, token?: string) => Response) {
  const watches: Watch[] = [];
  const client = {
    getResponse: async (path: string, { query }: { query: Record<string, string> }, { signal }: RequestInit) => {
      if (!query.watch) {
        return lists(path, query.continue);
      }

      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
          watches.push({
            path,
            from: query.resourceVersion,
            send: (event) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)),
            end: () => controller.close(),
          });
        },
      });

      return new Response(body);
    },
  } as unknown as KubeClient;

  return { client, watches };
}

const clusters: KubeCluster[] = [];
const connect = (client: KubeClient) => {
  const cluster = new KubeCluster("test", client);

  clusters.push(cluster);

  return cluster;
};

afterEach(() => clusters.splice(0).forEach((cluster) => cluster.stop()));

describe("KubeCluster", () => {
  it("reads every page, then follows the watch", async () => {
    const { client, watches } = fakeServer((path, token) => {
      if (path.endsWith("/pods")) {
        return list([pod("p1"), pod("done", "Succeeded")]);
      }

      return token ? list([node("b")]) : list([node("a")], "page-2");
    });
    const cluster = connect(client);
    const onChange = vi.fn();
    const first = await cluster.read();

    expect(first.nodes.map((n) => n.name)).toEqual(["a", "b"]);
    expect(first.pods.map((p) => p.name)).toEqual(["p1"]);

    await vi.waitFor(() => expect(watches).toHaveLength(2));
    cluster.subscribe(onChange);

    const nodes = watches.find((w) => w.path.endsWith("/nodes")) as Watch;
    const pods = watches.find((w) => w.path.endsWith("/pods")) as Watch;

    expect(nodes.from).toBe("1");
    nodes.send({ type: "MODIFIED", object: node("a") });
    nodes.send({ type: "BOOKMARK", object: { metadata: { resourceVersion: "9" } } });
    pods.send({ type: "ADDED", object: pod("p2") });
    pods.send({ type: "MODIFIED", object: pod("p1", "Succeeded") });
    // The unchanged node is not a change.
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    expect((await cluster.read()).pods.map((p) => p.name)).toEqual(["p2"]);

    nodes.end();
    await vi.waitFor(() => expect(watches.filter((w) => w.path.endsWith("/nodes")).at(-1)?.from).toBe("9"), 3000);
  });

  it("lists again when its version has expired", async () => {
    let cpu = "4";
    const { client, watches } = fakeServer((path) => (path.endsWith("/nodes") ? list([node("a", cpu)]) : list([])));
    const cluster = connect(client);

    await cluster.read();
    await vi.waitFor(() => expect(watches).toHaveLength(2));
    cpu = "8";
    watches.find((w) => w.path.endsWith("/nodes"))?.send({ type: "ERROR", object: { code: 410 } });
    await vi.waitFor(async () => expect((await cluster.read()).nodes[0].cpu).toBe(8000), 3000);
  });

  it("reports why a list failed, and recovers", async () => {
    let isDenied = true;
    const { client } = fakeServer((path) =>
      isDenied && path.endsWith("/nodes")
        ? Response.json({ kind: "Status", message: "nodes is forbidden" }, { status: 403 })
        : list([]),
    );
    const cluster = connect(client);

    await expect(cluster.read()).rejects.toThrow("nodes is forbidden");
    isDenied = false;
    await vi.waitFor(async () => expect((await cluster.read()).nodes).toEqual([]), 5000);
  });

  it("goes on without budgets and metrics that it may not read", async () => {
    const { client } = fakeServer(() => new Response("404 page not found", { status: 404 }));
    const cluster = connect(client);

    expect(await cluster.readDisruptionBudgets()).toBeNull();
    expect(await cluster.readUsage()).toMatchObject({
      available: false,
      reason: "metrics.k8s.io answered 404: metrics-server is not installed",
    });
  });
});
