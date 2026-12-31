"""Zero-cost frozen extraction planning and confirmed Pending-only execution.

Preview never sends a model request. Run accepts only a signed frozen plan and
only the two explicitly registered model IDs; a missing route is never replaced
by a fallback. Model calls are made solely through the injected transport.
"""
from collections import Counter, defaultdict
from copy import deepcopy
from decimal import Decimal, InvalidOperation, ROUND_CEILING
import json
import math
from pathlib import Path
import re
import subprocess
import time
import unicodedata
from uuid import uuid4

from . import extractor
from .experiment import gateway
from .vault import ServiceError, atomic_json, digest, encode, now, require, state_read, state_write

ROUTES = {
    'simple': dict(id='deepseek/deepseek-flash', settings={'reasoning_effort': 'high'},
                   max_output_tokens=16384, response_format={'type': 'json_object'}),
    'complex': dict(id='deepseek/deepseek-v4-pro', settings={'reasoning_effort': 'low'},
                    max_output_tokens=4096, response_format={'type': 'json_object'}),
    'hardest': dict(id='google/models/gemini-4-neon', settings={'reasoning_effort': 'low'},
                    max_output_tokens=4096, response_format={'type': 'json_object'}),
}
CLIP_CHARS = 2400
MAX_MESSAGES = 24
MAX_CHARS = 30000
SIMPLE_CHARS = 12000
HARDEST_CHARS = 24000
HARDEST_MESSAGES = 20
PROMPT = extractor.PROMPT
DEFAULT_LIBRARY_ROOT = Path(__file__).resolve().parent.parent
# 提炼 JSON 的 4 个纯展示字段：提示词随 extractor.PROMPT 下发，extractor.evaluate 统一做
# 白名单归一/确定性回退，write_pending.mjs 再写入记忆条目顶层（不增加模型调用次数）。
DISPLAY_FIELDS = extractor.DISPLAY_FIELDS
_ALLOWED_PROVIDERS = ('dsh', 'antigravity', 'codex', 'chatgpt_official', 'chatgpt_incremental')
ROUTE_MODES = ('two_tier', 'three_tier', 'all_simple')
_CONFIG_ROUTE_MODES = ('two_tier', 'three_tier')
_ALLOWED_ROUTE_TIERS = frozenset(ROUTES)
_ALLOWED_ROUTE_FIELDS = frozenset(('id', 'reasoning_effort', 'max_output_tokens'))
_ALLOWED_EFFORTS = frozenset(('none', 'low', 'medium', 'high', 'xhigh', 'max'))
_MODEL_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$')


def _active_tiers(route_mode):
    if route_mode == 'all_simple':
        return ('simple',)
    if route_mode == 'three_tier':
        return ('simple', 'complex', 'hardest')
    return ('simple', 'complex')


def effective_routes(config_routes=None):
    """Build validated route specs from built-in defaults and optional config overrides."""
    resolved = deepcopy(ROUTES)
    if config_routes is None:
        return resolved
    require(isinstance(config_routes, dict), 'CONFIG_INVALID', 'extract_routes 必须为对象')
    if 'mode' in config_routes:
        mode = config_routes['mode']
        require(isinstance(mode, str) and mode in _CONFIG_ROUTE_MODES,
                'CONFIG_INVALID', 'extract_routes.mode 仅允许 two_tier 或 three_tier')
    for tier, override in config_routes.items():
        if tier == 'mode':
            continue
        require(tier in _ALLOWED_ROUTE_TIERS, 'CONFIG_INVALID', f'extract_routes 包含未知档位：{tier}')
        require(isinstance(override, dict) and override, 'CONFIG_INVALID', f'extract_routes.{tier} 必须为非空对象')
        require(set(override) <= _ALLOWED_ROUTE_FIELDS, 'CONFIG_INVALID', f'extract_routes.{tier} 包含未知字段')
        spec = resolved[tier]
        if 'id' in override:
            model_id = override['id']
            require(isinstance(model_id, str) and bool(_MODEL_ID_RE.fullmatch(model_id)),
                    'CONFIG_INVALID', f'extract_routes.{tier}.id 无效')
            spec['id'] = model_id
        if 'reasoning_effort' in override:
            effort = override['reasoning_effort']
            require(isinstance(effort, str) and effort in _ALLOWED_EFFORTS,
                    'CONFIG_INVALID', f'extract_routes.{tier}.reasoning_effort 无效')
            spec['settings'] = {**spec['settings'], 'reasoning_effort': effort}
        if 'max_output_tokens' in override:
            max_tok = override['max_output_tokens']
            require(type(max_tok) is int and 256 <= max_tok <= 65536,
                    'CONFIG_INVALID', f'extract_routes.{tier}.max_output_tokens 必须为 256..65536 整数')
            spec['max_output_tokens'] = max_tok
    return resolved


def configured_route_mode(config_routes=None):
    effective_routes(config_routes)
    if isinstance(config_routes, dict) and 'mode' in config_routes:
        return config_routes['mode']
    return 'two_tier'


def _config_routes(service):
    try:
        data = json.loads(service.config.read_bytes())
    except (OSError, ValueError) as exc:
        raise ServiceError('CONFIG_INVALID', '授权配置缺失、不可读或无效') from exc
    return effective_routes(data.get('extract_routes') if isinstance(data, dict) else None)


def configured_route_mode_for_service(service):
    try:
        data = json.loads(service.config.read_bytes())
    except (OSError, ValueError) as exc:
        raise ServiceError('CONFIG_INVALID', '授权配置缺失、不可读或无效') from exc
    return configured_route_mode(data.get('extract_routes') if isinstance(data, dict) else None)


def _money(value):
    return float(Decimal(str(value)).quantize(Decimal('0.000001')))


def _catalog(catalog=None):
    if catalog is None:
        raw, _ = gateway('/models')
        catalog = raw
    require(isinstance(catalog, dict) and isinstance(catalog.get('data'), list), 'MODEL_CATALOG', '网关模型目录无效')
    return catalog


