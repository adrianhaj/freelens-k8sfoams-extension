import { type Common, Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { API_KEY, DEFAULT_BASE_URL, DEFAULT_MODEL, Preferences } from "../common/preferences";

const { Button, Input, SubTitle } = Renderer.Component;

type Credentials = ReturnType<typeof Common.Credentials.forExtension>;

function ApiKey({ credentials }: { credentials: Credentials }) {
  const [state, setState] = useState<"loading" | "unavailable" | "unset" | "set">("loading");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    if (!(await credentials.isAvailable())) {
      return setState("unavailable");
    }

    return setState((await credentials.keys()).includes(API_KEY) ? "set" : "unset");
  };
  const run = (action: () => Promise<void>) => {
    setError(null);
    action()
      .then(refresh)
      .catch((e) => setError(String(e)));
  };

  useEffect(() => run(async () => {}), []);

  if (state === "unavailable") {
    return <p>This system has no secret store, so an API key cannot be saved. A local model without a key works.</p>;
  }

  return (
    <>
      <Input
        type="password"
        theme="round-black"
        aria-label="API key"
        placeholder={state === "set" ? "Saved. Type to replace it" : "Not set"}
        value={draft}
        onChange={setDraft}
      />
      <div className="k8sfoams-preferences-buttons">
        <Button
          primary
          label="Save key"
          disabled={!draft.trim()}
          onClick={() =>
            run(async () => {
              await credentials.set(API_KEY, draft.trim());
              setDraft("");
            })
          }
        />
        <Button
          plain
          label="Remove key"
          disabled={state !== "set"}
          onClick={() => run(() => credentials.delete(API_KEY))}
        />
      </div>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

export const PreferencesPage = observer(({ credentials }: { credentials: Credentials }) => {
  const preferences = Preferences.getInstance<Preferences>();

  return (
    <div className="k8sfoams-preferences">
      <p>
        The advisor sends a summary of a cluster to a language model, and only when you ask it. It is off until you set
        an API key, or the base URL of a local model.
      </p>
      <SubTitle title="API key" />
      <ApiKey credentials={credentials} />
      <SubTitle title="Base URL of an OpenAI-compatible API" />
      <Input
        theme="round-black"
        aria-label="Base URL"
        placeholder={DEFAULT_BASE_URL}
        value={preferences.advisorBaseUrl}
        onChange={(value) => {
          preferences.advisorBaseUrl = value.trim();
        }}
      />
      <SubTitle title="Model" />
      <Input
        theme="round-black"
        aria-label="Model"
        placeholder={DEFAULT_MODEL}
        value={preferences.advisorModel}
        onChange={(value) => {
          preferences.advisorModel = value.trim();
        }}
      />
    </div>
  );
});
