"""Records what the Python k8sfoams answers, so the TypeScript port can be tested against it.

A pytest plugin: while the upstream test suite runs, every outermost call of the
functions in RECORDED is saved with its arguments and its result or error. After
the run it also saves the synthetic clusters as raw Kubernetes objects, with the
answer of every endpoint for them, and the data the extension ships as it is:
the advisor's prompts, the docs, the fit presets and the GCP machine shapes.
See scripts/upstream/sync.mjs.
"""
import copy
import functools
import gzip
import importlib
import inspect
import json
import math
import os
import shutil
from pathlib import Path
from unittest.mock import NonCallableMock

SPEC = Path(os.environ['K8SFOAMS_SPEC_OUT'])
DATA = Path(os.environ['K8SFOAMS_DATA_OUT'])
# Docs of what the extension does not have: the server, its command line and its API.
SERVER_DOCS = ('cli', 'development', 'getting-started', 'http-api', 'shareable-links', 'synthetic-mode')

RECORDED = {
    'common.node_topology': ['node_topology'],
    'common.node_status': ['node_warnings', 'stranded_devices'],
    'common.pod_audit': ['pod_findings'],
    'common.scheduler': ['simulate_fit', 'simulate_pending', 'simulate_drain', 'simulate_consolidation',
                         'simulate_replicas', 'filter_node', 'tolerates', 'hypothetical_nodes', 'free_capacity',
                         'fmt_memory'],
    'pricing': ['provider_of'],
    'pricing.fetchers': ['aws_product_price', 'gcp_rates', 'gcp_shape', 'gcp_lookup', 'azure_linux_on_demand'],
    'app': ['parse_pod_spec', 'parse_extra_nodes', 'parse_simulation_body', 'parse_replica_count',
            'parse_advisor_body', 'parse_scope', 'parse_assistant_body'],
    'advisor': ['parse_recommendations'],
    'advisor.summary': ['build_summary', 'unredact', 'redact_text'],
    'advisor.assistant': ['search_docs', 'build_chat_messages'],
}
MODULES = ['app', 'report', 'advisor', 'advisor.assistant', 'advisor.summary', 'common.node_status', 'common.pod_audit',
           'common.resources', 'common.scheduler', 'pricing', 'pricing.fetchers', 'pricing.snapshot',
           'synthetic.client', 'synthetic.export', 'synthetic.model', 'utils.extractors', 'utils.mappers']
# The API fields the extractor reads: Python attribute -> JSON name.
FIELDS = {
    'metadata': 'metadata', 'spec': 'spec', 'status': 'status', 'name': 'name', 'namespace': 'namespace',
    'labels': 'labels', 'annotations': 'annotations', 'owner_references': 'ownerReferences', 'kind': 'kind',
    'controller': 'controller', 'node_name': 'nodeName', 'node_selector': 'nodeSelector', 'tolerations': 'tolerations',
    'affinity': 'affinity', 'node_affinity': 'nodeAffinity', 'pod_affinity': 'podAffinity',
    'pod_anti_affinity': 'podAntiAffinity', 'topology_spread_constraints': 'topologySpreadConstraints',
    'required_during_scheduling_ignored_during_execution': 'requiredDuringSchedulingIgnoredDuringExecution',
    'node_selector_terms': 'nodeSelectorTerms', 'match_expressions': 'matchExpressions', 'match_fields': 'matchFields',
    'match_labels': 'matchLabels', 'label_selector': 'labelSelector', 'namespaces': 'namespaces',
    'namespace_selector': 'namespaceSelector', 'topology_key': 'topologyKey', 'max_skew': 'maxSkew',
    'min_domains': 'minDomains', 'match_label_keys': 'matchLabelKeys', 'when_unsatisfiable': 'whenUnsatisfiable',
    'node_affinity_policy': 'nodeAffinityPolicy', 'node_taints_policy': 'nodeTaintsPolicy',
    'scheduling_gates': 'schedulingGates', 'containers': 'containers', 'init_containers': 'initContainers',
    'restart_policy': 'restartPolicy', 'resources': 'resources', 'requests': 'requests', 'limits': 'limits',
    'key': 'key', 'operator': 'operator', 'value': 'value', 'values': 'values', 'effect': 'effect', 'type': 'type',
    'phase': 'phase', 'qos_class': 'qosClass', 'allocatable': 'allocatable', 'conditions': 'conditions',
    'unschedulable': 'unschedulable', 'taints': 'taints', 'provider_id': 'providerID', 'selector': 'selector',
    'disruptions_allowed': 'disruptionsAllowed',
}

# A bigger case comes from a test on a whole synthetic cluster. demo-answers.json.gz covers those.
MAX_CASE = 40_000
# Tests over the synthetic clusters extract thousands of alike pods.
MAX_CASES = 250
cases: dict = {}
seen: set = set()
skipped: dict = {}
depth = 0


