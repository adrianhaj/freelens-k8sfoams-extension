// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { extractNode, extractPod } from "../common/core/extractors";
import { createApi } from "./api";
import { Dashboard } from "./dashboard";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);

// jsdom has no layout, and the map draws no node in an empty area.
vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1200, 800));

const readData = (name: string) =>
  JSON.parse(gunzipSync(readFileSync(`src/common/upstream/${name}.json.gz`)).toString("utf8"));
const root = createRoot(document.body.appendChild(document.createElement("div")));

afterEach(() => act(() => root.unmount()));

it("closes the node details on Escape", async () => {
  const [{ context, nodes, pods }] = readData("demo-clusters");
  const cluster = {
    context,
    read: async () => ({ nodes: nodes.map(extractNode), pods: pods.map(extractPod) }),
    readDisruptionBudgets: async () => [],
    readUsage: async () => ({ available: false, reason: "none", nodes: {}, pods: {} }),
    subscribe: () => () => {},
  };
  const api = createApi({ clusters: [cluster], prices: Promise.resolve(readData("prices")) });

  await act(async () => root.render(<Dashboard api={api} light={false} />));
  await vi.waitFor(() => expect(document.querySelector(".node-header")).not.toBeNull());
  await act(async () => document.querySelector<HTMLElement>(".node-header")?.click());
  expect(document.querySelector(".overlay")).not.toBeNull();

  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(document.querySelector(".overlay")).toBeNull();
});
