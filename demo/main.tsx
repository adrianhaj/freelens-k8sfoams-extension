// The Demo page of the extension as a website, for GitHub Pages and for work on the UI without Freelens.

import { createRoot } from "react-dom/client";
import data from "../src/common/upstream/data.json";
import { createApi } from "../src/renderer/api";
import { Dashboard } from "../src/renderer/dashboard";
import { loadDemoClusters, loadPrices } from "../src/renderer/upstream-data";

const clusters = await loadDemoClusters();

createRoot(document.getElementById("root") as HTMLElement).render(
  <Dashboard api={createApi({ clusters, prices: loadPrices(), fitPresets: data.fitPresets })} />,
);