def resolve_routes(catalog=None, *, checked_at=None, route_mode='two_tier', routes=None):
    require(route_mode in ROUTE_MODES, 'INVALID_ARGUMENT', f"route-mode 仅允许 {', '.join(ROUTE_MODES)}")
    route_table = effective_routes(None) if routes is None else routes
    catalog = _catalog(catalog)
    models = {row.get('id'): row for row in catalog['data'] if isinstance(row, dict)}
    active = _active_tiers(route_mode)
    resolved = {}
    for tier in active:
        spec = route_table[tier]
        row = models.get(spec['id'])
        require(row is not None, 'MODEL_UNAVAILABLE', f"网关未注册精确模型 {spec['id']}，已阻断该路由")
        pricing = row.get('pricing')
        require(isinstance(pricing, dict), 'MODEL_UNAVAILABLE', f"模型 {spec['id']} 没有公开价格，已阻断该路由")
        try:
            prompt, completion = Decimal(pricing['prompt']), Decimal(pricing['completion'])
        except (KeyError, InvalidOperation, TypeError) as exc:
            raise ServiceError('MODEL_UNAVAILABLE', f"模型 {spec['id']} 的价格不完整") from exc
        require(prompt.is_finite() and completion.is_finite() and prompt >= 0 and completion > 0,
                'MODEL_UNAVAILABLE', f"模型 {spec['id']} 价格无效")
        levels = [x.get('effort') for x in row.get('supported_reasoning_levels') or [] if isinstance(x, dict)]
        required_effort = spec['settings']['reasoning_effort']
        require(required_effort in levels, 'MODEL_UNAVAILABLE', f"模型 {spec['id']} 不支持 reasoning_effort={required_effort}")
        resolved[tier] = dict(spec, display_name=row.get('display_name'), owned_by=row.get('owned_by'),
                              pricing=pricing, reasoning_levels=row.get('reasoning_levels'),
                              prompt_price_usd_per_token=str(prompt),
                              completion_price_usd_per_token=str(completion))
    hardest_spec = route_table['hardest']
    hardest_status = dict(
        id=hardest_spec['id'],
        enabled=('hardest' in active),
        registered_in_gateway=(hardest_spec['id'] in models),
        reason=('已显式启用 three_tier 最难档' if 'hardest' in active
                else ('当前路由模式未启用 hardest 档；网关未注册该精确模型'
                      if hardest_spec['id'] not in models
                      else '当前路由模式未启用 hardest 档（仅 --route-mode three_tier 显式启用）')),
    )
    resolved['hardest_status'] = hardest_status
    absent = 'deepseek/deepseek-v4.1-flash'
    if absent not in models:
        resolved['missing_unqualified_variant'] = dict(
            id=absent, blocked=True, reason='网关未注册该精确 ID；没有猜名或静默替换')
    return dict(source='GET http://127.0.0.1:3425/v1/models', checked_at=checked_at or now(),
                route_mode=route_mode, hardest_status=hardest_status, routes=resolved)


def _prices(evidence):
    routes = evidence['routes']
    return {tier: (Decimal(routes[tier]['prompt_price_usd_per_token']),
                    Decimal(routes[tier]['completion_price_usd_per_token']))
            for tier in ROUTES if tier in routes and isinstance(routes[tier], dict) and 'prompt_price_usd_per_token' in routes[tier]}


def _normalize(text):
    return ''.join(ch for ch in unicodedata.normalize('NFKC', text).lower() if ch.isalnum())


