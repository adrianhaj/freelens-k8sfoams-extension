import { Common, Main } from "@freelensapp/extensions";
import {
  ADVISOR_COMPLETE,
  ADVISOR_DELTA,
  ADVISOR_STATUS,
  type AdvisorStatus,
  answer,
  type CompletionRequest,
  FETCH_PRICES,
} from "../common/ipc";
import { API_KEY, DEFAULT_BASE_URL, DEFAULT_MODEL, Preferences } from "../common/preferences";
import { type Connection, complete } from "./llm";
import { createFetchPrices } from "./prices";

import type { Provider } from "../common/core/pricing";

class Ipc extends Main.Ipc {}

export default class K8sfoamsMain extends Main.LensExtension {
  private readonly credentials = Common.Credentials.forExtension(this);

  async onActivate() {
    Preferences.getInstanceOrCreate<Preferences>().loadExtension(this);

    const ipc = Ipc.createInstance(this);
    const fetchPrices = createFetchPrices(Main.Util.fetch);

    ipc.handle(FETCH_PRICES, (_event, provider: Provider, region: string, types: string[]) =>
      answer(() => fetchPrices(provider, region, types)),
    );
    ipc.handle(ADVISOR_STATUS, () =>
      answer(async (): Promise<AdvisorStatus> => {
        const connection = await this.connection();

        return { enabled: connection !== null, model: connection?.model ?? null };
      }),
    );
    ipc.handle(ADVISOR_COMPLETE, (_event, request: CompletionRequest) =>
      answer(async () => {
        const { streamId } = request;
        const connection = await this.connection();

        if (!connection) {
          throw new Error("The advisor is not configured. Set it up in Preferences");
        }

        return complete(
          Main.Util.fetch,
          connection,
          request,
          streamId ? (text) => ipc.broadcast(ADVISOR_DELTA, streamId, text) : undefined,
        );
      }),
    );
  }

  /** null while the advisor is off. It is on with an API key, or with a base URL, as a local model needs no key. */
  private async connection(): Promise<Connection | null> {
    const { advisorBaseUrl, advisorModel } = Preferences.getInstance<Preferences>();
    const apiKey = (await this.credentials.isAvailable()) ? await this.credentials.get(API_KEY) : undefined;

    return apiKey || advisorBaseUrl
      ? { apiKey, baseUrl: advisorBaseUrl || DEFAULT_BASE_URL, model: advisorModel || DEFAULT_MODEL }
      : null;
  }
}
