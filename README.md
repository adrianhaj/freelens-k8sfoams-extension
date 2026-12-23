# k8sfoams for Freelens

[![CI](https://github.com/adrianhaj/freelens-k8sfoams-extension/actions/workflows/ci.yaml/badge.svg?branch=main)](https://github.com/adrianhaj/freelens-k8sfoams-extension/actions/workflows/ci.yaml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

A [Freelens](https://github.com/freelensapp/freelens) extension that shows where the requested CPU and memory of a
cluster go, and how much room each node has left. It is a TypeScript port of
[k8sfoams](https://github.com/mmpyro/k8s-pod-foamtree). It needs no Python and no second server.

It shows **resource requests**, which are what the scheduler reserves. If the cluster runs metrics-server, the _Delta_
and _Scatter_ views compare requests with live usage. The extension only reads from the cluster.

**[Open the live demo](https://adrianhaj.github.io/freelens-k8sfoams-extension/)**. It runs in the browser with
generated clusters, so you need neither Freelens nor a cluster.

[![Watch the one-minute demo video](docs/images/video.jpg)](https://adrianhaj.github.io/freelens-k8sfoams-extension/demo.mp4)

The video shows the extension in Freelens with the demo clusters. An AI voice (Qwen3-TTS) reads the narration.

![The 2D map: one card per node, with its pods sized by their CPU requests](docs/images/map.png)

## Features

- A 2D map and a 3D view of every node and pod, sized by requests, with live updates.
- Requests compared with usage, per pod (needs metrics-server).
- Simulators: fit a pod, drain a node, scale a workload, place the pending pods and find nodes to remove. You can add
  hypothetical nodes to each of them.
- Node health, QoS and an audit of requests, limits and replicas.
- Groups by zone, region, node pool, instance type or capacity type.
- On-demand node prices for AWS, Azure and GCP.
- GPUs, ephemeral storage and HugePages.
- Export to PNG, SVG, JSON and CSV, and a comparison with an earlier export.
- A light and a dark theme, which follow the theme of Freelens. The 3D view and the exported images are always dark.
- An optional AI advisor for an OpenAI-compatible API or a local model.

The [k8sfoams documentation](https://mmpyro.github.io/k8s-pod-foamtree/) explains each view.

| 3D view                                              | Nodes that could be removed                                |
| ---------------------------------------------------- | ---------------------------------------------------------- |
| ![The 3D view: one cube per pod](docs/images/3d.png) | ![The plan to remove nodes](docs/images/consolidation.png) |

## Install

The extension needs Freelens 2.1 or newer.

In Freelens 2.2 or newer, open _Extensions_, choose the _Marketplace_ tab and search for `k8sfoams`. Press _Install_ and
confirm.

In Freelens 2.1, or to install a file:

1. Download the `.tgz` file from the
   [latest release](https://github.com/adrianhaj/freelens-k8sfoams-extension/releases/latest).
2. Open _Extensions_ in Freelens, enter the path of the file and press _Install_.
3. If the extension is disabled, choose _Enable_.

To build the `.tgz` file yourself, you need Node.js 24 or newer and pnpm:

```bash
pnpm install
pnpm build
pnpm pack
```

## Use

Connect to a cluster and open **k8sfoams** in its sidebar.

To try it in Freelens without a cluster, choose _Open the k8sfoams demo_ on the welcome page, or run
_k8sfoams: Open the demo_ from the command palette. The demo clusters are generated, and their pods keep changing.

### Permissions

The extension uses your access to the cluster:

| Resource                            | Access          | Without it                                      |
| ----------------------------------- | --------------- | ----------------------------------------------- |
| `nodes`, `pods`                     | `list`, `watch` | The page shows the error                        |
| `poddisruptionbudgets`              | `list`          | The simulators cannot take budgets into account |
| `nodes`, `pods` in `metrics.k8s.io` | `list`          | _Delta_ and _Scatter_ have no usage             |

### Prices

The extension ships a snapshot of list prices and refreshes the prices of your instance types in the background. Azure
prices are public. For AWS and GCP, the refresh uses the cloud credentials on your computer. Without them, the snapshot
stays in use.

### AI advisor

The advisor is off until you set an API key or a base URL in _Preferences_. It shows what it will send before it sends
it, and it can redact names. Freelens keeps the key in the secret store of your system. For a local Ollama, set the base
URL to `http://localhost:11434/v1` and enter the name of your model.

## Differences from k8sfoams

- Each cluster has its own page, so there is no context switcher.
- There are no shareable links, because a page in Freelens has no address to share.
- There is no `report` command.

## Development

```bash
pnpm demo        # the dashboard with the demo clusters, in a browser
pnpm dev         # rebuild the extension on each change
pnpm test:unit
pnpm type:check
pnpm lint:check
```

[AGENTS.md](AGENTS.md) describes the code and how to take over a new k8sfoams release.

Issues and pull requests are welcome. Each pull request needs a passing CI run and a review by the code owner.

## License

Apache-2.0. See [NOTICE](NOTICE) for the projects that this one builds on.