def _strings(value, depth=0):
    if depth > 6:
        return
    if isinstance(value, str):
        if len(value) < 12:
            return
        stripped = value.strip()
        if stripped[:1] in ('{', '[', '"'):
            try:
                parsed = json.loads(value)
            except (ValueError, TypeError):
                parsed = None
            if isinstance(parsed, (dict, list, str)):
                yield from _strings(parsed, depth + 1)
                return
        yield value
    elif isinstance(value, dict):
        for key, child in value.items():
            if isinstance(key, str) and key.lower() in ('summary', 'content', 'claim', 'text', 'quote', 'title'):
                yield from _strings(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            yield from _strings(child, depth + 1)


class MemoryIndex:
    """Read-only anchor/hash/normalized-text comparison index."""
    def __init__(self, paths):
        self.paths = []
        self.anchors = defaultdict(list)       # lowercase session id -> [(entry id, first, last, 'seq'|'position')]
        self.explicit_hashes = defaultdict(set)
        self.node_keys = defaultdict(set)
        self.texts = []
        self.ids = defaultdict(set)
        for raw in paths or []:
            path = Path(raw)
            if not path.exists():
                self.paths.append(dict(path=str(path), exists=False, entries=0))
                continue
            data = json.loads(path.read_bytes())
            entries = data.get('entries') if isinstance(data, dict) else None
            require(isinstance(entries, list), 'MEMORY_INVALID', f'已有记忆库格式无效：{path}')
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                mid = str(entry.get('id') or 'unknown')
                source = entry.get('source') if isinstance(entry.get('source'), dict) else {}
                cid = source.get('sessionId') or source.get('conversationId') or source.get('conversation_id')
                if isinstance(cid, str) and cid:
                    cid = cid.lower()
                    seq = source.get('seq')
                    if type(seq) is int:
                        self.anchors[cid].append((mid, seq, seq, 'seq'))
                    ref = source.get('ref')
                    if isinstance(ref, str):
                        match = re.search(r'/(\d+)-(\d+)$', ref)
                        if match and int(match[1]) <= int(match[2]):
                            self.anchors[cid].append((mid, int(match[1]), int(match[2]), 'source_ref'))
                for obj in (entry, source):
                    for key in ('content_hash', 'contentHash'):
                        value = obj.get(key)
                        if isinstance(value, str) and value:
                            self.explicit_hashes[value].add(mid)
                    for key in ('node_key', 'nodeKey'):
                        value = obj.get(key)
                        if isinstance(value, str) and value:
                            self.node_keys[value].add(mid)
                for text in _strings(entry.get('content')):
                    normalized = _normalize(text)
                    if len(normalized) >= 12:
                        self.texts.append((normalized, mid))
                self.ids[mid].update({mid})
            self.paths.append(dict(path=str(path), exists=True, entries=len(entries)))

    def match_window(self, cid, rows):
        cidl = cid.lower()
        ranges = [a for a in self.anchors.get(cidl, []) if any(a[1] <= r['main_seq'] <= a[2] for r in rows)]
        if ranges:
            return dict(reason='source_anchor', memory_ids=sorted({a[0] for a in ranges}),
                        basis=f'sessionId 与 seq/source_ref {ranges[0][1]}-{ranges[0][2]} 命中')
        for row in rows:
            h = row.get('content_hash')
            if h in self.explicit_hashes:
                return dict(reason='content_hash', memory_ids=sorted(self.explicit_hashes[h]), basis='既有 content_hash 相同')
            if row.get('node_key') in self.node_keys:
                return dict(reason='node_key', memory_ids=sorted(self.node_keys[row['node_key']]), basis='既有 node_key 相同')
        for row in rows:
            normalized = _normalize(str(row.get('content') or ''))
            if len(normalized) < 12:
                continue
            for existing, mid in self.texts:
                if normalized == existing:
                    return dict(reason='normalized_text_exact', memory_ids=[mid], basis='规范化文本完全一致')
                shorter, longer = (normalized, existing) if len(normalized) <= len(existing) else (existing, normalized)
                if len(shorter) >= 48 and shorter in longer:
                    return dict(reason='normalized_text_suspected', memory_ids=[mid], basis='规范化文本包含关系（疑似重复）')
        return None


def _watermarks(service, scopes=None):
    path = service.vault.root / 'extract-watermarks.json'
    if path.exists():
        state = state_read(path, '提炼水位线')
        require(isinstance(state, dict) and state.get('version') == 1
                and isinstance(state.get('entries'), dict) and isinstance(state.get('baseline_keys'), list),
                'STATE_INVALID', '提炼水位线格式异常')
        return state
    state = dict(version=1, baseline_keys=sorted(scopes or []), baseline_initialized_at=now(),
                 baseline_initialized_by='extract-sync preview', entries={})
    state_write(path, state)
    return state


def _checkpoint(db, binding):
    row = db.execute('''SELECT c.sha256 FROM checkpoint_states s JOIN checkpoints c
                        ON c.binding=s.binding AND c.sha256=s.sha256 WHERE s.binding=?''', (binding,)).fetchone()
    return row[0] if row else None


def _rows(db, binding, cid, after=-1):
    return [dict(row) for row in db.execute('''SELECT * FROM revisions WHERE binding=? AND conversation_id=?
               AND is_head=1 AND role IN ('human','assistant') AND content IS NOT NULL
               AND length(content)>0 AND main_seq IS NOT NULL AND main_seq>? ORDER BY main_seq,node_key''', (binding, cid, after))]


def _chunks(rows):
    chunk, size = [], 0
    for row in rows:
        length = len(str(row['content']))
        if chunk and (len(chunk) >= MAX_MESSAGES or size + length > MAX_CHARS):
            yield chunk
            chunk, size = [], 0
        chunk.append(row)
        size += length
    if chunk:
        yield chunk


def _complexity(rows, *, route_mode='two_tier'):
    """Tier routing: message counts alone never escalate.

    Only a single window above the character threshold, a long-report/repost
    clue, or evidence spanning multiple projects requires the complex route.
    Only explicit three_tier mode may promote extreme multi-turn/high-density
    windows to the hardest route (used sparingly).
    """
    flags = []
    chars = sum(len(str(r['content'])) for r in rows)
    msg_count = len(rows)
    if chars > SIMPLE_CHARS:
        flags.append('more_than_12000_chars')
    clues = set()
    has_report = False
    for row in rows:
        content = str(row['content'])
        clues.update(x.lower() for x in re.findall(r'\bproject-[a-z0-9][a-z0-9_-]*', content, re.I))
        if re.search(r'(?i)转贴|转帖|原始报告|全文如下|```(?:markdown|text)', content) or (
                len(content) >= 6000 and len(re.findall(r'^#{1,6}\s+\S', content, re.M)) >= 2):
            has_report = True
            flags.append('long_report_or_repost')
    has_multi_project = len(clues) > 1
    if has_multi_project:
        flags.append('multiple_projects')
    if route_mode == 'three_tier':
        hardest_flags = []
        if chars >= HARDEST_CHARS and msg_count >= HARDEST_MESSAGES:
            hardest_flags.append('dense_long_multi_turn')
        if chars >= HARDEST_CHARS and (has_report or has_multi_project):
            hardest_flags.append('extreme_chars_with_cross_project_or_report')
        if msg_count >= HARDEST_MESSAGES and has_report and has_multi_project:
            hardest_flags.append('multi_turn_dense_cross_review')
        if hardest_flags:
            return ('hardest', sorted(set(flags + hardest_flags)))
    return ('complex', sorted(set(flags))) if flags else ('simple', ['short_single_project'])


def _preview_window(service, db, rule, origin, chunk, route_mode='two_tier'):
    positions = [r['main_seq'] for r in chunk]
    messages = []
    anchors = []
    for row in chunk:
        tag = f'm{len(messages) + 1}'
        text, abbrev = extractor.clip(extractor.scrub(row['content']), CLIP_CHARS)
        ref = json.loads(row['source_reference'])
        scope = dict(provider=rule['provider'], source_id=rule['source_id'], conversation_id=rule['conversation_id'])
        messages.append(dict(tag=tag, role=row['role'], time=row['timestamp'], content=text, excerpted=abbrev))
        anchors.append(dict(scope, tag=tag, ordinal=row['main_seq'], seq=row['seq'], timestamp=row['timestamp'],
                            node_key=row['node_key'], role=row['role'], revision=row['revision'], source=ref,
                            content_hash=row['content_hash'], source_sha256=ref['sha256']))
    payload = dict(messages=messages)
    complexity_tier, flags = _complexity(chunk, route_mode=route_mode)
    tier = 'simple' if route_mode == 'all_simple' else complexity_tier
    return dict(id='pending-window-id', kind='memory', provider=rule['provider'], source_id=rule['source_id'],
                conversation_id=rule['conversation_id'], binding=rule['binding'], project_id=rule['project_id'],
                origin=origin, start_seq=min(positions), end_seq=max(positions), positions=positions,
                messages=[{k: a[k] for k in ('ordinal', 'seq', 'node_key', 'revision', 'content_hash')} for a in anchors],
                payload_sha256=digest(encode(payload)), tier=tier, complexity_tier=complexity_tier, routing_flags=flags,
                message_count=len(chunk), char_count=sum(len(str(r['content'])) for r in chunk),
                source_sha256=_checkpoint(db, rule['binding']), tokens={}, cost_usd={}), payload


def _estimate(payload, tier, prices, route_table=None):
    # Transparent planning estimate, not a tokenizer measurement: threshold
    # language is UTF-8 heavy, so reserve 0.55 tokens per encoded byte.
    specs = ROUTES if route_table is None else route_table
    size = len(encode(payload).encode('utf-8')) + len(PROMPT.encode('utf-8'))
    input_tokens = 128 + round(size * 0.55)
    output_tokens = specs[tier]['max_output_tokens']
    prompt, completion = prices[tier]
    cost = Decimal(input_tokens) * prompt + Decimal(output_tokens) * completion
    return dict(input_tokens=input_tokens, output_tokens=output_tokens, total_tokens=input_tokens + output_tokens,
                input_bytes=size, cost_usd=_money(cost), pricing_basis='网关 /v1/models 公开单价；无缓存命中假设',
                token_basis='输入=128+round(0.55×系统提示与冻结窗口UTF8字节)；输出=单窗 max_tokens 上限；非Tokenizer实测')


def _public_window(window, estimate, evidence):
    result = {k: window[k] for k in ('id', 'provider', 'source_id', 'conversation_id', 'origin',
                                     'start_seq', 'end_seq', 'positions', 'message_count', 'char_count',
                                     'tier', 'complexity_tier', 'routing_flags', 'payload_sha256', 'source_sha256')}
    route = evidence['routes'][window['tier']]
    result['model_id'] = route['id']
    result['request_settings'] = {**route['settings'], 'response_format': route['response_format'],
                                  'max_tokens': route['max_output_tokens']}
    result.update(estimate, estimated_input_tokens=estimate['input_tokens'],
                  estimated_output_tokens=estimate['output_tokens'], estimated_usd=estimate['cost_usd'])
    return result


def _recovery_chunks(rows):
    """Split at the most balanced valid dialogue boundary, recursively."""
    if len(rows) <= 8 and sum(len(r['content']) for r in rows) <= 6000:
        return [rows]
    roles = {'human', 'assistant'}
    for boundary in sorted(range(2, len(rows)-1), key=lambda i: (abs(2*i-len(rows)), i)):
        left, right = rows[:boundary], rows[boundary:]
        if {r['role'] for r in left} == {r['role'] for r in right} == roles:
            return _recovery_chunks(left) + _recovery_chunks(right)
    return [rows]


def build_plan(service, *, catalog=None, memory_paths=None, gateway_checked_at=None, providers=None,
               route_mode='two_tier', recovery_plan=None, split_windows=(), scanned_scope=None):
    """Freeze a preview after incremental scan. Caller has already scanned."""
    require(route_mode in ROUTE_MODES, 'INVALID_ARGUMENT', f"route-mode 仅允许 {', '.join(ROUTE_MODES)}")
    require((recovery_plan is not None and route_mode == 'all_simple') or not (recovery_plan or split_windows),
            'INVALID_ARGUMENT', '定向恢复仅支持 all_simple')
    route_table = _config_routes(service)
    evidence = resolve_routes(catalog, checked_at=gateway_checked_at, route_mode=route_mode, routes=route_table)
    prices = _prices(evidence)
    memory = MemoryIndex(memory_paths or [])
    config_sha256 = digest(service.config.read_bytes())
    if scanned_scope is None:
        access, _ = service._access()
        discovery_report = service._access_reports
    else:
        access, discovery_report, scanned_sha256 = scanned_scope
        require(config_sha256 == scanned_sha256, 'CONFIG_INVALID', '授权配置在扫描预估期间发生变动')
        access = type(access)(access.rules, service.vault.policy(), service.project)
    rules = access.select()
    scoped, duplicates = {}, Counter()
    for rule in rules:
        if rule['provider'] == 'dot':
            continue
        key = (rule['provider'], rule['conversation_id'])
        if key in scoped:
            duplicates[rule['provider']] += 1
            continue
        scoped[key] = rule
    scope_keys = [f'{p}:{c}' for p, c in scoped]
    if providers is not None:
        require(isinstance(providers, (list, tuple)) and all(isinstance(p, str) and p in _ALLOWED_PROVIDERS for p in providers),
                'INVALID_ARGUMENT', '预览来源选择仅允许 DSH、Antigravity、Codex 与显式 ChatGPT 权威来源')
        selected = set(providers)
        scoped = {key: rule for key, rule in scoped.items() if rule['provider'] in selected}
    with service.vault.lock():
        watermarks = _watermarks(service, scope_keys)
    baseline, entries = set(watermarks['baseline_keys']), watermarks['entries']
    recovery = defaultdict(list)
    split_ids = set(split_windows)
    if recovery_plan is not None:
        # The sealed source plan supplies eligible positions, even when a live
        # source was re-scanned or a recovery snapshot uses a different binding.
        original = _load_plan(service, recovery_plan, check_config=False)
        require(split_ids <= {w['id'] for w in original['windows']}, 'INVALID_ARGUMENT', '拆分窗口不属于原计划')
        for old in original['windows']:
            key = f"{old['provider']}:{old['conversation_id']}"
            mark = entries.get(key, {}).get('last_extracted_seq', -1)
            if old['end_seq'] > mark:
                recovery[(old['provider'], old['conversation_id'])].append(old)
        require(recovery.keys() <= scoped.keys(), 'STALE_PLAN', '原未完成会话不在当前授权范围')
        scoped = {key: scoped[key] for key in recovery}
    windows, skipped, counted = [], [], Counter()
    by_provider = Counter(rule['provider'] for rule in scoped.values())
    with service.vault.open() as db:
        for rule in scoped.values():
            provider, cid = rule['provider'], rule['conversation_id']
            key = f'{provider}:{cid}'
            trajectory = entries.get(key)
            last = trajectory['last_extracted_seq'] if isinstance(trajectory, dict) else -1
            fresh = _rows(db, rule['binding'], cid, last)
            if not fresh:
                counted['no_new_messages'] += 1
                continue
            if trajectory:
                origin = 'incremental_activity'
            elif key in baseline:
                origin = 'history_baseline'
            else:
                origin = 'new_conversation'
            parents = {}
            restored_by_start = {}
            if recovery_plan is not None:
                current = {r['main_seq']: r for r in fresh}
                candidates = []
                for old in recovery[(provider,cid)]:
                    wanted = [p for p in old['positions'] if p > last]
                    require(set(wanted) <= current.keys(), 'STALE_PLAN', '原未完成位置已改变或失去资格')
                    chunk = [current[p] for p in wanted]
                    saved = {r['ordinal']: r for r in old['message_fingerprints']}
                    identity_fields = ('seq', 'node_key', 'content_hash') if provider != 'antigravity' else ('seq', 'node_key')
                    require(all(all(r[k] == saved[r['main_seq']][k] for k in identity_fields)
                                for r in chunk), 'STALE_PLAN', '原未完成位置的正文或节点已改变')
                    restored = [r['main_seq'] for r in chunk if r['main_seq'] in saved
                                and r['content_hash'] != saved[r['main_seq']]['content_hash']]
                    for part in (_recovery_chunks(chunk) if old['id'] in split_ids else [chunk]):
                        require({r['role'] for r in part} == {'human', 'assistant'}, 'STALE_PLAN', '恢复窗口缺少人机正文')
                        parents[part[0]['main_seq']] = old['id']
                        if restored:
                            restored_by_start[part[0]['main_seq']] = restored
                        candidates.append(part)
            else:
                candidates = [chunk for chunk in _chunks(fresh)
                              if len(chunk) >= 2 and {r['role'] for r in chunk} == {'human', 'assistant'}]
            if not candidates:
                counted['no_reviewable_human_assistant_window'] += 1
                continue
            counted['conversations_with_candidate_windows'] += 1
            for chunk in candidates:
                try:
                    window, payload = _preview_window(service, db, rule, origin, chunk, route_mode=route_mode)
                except (ValueError, ServiceError):
                    if recovery_plan is not None:
                        raise
                    counted['outbound_redaction_or_scope_skipped'] += 1
                    continue
                if recovery_plan is not None:
                    window['recovery_parent'] = parents[chunk[0]['main_seq']]
                    window['recovery_full_content_positions'] = restored_by_start.get(chunk[0]['main_seq'], [])
                    if provider=='antigravity':
                        window['allow_antigravity_line_order'] = True
                hit = memory.match_window(cid, chunk) if recovery_plan is None else None
                if hit:
                    counted['dedupe_skipped_windows'] += 1
                    skipped.append(dict(provider=provider, source_id=rule['source_id'], conversation_id=cid,
                                        start_seq=window['start_seq'], end_seq=window['end_seq'],
                                        origin=origin, message_count=window['message_count'], **hit))
                    continue
                windows.append((window, payload))
    plan_id = 'plan-' + uuid4().hex
    kept = []
    totals = defaultdict(int, windows=0, input_tokens=0, output_tokens=0, total_tokens=0)
    tiers = {tier: Counter(windows=0, input_tokens=0, output_tokens=0, total_tokens=0) for tier in ROUTES}
    spent = Decimal(0)
    for index, (window, payload) in enumerate(windows, 1):
        window['id'] = f'w-{index:05d}'
        estimate = _estimate(payload, window['tier'], prices, route_table)
        window['estimate'] = estimate
        window.update(_public_window(window, estimate, evidence))
        window['message_fingerprints'] = window['messages']
        del window['messages']
        kept.append(window)
        totals['windows'] += 1
        totals['input_tokens'] += estimate['input_tokens']
        totals['output_tokens'] += estimate['output_tokens']
        totals['total_tokens'] += estimate['total_tokens']
        tiers[window['tier']]['windows'] += 1
        tiers[window['tier']]['input_tokens'] += estimate['input_tokens']
        tiers[window['tier']]['output_tokens'] += estimate['output_tokens']
        tiers[window['tier']]['total_tokens'] += estimate['total_tokens']
        spent += Decimal(str(estimate['cost_usd']))
    route_summary = {}
    for tier in ROUTES:
        route = evidence['routes'].get(tier, route_table[tier])
        route_summary[tier] = dict(model_id=route_table[tier]['id'], **dict(tiers[tier]),
                                   estimated_usd=_money(sum((Decimal(str(w['estimate']['cost_usd'])) for w in kept if w['tier'] == tier), Decimal(0))),
                                   pricing=route.get('pricing'), settings=route_table[tier]['settings'])
    source_sha = service.vault.root / 'extract-plans'
    source_sha.mkdir(exist_ok=True)
    origin_counts = Counter(w['origin'] for w in kept)
    plan = dict(version=1, status='frozen_preview', plan_id=plan_id, created_at=now(), model_calls=0, cost_usd=0,
                route_mode=route_mode,
                recovery_plan=recovery_plan,
                scope=dict(data_root=str(service.vault.root), config=str(service.config.resolve()), project=service.project,
                            config_sha256=config_sha256),
                discovery=dict(entries=discovery_report, authorized_provider_counts=dict(sorted(by_provider.items())),
                               duplicate_rule_skips=dict(duplicates), dot_extraction_eligible=False,
                               authorized_provider_total=sum(by_provider.values())),
                scan=dict(note='增量扫描已由 preview 先行完成；明细见服务扫描日志'),
                selected_providers=sorted(set(providers)) if providers is not None else 'all_authorized_except_dot',
                windowization=dict(total_windows=len(windows) + len(skipped), dedupe_skipped_windows=len(skipped),
                                   net_windows=len(kept), counts=dict(counted), origin_counts=dict(origin_counts),
                                   thresholds=dict(max_messages=MAX_MESSAGES, max_chars=MAX_CHARS, clip_chars=CLIP_CHARS,
                                                   simple_chars=SIMPLE_CHARS)),
                dedupe=dict(memory=memory.paths, skipped_windows=len(skipped), skipped=skipped,
                            reasons=dict(Counter(item['reason'] for item in skipped))),
                routing=dict(mode=route_mode, evidence=evidence, tiers=route_summary),
                estimate=dict(**dict(totals), estimated_usd=_money(spent),
                              disclaimer='预留估算，非模型tokenizer实测，也不代表最终账单；无强制总费用阻断'),
                batching=dict(suggested_max_windows=25, suggested_max_usd=max(0.01, round(_money(spent) / max(1, math.ceil(len(kept) / 25)), 2)),
                              note='按冻结窗口顺序分批；可选 --max-windows 和 --max-usd 控制实际执行。'),
                windows=kept,
                memory_paths=[str(Path(p)) for p in (memory_paths or [])])
    plan['sha256'] = digest(encode(plan))
    with service.vault.lock():
        require(config_sha256 == digest(service.config.read_bytes()) and access.denials == service.vault.policy()['denials'],
                'STALE_PLAN', '授权配置或撤权状态在扫描预估期间发生变动')
        state_write(source_sha / (plan_id + '.json'), plan)
    plan.pop('sha256')
    return plan


def preview(service, *, memory_paths=None, output=None, catalog=None, gateway_checked_at=None, providers=None,
            route_mode='two_tier', recovery_plan=None, split_windows=()):
    scan = service.scan_for_history_cleanup() if recovery_plan else service.scan_for_preview()
    successful = {(r['provider'], r['conversation_id']) for r in scan['items'] if r['status']=='ok'}
    require(scan['failed'] == 0 or (recovery_plan and all(
                (r['provider'],r['conversation_id']) in successful for r in scan['items'] if r['status']=='failed')),
            'SOURCE_UNAVAILABLE', '增量扫描有来源不可用，未冻结预估')
    plan = build_plan(service, catalog=catalog, memory_paths=memory_paths, gateway_checked_at=gateway_checked_at,
                      providers=providers, route_mode=route_mode, recovery_plan=recovery_plan, split_windows=split_windows,
                      scanned_scope=None if recovery_plan else service._preview_scope)
    result = dict(plan_id=plan['plan_id'], status=plan['status'], route_mode=plan['route_mode'], model_calls=0, cost_usd=0,
                  scan=scan, windowization=plan['windowization'], dedupe=plan['dedupe'],
                  discovery=plan['discovery'], routing=plan['routing'], estimate=plan['estimate'],
                  batching=plan['batching'], created_at=plan['created_at'], windows=plan['windows'])
    if output:
        path = Path(output)
        require(path.is_absolute() and path.parent.is_dir(), 'UNSAFE_PATH', 'preview 输出目录无效')
        atomic_json(path, result)
    return result


def _load_plan(service, plan_id, *, check_config=True):
    require(isinstance(plan_id, str) and re.fullmatch(r'plan-[a-f0-9]{32}', plan_id), 'INVALID_ARGUMENT', 'plan_id 无效')
    path = service.vault.root / 'extract-plans' / (plan_id + '.json')
    plan = state_read(path, '冻结提炼计划')
    seal = plan.pop('sha256', None)
    require(seal == digest(encode(plan)), 'PLAN_INVALID', '冻结计划的完整性校验失败')
    plan['sha256'] = seal
    require(plan.get('status') == 'frozen_preview', 'PLAN_INVALID', '计划状态无效')
    require(plan.get('route_mode', 'two_tier') in ROUTE_MODES, 'PLAN_INVALID', '冻结计划路由模式无效')
    require(plan.get('scope', {}).get('data_root') == str(service.vault.root)
            and plan['scope'].get('project') == service.project
            and (not check_config or (plan['scope'].get('config') == str(service.config.resolve())
                 and plan['scope'].get('config_sha256') == digest(service.config.read_bytes()))),
            'PLAN_INVALID', '冻结计划的数据目录、配置或项目范围已改变')
    return plan


def _positive(value, label):
    if value is None:
        return None
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError) as exc:
        raise ServiceError('INVALID_ARGUMENT', label + '无效') from exc
    require(number.is_finite() and number > 0, 'INVALID_ARGUMENT', label + '必须大于 0')
    return number


