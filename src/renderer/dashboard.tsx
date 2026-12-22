import { useState } from "react";
import { k8s } from "./k8s";
import { App } from "./upstream";
import "./upstream/styles.css";
import "./dashboard.css";

import type { DashboardApi } from "./api";

/** The k8sfoams page. One frame shows one at a time, because its files share the `k8s` object. */
export function Dashboard({ api }: { api: DashboardApi }) {
  useState(() => Object.assign(k8s.k8sApi, api));

  return (
    <div className="k8sfoams-root">
      <App />
    </div>
  );
}
