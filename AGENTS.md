# AGENTS.md

A Freelens extension that ports [k8sfoams](https://github.com/mmpyro/k8s-pod-foamtree) to TypeScript.

## Commands

```bash
pnpm demo                          # the dashboard with demo clusters, in a browser
pnpm build                         # dist/main.js, dist/renderer.js, dist/renderer.css
pnpm test:unit
pnpm exec vitest run -t "drain"    # some of the tests
pnpm type:check
pnpm lint:fix
pnpm knip:check
```

## Architecture

- `src/common/core/`: the k8sfoams backend, rewritten from Python. Pure functions over DTOs, with no Freelens import.
- `src/renderer/upstream/`: the k8sfoams frontend. `sync.mjs` generates it. Do not edit it by hand.
- `src/common/upstream/`: data from k8sfoams, such as prices, demo clusters, prompts and docs. Also generated.
- `src/renderer/api.ts`: answers the calls that the frontend made to the HTTP API of k8sfoams. It runs in the page.
- `src/renderer/kube-cluster.ts`: keeps the nodes and pods of a cluster in memory with LIST and WATCH.
- `src/renderer/upstream-data.ts`: the prices and the demo clusters, with their churn.
- `src/main/`: calls to cloud price APIs and to the language model. Main has the credentials and no CORS limits.
- `src/renderer/light.css`: the light theme. k8sfoams is dark only, so a new color in its stylesheet can need a rule here.
- `demo/`: the demo page as a website.

The frontend modules share the object `k8s` of `src/renderer/k8s.ts`, which replaces `window`. They read `k8s.k8sApi`
when they load, so `Dashboard` changes that object and never replaces it.

## Take over a k8sfoams release

```bash
git -C ../k8s-pod-foamtree switch --detach <tag>
pnpm sync:upstream ../k8s-pod-foamtree    # needs uv
pnpm test:unit
```

1. The script copies the frontend and applies a list of patches. If a patch no longer matches, the script stops. Update
   the patch in `sync.mjs`.
2. It runs the k8sfoams test suite and records the arguments and the result of each core function in
   `test/upstream/spec/`.
3. `upstream.test.ts` and `demo-clusters.test.ts` replay these records against the port. Each failure is a change to
   port to `src/common/core/`.
4. Look at each view of `pnpm demo` in light mode, because no test covers its colors.

The records are the specification. Never change them by hand to make a test pass.

## Release

1. Change `version` in `package.json` in a PR and merge it.
2. Start the workflow _Release_ on `main` from the Actions tab.

The workflow stops if the tag of this version exists. It runs the checks of `ci.yaml`, then it creates the tag and a
GitHub release with the package that the checks built, and its SHA-256 checksum.

It publishes to npm only when the repository variable `NPM_PUBLISH` is `true`. Before you set it, publish the first
version by hand, and then add `release.yaml` of this repository as a trusted publisher of the package on npmjs.com.

## Rules

- `react`, `react-dom`, `mobx` and `mobx-react` come from Freelens. Import them by these names. `react-dom/client` is
  not available, except in `demo/`.
- Code in `src/renderer` and `src/common` has no Node and no Electron.
- An observable field is `@observable accessor`, and `toJSON()` of a store returns plain data.
- The API key stays in the credential store and in main. Do not put it in the store, in a log or in an error.
- The extension never writes to a cluster.
- Python and JavaScript round, sort and sum differently. Use `src/common/core/python.ts` where a result depends on it.