def _answer(raw):
    try:
        choice = raw['choices'][0]
        require(choice['finish_reason'] in ('stop', 'end_turn'), 'GATEWAY_RESPONSE', '模型输出未完整结束')
        content = choice['message']['content']
        return json.loads(re.sub(r'^```(?:json)?\s*|\s*```$', '', content.strip(), flags=re.I))
    except ServiceError:
        raise
    except (KeyError, TypeError, AttributeError, ValueError, json.JSONDecodeError) as exc:
        raise ServiceError('MODEL_RESPONSE_INVALID', '模型响应不是约定 JSON') from exc


def _usage(raw, tier, prices):
    usage = raw.get('usage') if isinstance(raw, dict) else None
    if not isinstance(usage, dict):
        return None
    prompt, completion = usage.get('prompt_tokens'), usage.get('completion_tokens')
    if type(prompt) is not int or type(completion) is not int or prompt < 0 or completion < 0:
        return None
    total = usage.get('total_tokens')
    if total is not None and (type(total) is not int or total < prompt + completion):
        return None
    # The Gemini gateway can report thinking only in total_tokens. These requests
    # have no tools, so account for the remaining tokens at the output price.
    billed_completion = completion if total is None else total - prompt
    pin, pout = prices[tier]
    return dict(prompt_tokens=prompt, completion_tokens=completion, billed_completion_tokens=billed_completion,
                actual_cost_usd=float(Decimal(prompt) * pin + Decimal(billed_completion) * pout),
                 cost_basis='网关实际 usage × 冻结公开单价；不含缓存优惠')


