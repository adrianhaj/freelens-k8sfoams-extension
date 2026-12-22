// Takes over a k8sfoams release: node scripts/upstream/sync.mjs <k8sfoams checkout> [--ui-only]
//
// 1. Copies the dashboard's frontend to src/renderer/upstream, with the patches below.
// 2. Runs the upstream test suite with k8sfoams_spec.py, which records the
//    expected answers for our tests and the data we ship. --ui-only skips this step.
//
// Then run the tests. Each failure is a change in k8sfoams to port to src/common/core.

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const [checkout, flag] = process.argv.slice(2);

if (!checkout) {
  throw new Error("Usage: node scripts/upstream/sync.mjs <k8sfoams checkout> [--ui-only]");
}

const source = join(resolve(checkout), "k8sfoam/src/frontend");
const target = join(root, "src/renderer/upstream");
const HOST_ELEMENT = 'document.querySelector(".k8sfoams-root")';

// Replaced by src/renderer: the page's globals, the HTTP client and the built bundle.
const SKIPPED = ["main.js", "globals.js", "api.jsx", "bundle.js", "index.html", "styles.css"];

/** Exact replacements per file. `count` is how often the text occurs. */
const PATCHES = {
  "app.jsx": [
    // Freelens owns the address bar, so the view state lives in memory.
    { from: "readHash(window.location.hash)", to: "readHash(k8s.viewHash)", count: 2 },
    { from: "if (hash === window.location.hash) return;", to: "k8s.viewHash = hash;" },
    { from: "    const { pathname, search } = window.location;\n", to: "" },
    { from: '    window.history.replaceState(null, "", `${pathname}${search}${hash}`);\n', to: "" },
    { from: '  { id: "link", label: "Copy link", hint: "current view", divider: true },\n', to: "" },
    // Escape closes the node details too. k8sfoams 1.17.0 closes only the other dialogs.
    { from: "      setFitOpen(false);\n      setConsolidationOpen(false);\n", to: "      setFocused(null);\n$&" },
    { from: "document.documentElement.style", to: `${HOST_ELEMENT}.style` },
    { from: 'ReactDOM.createRoot(document.getElementById("root")).render(<App />);', to: "export { App };" },
    {
      from: "const { useState, useEffect, useMemo, useRef } = React;",
      to: "$&\nconst { useTweaks, TweaksPanel, TweakSection, TweakRadio, TweakColor, TweakToggle } = k8s;",
    },
  ],
  "advisor.jsx": [
    { from: "the model the server is\n        configured with", to: "the model set in\n        Preferences" },
  ],
  "export.jsx": [
    { from: "getComputedStyle(document.documentElement)", to: `getComputedStyle(${HOST_ELEMENT})` },
    // The content security policy of Freelens allows images from data: and not from blob:.
    {
      from: 'URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }))',
      to: "`data:image/svg+xml,${encodeURIComponent(svg)}`",
    },
  ],
  "scene3d.jsx": [{ from: "getComputedStyle(document.documentElement)", to: `getComputedStyle(${HOST_ELEMENT})` }],
  "tweaks-panel.jsx": [
    { from: "Object.assign(window, {", to: "Object.assign(k8s, {" },
    { from: "    window.parent.postMessage({ type: '__edit_mode_set_keys', edits }, '*');\n", to: "" },
    { from: "    window.parent.postMessage({ type: '__edit_mode_available' }, '*');\n", to: "" },
    { from: "    window.parent.postMessage({ type: '__edit_mode_dismissed' }, '*');\n", to: "" },
  ],
  "styles.css": [
    { from: ":root {", to: "& {" },
    { from: "html, body, #root {", to: "& {" },
    { from: "height: 100vh;", to: "height: 100%;" },
  ],
};

function patched(file) {
  let text = readFileSync(join(source, file), "utf8");

  for (const { from, to, count = 1 } of PATCHES[file] ?? []) {
    const found = text.split(from).length - 1;

    if (found !== count) {
      throw new Error(`${file} changed upstream: expected ${count}, found ${found} of:\n${from}`);
    }
    text = text.replaceAll(
      from,
      to.replaceAll("$&", () => from),
    );
  }

  return text;
}

/** Upstream shares code through window.*. Here it goes through one object, as the window belongs to Freelens. */
function script(file) {
  const text = patched(file).replaceAll(/\bwindow\.(k8s[A-Z]\w*)/g, "k8s.$1");
  const imports = [
    ...(/\bReact\b|<[A-Za-z]/.test(text) && file.endsWith(".jsx") ? ['import * as React from "react";'] : []),
    ...(/\bk8s\./.test(text) || text.includes("(k8s,") || text.includes("= k8s;")
      ? ['import { k8s } from "../k8s";']
      : []),
  ];
  const leftover = /\b(?:ReactDOM|window\.(?:parent|history|K8SFOAM\w*))\b/.exec(text);

  if (leftover) {
    throw new Error(`${file} uses ${leftover[0]}, which needs a patch`);
  }

  return [...imports, text].join("\n");
}

/** The stylesheet, scoped to our page. Keyframes cannot be nested, so they move out under a name of their own. */
function stylesheet() {
  const keyframes = [];
  let text = patched("styles.css").replaceAll(/^@keyframes (\w+) (\{.*\})$/gm, (_all, name, body) => {
    keyframes.push([name, body]);

    return "";
  });

  if (text.includes("@keyframes") || text.includes("@import")) {
    throw new Error("styles.css has an at-rule that cannot be nested");
  }
  for (const [name] of keyframes) {
    text = text.replaceAll(new RegExp(`(animation(?:-name)?:[^;}]*)\\b${name}\\b`, "g"), `$1k8sfoams-${name}`);
  }

  return [
    ...keyframes.map(([name, body]) => `@keyframes k8sfoams-${name} ${body}`),
    `.k8sfoams-root {\n${text}}\n`,
  ].join("\n");
}

function syncUi() {
  const files = readdirSync(source).filter((file) => /\.jsx?$/.test(file) && !SKIPPED.includes(file));
  const imported = [...readFileSync(join(source, "main.js"), "utf8").matchAll(/^import "\.\/(.+)";$/gm)]
    .map(([, file]) => file)
    .filter((file) => !SKIPPED.includes(file));
  const unused = files.filter((file) => !imported.includes(file));

  if (unused.length > 0) {
    throw new Error(`Not imported by main.js: ${unused.join(", ")}`);
  }
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const file of imported) {
    writeFileSync(join(target, file), script(file));
  }
  writeFileSync(join(target, "styles.css"), stylesheet());
  writeFileSync(
    join(target, "index.js"),
    `${imported.map((file) => `import "./${file}";`).join("\n")}\n\nexport { App } from "./app.jsx";\n`,
  );
  writeFileSync(
    join(target, "index.d.ts"),
    'import type { ComponentType } from "react";\n\nexport const App: ComponentType;\n',
  );
}

function recordSpec() {
  execFileSync("uv", ["run", "--extra", "dev", "pytest", "-q", "-p", "k8sfoams_spec", "-p", "no:cacheprovider"], {
    cwd: resolve(checkout),
    stdio: "inherit",
    env: {
      ...process.env,
      // Without it, a test reads the cluster of the developer, which would end up in the records.
      KUBECONFIG: "/nonexistent",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONPATH: join(root, "scripts/upstream"),
      K8SFOAMS_SPEC_OUT: join(root, "test/upstream/spec"),
      K8SFOAMS_DATA_OUT: join(root, "src/common/upstream"),
    },
  });
}

syncUi();
if (flag !== "--ui-only") {
  recordSpec();
}
