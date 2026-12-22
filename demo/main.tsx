// The Demo page of the extension as a website, for GitHub Pages and for work on the UI without Freelens.

import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import data from "../src/common/upstream/data.json";
import { createApi } from "../src/renderer/api";
import { Dashboard } from "../src/renderer/dashboard";
import { loadDemoClusters, loadPrices } from "../src/renderer/upstream-data";

const clusters = await loadDemoClusters();
const api = createApi({ clusters, prices: loadPrices(), fitPresets: data.fitPresets });
const lightScheme = matchMedia("(prefers-color-scheme: light)");

function Demo() {
  const light = useSyncExternalStore(
    (onChange) => {
      lightScheme.addEventListener("change", onChange);

      return () => lightScheme.removeEventListener("change", onChange);
    },
    () => lightScheme.matches,
  );

  return <Dashboard api={api} light={light} />;
}

createRoot(document.getElementById("root") as HTMLElement).render(<Demo />);