def _write_pending(service, cases, evaluations, library_root):
    candidates = []
    resolve = extractor.resolver(service)
    for case in cases:
        for row in evaluations[case['id']].get('verified', []):
            if not row['eligible_pending']:
                continue
            require(all(e['quote'] in resolve(e['anchor']) for e in row['evidence']),
                    'EVIDENCE_CHANGED', '写入前回查原文失败')
            project = row['candidate'].get('project_evidence')
            if project:
                anchor = next(a for a in case['source_anchors'] if a['tag'] == project['tag'])
                require(project['quote'] in resolve(anchor), 'EVIDENCE_CHANGED', '写入前项目证据失效')
                candidates.append(dict(row, window=case['id'], project_anchor=anchor))
            else:
                candidates.append(dict(row, window=case['id']))
    if not candidates:
        return dict(inserted=0, duplicates=0, held=0, candidates=[])
    root = Path(library_root) if library_root else DEFAULT_LIBRARY_ROOT
    try:
        response = subprocess.run(['node', str(Path(__file__).with_name('write_sync_pending.mjs'))],
                                  input=encode(dict(library_root=str(root.resolve()), candidates=candidates)),
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding='utf-8', timeout=45, check=True)
        result = json.loads(response.stdout)
        for item in result.get('candidates', []):
            if item.get('status') == 'Pending':
                require(item.get('id') and item.get('source'), 'PENDING_WRITE_FAILED', 'Pending 回执缺少标识')
        return result
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise ServiceError('PENDING_WRITE_FAILED', '既有门禁的隔离 Pending 写入失败') from exc


