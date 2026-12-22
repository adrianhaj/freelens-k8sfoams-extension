import { useState } from "react";
import { k8s } from "./k8s";
import { App } from "./upstream";
import "./upstream/styles.css";
import "./dashboard.css";
import "./light.css";

import type { DashboardApi } from "./api";

/** The k8sfoams page. One frame shows one at a time, because its files share the `k8s` object. */
export function Dashboard({ api, light }: { api: DashboardApi; light: boolean }) {
  useState(() => Object.assign(k8s.k8sApi, api));

  return (
    <div className={light ? "k8sfoams-root k8sfoams-light" : "k8sfoams-root"}>
      <App />
    </div>
  );
}
