import { Common } from "@freelensapp/extensions";
import { observable } from "mobx";

/** The name the API key has among the credentials of the extension. */
export const API_KEY = "advisor-api-key";
export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_MODEL = "gpt-4o-mini";

export interface PreferencesModel {
  advisorBaseUrl: string;
  advisorModel: string;
}

export class Preferences extends Common.Store.ExtensionStore<PreferencesModel> {
  @observable accessor advisorBaseUrl = "";
  @observable accessor advisorModel = "";

  constructor() {
    super({ configName: "preferences", defaults: { advisorBaseUrl: "", advisorModel: "" } });
  }

  fromStore({ advisorBaseUrl = "", advisorModel = "" }: Partial<PreferencesModel>): void {
    this.advisorBaseUrl = advisorBaseUrl;
    this.advisorModel = advisorModel;
  }

  toJSON(): PreferencesModel {
    return { advisorBaseUrl: this.advisorBaseUrl, advisorModel: this.advisorModel };
  }
}
