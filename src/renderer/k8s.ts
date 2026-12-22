import type { DashboardApi } from "./api";

/** What the k8sfoams frontend shares between its files, in place of its `window.k8s…` globals. */
export const k8s: { k8sApi: DashboardApi; viewHash: string; [shared: string]: unknown } = {
  // Set by the page before it renders, see showDashboard().
  k8sApi: {} as DashboardApi,
  viewHash: "",
};