def run(service, *, plan_id, confirm=False, max_usd=None, max_windows=None,
        library_root=None, transport=None, max_consecutive_failures=5, skip_windows=(), initial_failure_streak=0):
    """Execute only a frozen plan after explicit confirmation. Tests inject transport."""
    require(confirm is True, 'CONFIRMATION_REQUIRED', '必须显式确认后才可执行提炼')
    budget = _positive(max_usd, 'max-usd')
    require(max_windows is None or type(max_windows) is int and max_windows > 0, 'INVALID_ARGUMENT', 'max-windows 必须为正整数')
    require(type(max_consecutive_failures) is int and max_consecutive_failures > 0,
            'INVALID_ARGUMENT', 'max-consecutive-failures 必须为正整数')
    require(type(initial_failure_streak) is int and 0 <= initial_failure_streak < max_consecutive_failures,
            'INVALID_ARGUMENT', '初始连续失败数无效或已达到熔断阈值')
    plan = _load_plan(service, plan_id)
    route_table = _config_routes(service)
    route_mode = plan.get('route_mode', 'two_tier')
    require(route_mode != 'all_simple' or transport is not None or budget is not None,
            'INVALID_ARGUMENT', 'all_simple 真实执行必须设置费用上限')
    skipped_ids = set(skip_windows)
    require(skipped_ids <= {w['id'] for w in plan['windows']}, 'INVALID_ARGUMENT', '跳过窗口不属于冻结计划')
    evidence = plan['routing']['evidence']
    for tier in {window['tier'] for window in plan['windows']}:
        require(tier in evidence.get('routes', {}), 'STALE_PLAN', '冻结计划缺少所需档位路由证据，请重新免费预估')
        frozen = evidence['routes'][tier]
        require(all(frozen.get(key) == value for key, value in route_table[tier].items()),
                'STALE_PLAN', '冻结计划的模型参数已经变更，请重新免费预估')
    prices = _prices(evidence)
    scan = service.scan_for_history_cleanup() if route_mode == 'all_simple' else service.call('scan', {})
    require(route_mode == 'all_simple' or scan['failed'] == 0, 'SOURCE_UNAVAILABLE', '执行前增量扫描失败')
    scanned = {(i['provider'], i['source_id'], i['conversation_id']) for i in scan['items'] if i['status'] == 'ok'}
    run_id = 'run-' + uuid4().hex
    started = now()
    rows_out, cases, evaluations = [], [], {}
    counts = Counter(processed=0, already_processed=0, duplicate_skipped=0, windows_over_limit=0,
                     pending_inserted=0, gate_blocked=0, duplicate_at_write=0, actual_model_calls=0)
    actual_cost = Decimal(0)
    reserved_cost = Decimal(0)
    cost_complete = True
    unknown_cost = []
    selected_attempts = 0
    consecutive_failures = initial_failure_streak
    stopped_reason = None
    failures = []
    blocked_sessions = set()
    memory = MemoryIndex(plan.get('memory_paths', []))
    with service.vault.open() as db:
        for window in plan['windows']:
            key = f"{window['provider']}:{window['conversation_id']}"
            state = _watermarks(service)
            wm = state['entries'].get(key)
            if wm and window['end_seq'] <= wm['last_extracted_seq']:
                counts['already_processed'] += 1
                rows_out.append(dict(window_id=window['id'], status='already_processed'))
                continue
            if window['id'] in skipped_ids:
                blocked_sessions.add(key)
                rows_out.append(dict(window_id=window['id'], status='deferred_failure'))
                continue
            if key in blocked_sessions:
                rows_out.append(dict(window_id=window['id'], status='blocked_by_previous_window'))
                continue
            if wm and wm['last_extracted_seq'] >= window['start_seq']:
                raise ServiceError('STALE_WATERMARK', '水位线落入冻结窗口内部，拒绝重放或重复推进')
            if route_mode == 'all_simple':
                require(window['tier'] == 'simple' and window['model_id'] == route_table['simple']['id'],
                        'PLAN_INVALID', 'all_simple 冻结计划混入了非 Flash 窗口')
            if max_windows is not None and selected_attempts >= max_windows:
                counts['windows_over_limit'] += 1
                rows_out.append(dict(window_id=window['id'], status='not_selected_limit'))
                continue
            this_cost = Decimal(str(window['estimate']['cost_usd']))
            if route_mode == 'all_simple' and transport is None:
                # Flash uses byte-based tokenization. Reserve the prompt bytes,
                # with room for framing, and every allowed output token.
                pin, pout = prices['simple']
                this_cost = max(this_cost, ((window['estimate']['input_bytes'] + 512) * pin
                                + route_table['simple']['max_output_tokens'] * pout).quantize(
                                    Decimal('0.000001'), rounding=ROUND_CEILING))
            # Budget is reserved at the frozen worst-output estimate before any
            # request. Actual usage may be lower or missing; neither can make a
            # later window look affordable.
            if budget is not None and reserved_cost + this_cost > budget:
                blocked_sessions.add(key)
                counts['windows_over_limit'] += 1
                rows_out.append(dict(window_id=window['id'], status='not_selected_budget'))
                continue
            selected = [r for r in _rows(db, window['binding'], window['conversation_id'])
                        if r['main_seq'] in window['positions']]
            actual = [{k: r[k] for k in ('ordinal', 'seq', 'node_key', 'revision', 'content_hash')}
                      for r in [dict(row, ordinal=row['main_seq']) for row in selected]]
            scope = (window['provider'], window['source_id'], window['conversation_id'])
            if (scope not in scanned and (*scope[:2], None) not in scanned
                    or _checkpoint(db, window['binding']) != window['source_sha256']
                    or actual != window['message_fingerprints']):
                blocked_sessions.add(key)
                failed = dict(window_id=window['id'], status='failed', code='STALE_PLAN')
                rows_out.append(failed)
                failures.append(failed)
                consecutive_failures += 1
                if consecutive_failures >= max_consecutive_failures:
                    stopped_reason = 'consecutive_failures'
                    break
                continue
            hit = memory.match_window(window['conversation_id'], selected) if not plan.get('recovery_plan') else None
            if hit:
                counts['duplicate_skipped'] += 1
                state['entries'][key] = dict(last_extracted_seq=window['end_seq'], source_sha256=window['source_sha256'],
                                               updated_at=now(), provider=window['provider'], conversation_id=window['conversation_id'])
                state_write(service.vault.root / 'extract-watermarks.json', state)
                rows_out.append(dict(window_id=window['id'], status='duplicate_skipped', **hit))
                continue
            reserved_cost += this_cost
            selected_attempts += 1
            model_attempted = False
            usage_accounted = False
            unknown_recorded = False
            usage = None
            route = None
            response_route = None
            spec = dict(id=window['id'], provider=window['provider'], source_id=window['source_id'],
                        conversation_id=window['conversation_id'], kind='memory', start=window['start_seq'],
                        end=window['end_seq'], positions=window['positions'], clip_chars=CLIP_CHARS,
                        allow_antigravity_line_order=window.get('allow_antigravity_line_order', False))
            try:
                case = extractor.build_case(service, spec)
                require(case['payload_sha256'] == window['payload_sha256'], 'STALE_PLAN', '冻结窗口载荷已改变')
                tier = window['tier']
                route = evidence['routes'][tier]
                require(route['id'] == route_table[tier]['id'], 'MODEL_UNAVAILABLE', '冻结模型不是已核准模型')
                request = dict(model=route['id'], messages=[dict(role='system', content=PROMPT),
                               dict(role='user', content=encode(case['payload']))],
                               reasoning_effort=route['settings']['reasoning_effort'],
                               max_tokens=route['max_output_tokens'], response_format=route_table[tier]['response_format'])
                if transport is None:
                    counts['actual_model_calls'] += 1
                    model_attempted = True
                    raw, headers = gateway('/chat/completions', request, tag=run_id)
                    response_route = dict(model=raw.get('model') if isinstance(raw, dict) else None,
                                          gateway_model=headers.get('X-Magpie-Model'),
                                          provider=headers.get('X-Magpie-Provider'),
                                          request_id=headers.get('X-Request-Id'))
                else:
                    counts['actual_model_calls'] += 1
                    model_attempted = True
                    raw = transport(deepcopy(request))
                usage = _usage(raw, tier, prices)
                if usage:
                    actual_cost += Decimal(str(usage['actual_cost_usd']))
                    usage_accounted = True
                    if route_mode == 'all_simple' and transport is None and Decimal(str(usage['actual_cost_usd'])) > this_cost:
                        stopped_reason = 'reservation_exceeded'
                        raise ServiceError('BUDGET_ACCOUNTING', '实际计费超过单窗预留')
                else:
                    cost_complete = False
                    unknown_recorded = True
                    unknown_cost.append(dict(window_id=window['id'], provider=window['provider'],
                                             conversation_id=window['conversation_id'], reason='USAGE_MISSING',
                                             reserved_estimate_usd=float(this_cost)))
                    if route_mode == 'all_simple' and transport is None:
                        stopped_reason = 'unknown_usage'
                        raise ServiceError('BUDGET_ACCOUNTING', '网关响应缺少用量')
                if route_mode == 'all_simple' and response_route is not None:
                    if (response_route['model'] != route['id'] or response_route['gateway_model'] != route['id']
                            or response_route['provider'] != 'deepseek'):
                        stopped_reason = 'unexpected_response_route'
                        raise ServiceError('MODEL_MISMATCH', '返回的模型或供应商不符')
                answer = _answer(raw)
                evaluation = extractor.evaluate(service, case, answer)
                cases.append(case); evaluations[case['id']] = evaluation
                verified = evaluation.get('verified', [])
                blocked = sum(not row.get('eligible_pending') for row in verified)
                other = sum(len(value) for name, value in evaluation.items() if isinstance(value, list) and name != 'verified')
                counts['gate_blocked'] += blocked + other
                pending = _write_pending(service, [case], {case['id']: evaluation}, library_root)
                counts['pending_inserted'] += pending.get('inserted', 0)
                counts['gate_blocked'] += pending.get('held', 0) + sum(
                    item.get('status') not in ('Pending', 'duplicate') for item in pending.get('candidates', []))
                counts['duplicate_at_write'] += pending.get('duplicates', pending.get('duplicate', 0))
                require((pending.get('inserted', 0) == 0 or pending.get('candidates')) and not pending.get('error'),
                        'PENDING_WRITE_FAILED', 'Pending 写入回执异常')
                state = _watermarks(service)
                state['entries'][key] = dict(last_extracted_seq=window['end_seq'], source_sha256=window['source_sha256'],
                                               updated_at=now(), provider=window['provider'], conversation_id=window['conversation_id'])
                state_write(service.vault.root / 'extract-watermarks.json', state)
                counts['processed'] += 1
                consecutive_failures = 0
                rows_out.append(dict(window_id=window['id'], status='processed', tier=tier, model_id=route['id'],
                                     message_count=window['message_count'], pending_inserted=pending.get('inserted', 0),
                                     gate_blocked=blocked + pending.get('held', 0), duplicate_at_write=pending.get('duplicates', 0),
                                      usage=usage, response_route=response_route,
                                      timestamp_inversions=case.get('timestamp_inversions', []),
                                      estimated_usd=window['estimate']['cost_usd'],
                                     watermark=state['entries'][key]))
            except (ServiceError, OSError, ValueError) as exc:
                if model_attempted and not usage_accounted and not unknown_recorded:
                    cost_complete = False
                    unknown_cost.append(dict(window_id=window['id'], provider=window['provider'],
                                             conversation_id=window['conversation_id'],
                                             reason='MODEL_CALL_USAGE_UNKNOWN',
                                             reserved_estimate_usd=float(this_cost)))
                blocked_sessions.add(key)
                failed = dict(window_id=window['id'], status='failed', code=getattr(exc, 'code', 'MODEL_CALL_FAILED'),
                              error=str(exc), usage=usage if usage_accounted else None,
                              model_id=route['id'] if route else None, response_route=response_route,
                              reserved_estimate_usd=float(this_cost))
                rows_out.append(failed); failures.append(failed)
                consecutive_failures += 1
                if stopped_reason or consecutive_failures >= max_consecutive_failures:
                    stopped_reason = stopped_reason or 'consecutive_failures'
                    break
                continue
    if failures or stopped_reason:
        progressed = counts['processed'] or counts['duplicate_skipped'] or counts['already_processed']
        overall = 'partial' if progressed else 'failed'
    else:
        overall = 'partial' if counts['windows_over_limit'] or blocked_sessions else 'completed'
    receipt = dict(version=1, run_id=run_id, plan_id=plan_id, plan_seal=plan['sha256'], started_at=started,
                   finished_at=now(), status=overall, route_mode=route_mode,
                   confirm=True, max_usd=None if budget is None else float(budget), max_windows=max_windows,
                   max_consecutive_failures=max_consecutive_failures, stopped_reason=stopped_reason,
                   consecutive_failures=consecutive_failures,
                   library_root=str(Path(library_root).resolve()) if library_root else str(DEFAULT_LIBRARY_ROOT),
                   summary=dict(counts), actual_cost_usd=_money(actual_cost) if cost_complete else None,
                   known_actual_cost_usd=_money(actual_cost), cost_complete=cost_complete,
                   unknown_cost=unknown_cost, reserved_cost_usd=_money(reserved_cost), selected_attempts=selected_attempts,
                   estimated_selected_cost_usd=_money(sum((Decimal(str(w['estimate']['cost_usd'])) for w in plan['windows'] if any(r['window_id'] == w['id'] and r['status'] in ('processed','duplicate_skipped') for r in rows_out)), Decimal(0))),
                   windows=rows_out, failures=failures,
                   note='只有成功完成（包括确定性去重或门禁拦截）的窗口才推进水位线；失败窗口不推进。')
    folder = service.vault.root / 'extract-runs'
    folder.mkdir(exist_ok=True)
    state_write(folder / (run_id + '.json'), receipt)
    return receipt