def camel(name: str) -> str:
    head, *rest = name.split('_')
    return head + ''.join(p.capitalize() for p in rest)


class Unserializable(Exception):
    pass


def plain(value):
    """DTOs as objects with camelCase keys, everything else as JSON."""
    if isinstance(value, NonCallableMock):
        raise Unserializable()
    if isinstance(value, tuple) and hasattr(value, '_fields'):
        return {camel(k): plain(v) for k, v in value._asdict().items()}
    if isinstance(value, dict):
        if not all(k is None or isinstance(k, str) for k in value):
            raise Unserializable()
        return {('null' if k is None else k): plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if isinstance(value, float) and not math.isfinite(value):
        raise Unserializable()
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    raise Unserializable()


def raw(obj):
    """A mocked or real API object as the JSON the API server would send."""
    if isinstance(obj, NonCallableMock):
        out = {}
        for attr, name in FIELDS.items():
            if attr in obj.__dict__ or attr in obj._mock_children:
                value = raw(getattr(obj, attr))
                if value is not None:
                    out[name] = value
        return out
    if hasattr(obj, 'attribute_map'):
        from kubernetes.client import ApiClient
        return ApiClient().sanitize_for_serialization(obj)
    if isinstance(obj, dict):
        return {k: raw(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [raw(v) for v in obj]
    return obj


def record(name: str, args: list, result=None, error=None) -> None:
    case = {'args': args, **({'error': error} if error is not None else {'result': result})}
    key = name + json.dumps(case, sort_keys=True)
    if key not in seen and len(key) <= MAX_CASE and len(cases.get(name, [])) < MAX_CASES:
        seen.add(key)
        cases.setdefault(name, []).append(case)


def freeze(value):
    return list(value) if hasattr(value, '__next__') and not isinstance(value, NonCallableMock) else value


def recording(name: str, func, serialize=plain, method=False):
    @functools.wraps(func)
    def wrapper(*args, **kwargs):
        global depth
        if depth:
            return func(*args, **kwargs)
        args = tuple(freeze(a) for a in args)
        kwargs = {k: freeze(v) for k, v in kwargs.items()}
        try:
            bound = inspect.signature(func).bind(*args, **kwargs)
            bound.apply_defaults()
            values = list(bound.arguments.values())
            saved = [serialize(copy.deepcopy(v) if isinstance(v, (dict, list)) else v)
                     for v in (values[1:] if method else values)]
        except (Unserializable, TypeError):
            saved = None
            skipped[name] = skipped.get(name, 0) + 1
        depth += 1
        try:
            result = func(*args, **kwargs)
        except Exception as ex:
            if saved is not None:
                record(name, saved, error=str(ex))
            raise
        finally:
            depth -= 1
        if saved is not None:
            try:
                record(name, saved, plain(result))
            except Unserializable:
                skipped[name] = skipped.get(name, 0) + 1
        return result
    return wrapper


def pytest_configure(config):
    modules = {m: importlib.import_module(f'k8sfoam.src.{m}') for m in MODULES + list(RECORDED)}
    for module, names in RECORDED.items():
        for name in names:
            original = getattr(modules[module], name)
            wrapped = recording(name, original)
            for m in modules.values():
                if getattr(m, name, None) is original:
                    setattr(m, name, wrapped)
    from k8sfoam.src.utils.extractors import ResourcesExtractor
    for name in ('extract_pod_requested_resources', 'extract_node_resources', 'extract_disruption_budget'):
        setattr(ResourcesExtractor, name, recording(name, getattr(ResourcesExtractor, name), raw, method=True))
    from k8sfoam.src.utils.mappers import FoamTreeMapper
    init = FoamTreeMapper.__init__

    def remember(self, node_resources, pod_resources, prices=None):
        nodes, pods = list(node_resources), list(pod_resources)
        self.spec_args = (nodes, pods) if prices is None else None
        init(self, nodes, pods, prices)
    FoamTreeMapper.__init__ = remember
    for name in ('combined', 'available_resources'):
        setattr(FoamTreeMapper, name, recording_mapper(name, getattr(FoamTreeMapper, name)))


def recording_mapper(name: str, func):
    @functools.wraps(func)
    def wrapper(self):
        global depth
        depth += 1
        try:
            result = func(self)
        finally:
            depth -= 1
        if depth == 0 and self.spec_args is not None:
            try:
                record(name, [plain(a) for a in self.spec_args], plain(result))
            except Unserializable:
                skipped[name] = skipped.get(name, 0) + 1
        return result
    return wrapper


def write(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(value, separators=(',', ':'), ensure_ascii=False)
    if path.suffix == '.gz':
        # mtime=0: the same data gives the same bytes.
        path.write_bytes(gzip.compress(text.encode(), mtime=0))
    else:
        path.write_text(text + '\n', encoding='utf-8')


def export_clusters() -> None:
    """The synthetic clusters as API objects, and every endpoint's answer for them."""
    from kubernetes.client import ApiClient
    from k8sfoam.src.synthetic import export
    from k8sfoam.src.synthetic.client import SyntheticCluster
    from k8sfoam.src.synthetic.scenarios import build_all
    from k8sfoam.src.pricing import PriceBook
    from k8sfoam.src.advisor.summary import build_summary
    from k8sfoam.src.common import scheduler as s
    from k8sfoam.src.utils.mappers import FoamTreeMapper
    sanitize = ApiClient().sanitize_for_serialization
    clusters, answers, prices = [], {}, PriceBook(live=False)
    for model in build_all():
        cluster = SyntheticCluster(model)
        nodes, pods, pdbs = cluster.get_node_resources(), cluster.get_pod_resources(), cluster.get_disruption_budgets()
        clusters.append({'context': model.context, 'nodes': sanitize(model.nodes), 'pods': sanitize(model.pods),
                         'pdbs': sanitize(model.disruption_budgets()), 'usage': cluster.get_usage()})
        combined = FoamTreeMapper(iter(nodes), pods, prices).combined()
        pending, consolidation = s.simulate_pending(nodes, pods), s.simulate_consolidation(nodes, pods, pdbs)
        workloads = sorted({(p.namespace, p.owner_kind, p.owner_name) for p in pods
                            if p.owner_kind and p.owner_name and p.owner_kind not in s.DRAIN_SKIPPED_OWNERS})
        answers[model.context] = {
            'combined': combined, 'pending': pending, 'consolidation': consolidation,
            'drain': {n.name: s.simulate_drain(n.name, nodes, pods, pdbs) for n in nodes[:12]},
            'fit': [{'spec': p['spec'], 'result': s.simulate_fit(export.parse_pod_spec(p['spec']), nodes, pods)}
                    for p in export.FIT_PRESETS],
            'replicas': [{'workload': list(w), 'result': s.simulate_replicas(*w, 20, nodes, pods)}
                         for w in workloads[:12]],
            'summary': [{'redact': r, 'mentioned': m, 'scope': sc, 'result': plain(
                build_summary(combined, r, pending, consolidation, m, sc))}
                for r in (True, False)
                for m, sc in (('', None), (f'Why is {nodes[0].name} full? And {workloads[0][0]}, {workloads[1][2]}?', None),
                              ('', [f'{p.namespace}/{p.name}' for p in pods[:25]]))],
        }
    write(DATA / 'demo-clusters.json.gz', clusters)
    write(SPEC / 'demo-answers.json.gz', answers)


def export_data() -> None:
    from k8sfoam.src import advisor, pricing
    from k8sfoam.src.advisor import assistant
    from k8sfoam.src.pricing import fetchers
    from k8sfoam.src.synthetic import export
    pages = [(path.stem, [plain(s) for s in assistant._sections(
        path.read_text(encoding='utf-8'), path.stem.replace('-', ' ').capitalize())])
        for path in sorted(assistant.DOCS_DIRS[1].glob('*.md'))]
    write(SPEC / 'docs.json.gz', [s for _, sections in pages for s in sections])
    write(DATA / 'data.json', {
        'version': importlib.import_module('k8sfoam.src.app').get_version(),
        'systemPrompt': advisor.SYSTEM_PROMPT, 'responseSchema': advisor.RESPONSE_SCHEMA,
        'assistantPrompt': assistant.ASSISTANT_PROMPT, 'stopwords': sorted(assistant.STOPWORDS),
        'docs': [s for stem, sections in pages if stem not in SERVER_DOCS for s in sections],
        'fitPresets': [{'id': p['id'], 'label': p['label'], 'form': export.preset_form(p['spec'])}
                       for p in export.FIT_PRESETS],
        'gcp': {'gibPerVcpu': fetchers.GCP_GIB_PER_VCPU, 'sharedCore': fetchers.GCP_SHARED_CORE,
                'gpuTypes': fetchers.GCP_GPU_TYPES}})
    shutil.copy(pricing.SNAPSHOT, DATA / 'prices.json.gz')


def pytest_sessionfinish(session, exitstatus):
    global depth
    if exitstatus != 0:
        return
    depth = 1  # nothing below is a test case
    for out in (SPEC, DATA):
        if out.exists():
            shutil.rmtree(out)
    write(SPEC / 'cases.json.gz', dict(sorted(cases.items())))
    export_clusters()
    export_data()
    print('\nrecorded:', {k: len(v) for k, v in sorted(cases.items())})
    print('not serializable:', skipped)
