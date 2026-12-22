import { Common, Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import {
  ADVISOR_COMPLETE,
  ADVISOR_DELTA,
  ADVISOR_STATUS,
  type AdvisorStatus,
  type Answer,
  type Completion,
  FETCH_PRICES,
  unwrap,
} from "../common/ipc";
import { Preferences } from "../common/preferences";
import data from "../common/upstream/data.json";
import { type Advisor, createApi, type DashboardApi } from "./api";
import { Dashboard } from "./dashboard";
import icon from "./icon.svg?raw";
import { KubeCluster } from "./kube-cluster";
import { PreferencesPage } from "./preferences-page";
import { loadDemoClusters, loadPrices } from "./upstream-data";

import type { FetchPrices, PriceTable } from "../common/core/pricing";

class Ipc extends Renderer.Ipc {}

const invoke = async <T,>(channel: string, ...args: unknown[]): Promise<T> =>
  unwrap((await Ipc.getInstance().invoke(channel, ...args)) as Answer<T>);

const fetchPrices: FetchPrices = (provider, region, types) => invoke<PriceTable>(FETCH_PRICES, provider, region, types);

const advisor: Advisor = {
  status: () => invoke<AdvisorStatus>(ADVISOR_STATUS),
  complete: async (request, onDelta) => {
    if (!onDelta) {
      return invoke<Completion>(ADVISOR_COMPLETE, request);
    }

    const streamId = crypto.randomUUID();
    const stop = Ipc.getInstance().listen(ADVISOR_DELTA, (_event, id: string, text: string) => {
      if (id === streamId) {
        onDelta(text);
      }
    });

    try {
      return await invoke<Completion>(ADVISOR_COMPLETE, { ...request, streamId });
    } finally {
      stop();
    }
  },
};

/** The dashboard in the theme of Freelens. */
const ThemedDashboard = observer(({ api }: { api: DashboardApi }) => (
  <Dashboard api={api} light={Renderer.Theme.activeTheme.get().type === "light"} />
));

/** The page of the cluster whose frame this is. */
let shown: { id: string; cluster: KubeCluster; api: DashboardApi } | undefined;

function ClusterPage() {
  const active = Renderer.Catalog.getActiveCluster();

  if (active && shown?.id !== active.id) {
    const cluster = new KubeCluster(active.name, Renderer.K8sApi.KubeJsonApi.forCluster(active.id));

    shown?.cluster.stop();
    shown = {
      id: active.id,
      cluster,
      api: createApi({ clusters: [cluster], prices: loadPrices(), fetchPrices, advisor }),
    };
  }

  const cluster = shown?.cluster;

  useEffect(() => {
    cluster?.open();

    return () => cluster?.close();
  }, [cluster]);

  return shown ? <ThemedDashboard key={shown.id} api={shown.api} /> : null;
}

function DemoPage() {
  const [api, setApi] = useState<DashboardApi | null>(null);

  useEffect(() => {
    void loadDemoClusters().then((clusters) =>
      setApi(createApi({ clusters, prices: loadPrices(), fitPresets: data.fitPresets, advisor })),
    );
  }, []);

  return api && <ThemedDashboard api={api} />;
}

export default class K8sfoamsRenderer extends Renderer.LensExtension {
  private readonly credentials = Common.Credentials.forExtension(this);

  clusterPages = [{ id: "dashboard", components: { Page: ClusterPage } }];

  clusterPageMenus = [
    {
      id: "k8sfoams",
      title: "k8sfoams",
      target: { pageId: "dashboard" },
      components: { Icon: () => <Renderer.Component.Icon svg={icon} /> },
    },
  ];

  globalPages = [{ id: "demo", components: { Page: DemoPage } }];

  welcomeMenus = [{ title: "Open the k8sfoams demo", icon: "grid_view", click: () => this.navigate("demo") }];

  commands = [{ id: "k8sfoams.demo", title: "k8sfoams: Open the demo", action: () => void this.navigate("demo") }];

  appPreferences = [
    {
      title: "AI advisor",
      components: { Hint: () => null, Input: () => <PreferencesPage credentials={this.credentials} /> },
    },
  ];

  async onActivate() {
    Ipc.createInstance(this);
    Preferences.getInstanceOrCreate<Preferences>().loadExtension(this);
  }

  onDeactivate() {
    shown?.cluster.stop();
    shown = undefined;
  }
}
