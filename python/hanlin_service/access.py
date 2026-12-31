"""Configuration supplies local grants. The separate revocation ledger always prevails."""

import hmac
import json
from pathlib import Path
import re
import time

from . import discovery
from .adapters import registered_providers
from .discovery import expand as expand_discovery
from .memory import validate_memory_store_config
from .vault import IDENTIFIER, digest, encode, plain_file, require, ServiceError


_DISCOVERY_FIELDS = frozenset((
    'provider', 'source_id', 'project_id', 'permission_scope', 'enabled', 'workspace', 'session_root',
    'sessions_root', 'include_subworkspaces', 'workspaces', 'allowed_workspaces', 'brain_root', 'conversations_root',
))
_DISCOVERY_REQUIRED = frozenset(('provider', 'source_id', 'project_id', 'permission_scope'))


def load_grants(path):
    return load_authorization(path)[0]


def load_memory_store_config(path, *, require_strict=False):
    try:
        raw = Path(path).read_bytes()
        data = json.loads(raw)
    except (ValueError, OSError) as exc:
        raise ServiceError('CONFIG_INVALID', '授权配置缺失、不可读或无效') from exc
    require(isinstance(data, dict) and isinstance(data.get('sources'), list), 'CONFIG_INVALID', '授权配置须包含 sources 数组')
    strict, metrics = data.get('strict_scope', False), data.get('metrics', False)
    require(type(strict) is bool and type(metrics) is bool and (strict or not require_strict),
            'CONFIG_INVALID', '正式只读入口需要 strict_scope 授权配置')
    return validate_memory_store_config(data.get('memory_store'))


def _authorization_config(path, require_strict=False):
    try:
        raw = Path(path).read_bytes()
        data = json.loads(raw)
    except (ValueError, OSError) as exc:
        raise ServiceError('CONFIG_INVALID', '授权配置缺失、不可读或无效') from exc
    require(isinstance(data, dict) and isinstance(data.get('sources'), list), 'CONFIG_INVALID', '授权配置须包含 sources 数组')
    validate_memory_store_config(data.get('memory_store'))
    discovery.resolve_allowed_workspaces(data.get('allowed_workspaces'))
    if 'extract_routes' in data:
        from .extract_sync import effective_routes
        effective_routes(data.get('extract_routes'))
    strict, metrics = data.get('strict_scope', False), data.get('metrics', False)
    require(type(strict) is bool and type(metrics) is bool and (strict or not require_strict),
            'CONFIG_INVALID', '正式只读入口需要 strict_scope 授权配置')
    return raw, data, strict, metrics


def _configured_rules(data, strict):
    keys = set()
    rules = []
    for row in data['sources']:
        require(isinstance(row, dict), 'CONFIG_INVALID', '来源条目无效')
        provider, sid = row.get('provider'), row.get('source_id')
        project, cid = row.get('project_id'), row.get('conversation_id')
        path, pin = row.get('path'), row.get('sha256')
        require(isinstance(provider, str) and provider in registered_providers() and isinstance(sid, str) and IDENTIFIER.fullmatch(sid)
                and isinstance(path, str) and len(path) < 32768 and Path(path).is_absolute() and '\0' not in path
                and row.get('permission_scope') in ('local', 'local_audit')
                and (project is None or isinstance(project, str) and IDENTIFIER.fullmatch(project))
                and (cid is None or isinstance(cid, str) and 0 < len(cid) <= 512 and '\0' not in cid)
                and (pin is None or isinstance(pin, str) and re.fullmatch(r'[a-fA-F0-9]{64}', pin)),
                'CONFIG_INVALID', '来源类型、路径、范围或 SHA-256 无效')
        require(provider not in ('dot', 'dsh', 'antigravity', 'codex', 'claude_code', 'cline') or cid is not None,
                'CONFIG_INVALID', 'Dot、DSH、Antigravity、Codex、Claude Code 与 Cline 需要会话白名单')
        require(not strict or (project and cid and (provider not in ('chatgpt_official', 'chatgpt_incremental', 'claude_export') or pin)),
                'CONFIG_INVALID', '严格授权需要项目与会话白名单，导出档案还需固定 SHA-256')
        require((provider, sid) not in keys, 'CONFIG_INVALID', '同一 provider 内 source_id 必须唯一')
        keys.add((provider, sid))
        record = dict(row, sha256=pin.lower() if pin else None, project_id=project, conversation_id=cid,
                      evidence_only=strict and provider == 'dot')
        identity = [provider, sid, path, project, cid]
        rules.append(dict(record, binding=digest(encode(identity))))
    return rules


def load_authorization(path, *, require_strict=False, cache_root=None, reports=None):
    raw, data, strict, metrics = _authorization_config(path, require_strict)
    rules = _configured_rules(data, strict)
    discovered, discovery_reports = expand_discovery(data, cache_root=cache_root, config_sha256=digest(raw))
    if reports is not None:
        reports.extend(discovery_reports)
    return rules + discovered, metrics


def _discovery_templates(data):
    """Validate discovery grants without enumerating session or transcript files."""
    global_allowed = discovery.resolve_allowed_workspaces(data.get('allowed_workspaces'))
    entries = data.get('discovery', [])
    require(isinstance(entries, list) and len(entries) <= 64, 'CONFIG_INVALID', '自动发现配置须为受控数组')
    result, keys = [], set()
    for row in entries:
        require(isinstance(row, dict), 'CONFIG_INVALID', '自动发现条目无效')
        require(set(row) <= _DISCOVERY_FIELDS and set(row) >= _DISCOVERY_REQUIRED,
                'CONFIG_INVALID', '自动发现条目包含未知字段')
        provider, sid, project = row.get('provider'), row.get('source_id'), row.get('project_id')
        require(provider in discovery.ALLOWED and isinstance(sid, str) and IDENTIFIER.fullmatch(sid)
                and isinstance(project, str) and IDENTIFIER.fullmatch(project)
                and row.get('permission_scope') in ('local', 'local_audit'),
                'CONFIG_INVALID', '自动发现来源、项目或权限范围无效')
        require(type(row.get('enabled', True)) is bool, 'CONFIG_INVALID', '自动发现 enabled 必须为布尔值')
        require((provider, sid) not in keys, 'CONFIG_INVALID', '同一 provider 内自动发现 source_id 必须唯一')
        keys.add((provider, sid))
        effective_allowed = discovery.effective_allowed_workspaces(provider, row, global_allowed)
        # These checks mirror discovery.expand's configuration boundary. They inspect only the
        # configured workspace roots; they do not enumerate sessions or open source archives.
        core = {key: row[key] for key in ('provider', 'source_id', 'project_id', 'permission_scope')}
        if provider == 'dsh':
            discovery._dsh_config(row, effective_allowed)
            template = dict(core, workspace=row.get('workspace'), session_root=row.get('session_root'),
                            sessions_root=row.get('sessions_root'),
                            include_subworkspaces=row.get('include_subworkspaces', True))
        elif provider == 'antigravity':
            workspaces = row.get('workspaces')
            if workspaces is None and (row.get('allowed_workspaces') is not None or global_allowed is not None):
                resolved = list(effective_allowed)
            else:
                require(isinstance(workspaces, list), 'CONFIG_INVALID', 'Antigravity 工作区配置无效')
                resolved = [discovery._workspace(item, effective_allowed) for item in workspaces]
            require(resolved and all(any(discovery._path_is_within(item, r) for r in effective_allowed) for item in resolved),
                    'CONFIG_INVALID', 'Antigravity 自动发现仅允许经核准研发工作区')
            discovery._root(row.get('brain_root'), 'brain_root')
            if row.get('conversations_root') is not None:
                discovery._root(row.get('conversations_root'), 'conversations_root')
            template = dict(core, workspaces=row.get('workspaces'), brain_root=row.get('brain_root'),
                            conversations_root=row.get('conversations_root'))
        else:
            workspaces = row.get('workspaces')
            if workspaces is None and (row.get('allowed_workspaces') is not None or global_allowed is not None):
                resolved = list(effective_allowed)
            else:
                require(isinstance(workspaces, list), 'CONFIG_INVALID', 'Codex 工作区配置无效')
                resolved = [discovery._workspace(item, effective_allowed) for item in workspaces]
            require(resolved and all(any(discovery._path_is_within(item, r) for r in effective_allowed) for item in resolved),
                    'CONFIG_INVALID', 'Codex 自动发现仅允许经核准研发工作区')
            discovery._root(row.get('sessions_root'), 'sessions_root')
            template = dict(core, workspaces=row.get('workspaces'), sessions_root=row.get('sessions_root'))
        result.append((template, row))
    return result


def _binding(template, path, cid):
    return digest(encode([template['provider'], template['source_id'], path, template['project_id'], cid]))


def _cached_discovery_paths(cache_root, config_sha256):
    """Read-only verification of the existing signed discovery cache; never creates its key."""
    if cache_root is None:
        return {}
    root = Path(cache_root)
    key_path, path = root / '.discovery-cache.key', root / 'discovery-cache.json'
    try:
        key = plain_file(key_path).read_bytes()
        require(len(key) == 32, 'STATE_INVALID', '发现缓存签名密钥无效')
        plain_file(path)
        require(path.stat().st_size <= 32 * 1024 * 1024, 'STATE_INVALID', '发现缓存过大')
        envelope = json.loads(path.read_bytes())
        payload, signature = envelope['payload'], envelope['hmac_sha256']
        expected = hmac.digest(key, encode(payload).encode('utf-8'), 'sha256').hex()
        require(set(envelope) == {'payload', 'hmac_sha256'} and isinstance(signature, str)
                and signature.isascii() and hmac.compare_digest(signature, expected),
                'STATE_INVALID', '发现缓存签名无效')
        require(isinstance(payload, dict) and set(payload) == {'version', 'created_at', 'config_sha256', 'records'}
                and type(payload['version']) is int and payload['version'] == discovery.CACHE_VERSION
                and payload['config_sha256'] == config_sha256
                and type(payload['created_at']) is int
                and 0 <= time.time() - payload['created_at'] <= discovery.CACHE_TTL_SECONDS
                and isinstance(payload['records'], dict), 'STATE_INVALID', '发现缓存内容无效')
    except (OSError, ValueError, TypeError, KeyError, ServiceError):
        return {}
    result = {}
    for record in payload['records'].values():
        if not isinstance(record, dict) or record.get('status') != 'rule':
            continue
        rule = record.get('rule')
        if not isinstance(rule, dict):
            continue
        binding, cached_path = rule.get('binding'), rule.get('path')
        if (isinstance(binding, str) and re.fullmatch(r'[a-f0-9]{64}', binding)
                and isinstance(cached_path, str) and Path(cached_path).is_absolute()):
            result[binding] = cached_path
    return result


def load_archived_authorization(path, db, *, require_strict=False, cache_root=None):
    """Load grants for already archived rows without expanding discovery on disk.

    Explicit grants are rebuilt from config and matched to stored binding rows. Discovered
    grants must still match an active discovery tuple, project, and permission scope. The
    immutable binding id also proves the DSH/Antigravity path when it can be derived from
    config. Codex paths are attached only from a currently signed discovery cache and are
    needed solely by trace_evidence; archived reads never require a raw source to exist.
    """
    raw, data, strict, metrics = _authorization_config(path, require_strict)
    stored = {}
    for row in db.execute('SELECT id, provider, source_id, project_id FROM bindings ORDER BY id'):
        ident, provider, source_id, project = row['id'], row['provider'], row['source_id'], row['project_id']
        if (isinstance(ident, str) and re.fullmatch(r'[a-f0-9]{64}', ident)
                and isinstance(provider, str) and isinstance(source_id, str)
                and (project is None or isinstance(project, str))):
            stored[ident] = (provider, source_id, project)
    rules = [rule for rule in _configured_rules(data, strict)
             if stored.get(rule['binding']) == (rule['provider'], rule['source_id'], rule['project_id'])]

    templates = {(template['provider'], template['source_id'], template['project_id']): (template, row)
                 for template, row in _discovery_templates(data)}
    conversations = {}
    for row in db.execute('SELECT binding, conversation_id FROM conversations'):
        conversations.setdefault(row['binding'], []).append(row['conversation_id'])
    cached_paths = None
    global_allowed = discovery.resolve_allowed_workspaces(data.get('allowed_workspaces'))
    dsh_configs = {}
    dsh_project_dirs = {}

    def cached_discovery_paths():
        nonlocal cached_paths
        if cached_paths is None:
            cached_paths = _cached_discovery_paths(cache_root, digest(raw))
        return cached_paths

    for ident, (provider, source_id, project) in stored.items():
        configured = templates.get((provider, source_id, project))
        if configured is None:
            continue
        template, raw_row = configured
        cids = conversations.get(ident, [])
        if len(cids) != 1:
            continue
        cid = cids[0]
        if not isinstance(cid, str) or not 0 < len(cid) <= 512 or '\0' in cid:
            continue
        rule = dict(template, conversation_id=cid, sha256=None, evidence_only=False, binding=ident)
        if provider == 'dsh':
            config_key = (source_id, project)
            config = dsh_configs.get(config_key)
            if config is None:
                effective = discovery.effective_allowed_workspaces('dsh', raw_row, global_allowed)
                config = discovery._dsh_config(raw_row, effective)
                dsh_configs[config_key] = config
            if config['mode'] == 'session_root':
                root = Path(raw_row['session_root'])
                candidates = [str(root / cid / 'session.v4.jsonl'), str(root / cid / 'session.v4.jsonl.zstd')]
                matched = [candidate for candidate in candidates if _binding(template, candidate, cid) == ident]
                if len(matched) == 1:
                    rule['path'] = matched[0]
            else:
                anchors = config['anchors']
                include_subworkspaces = config['include_subworkspaces']
                candidate = cached_discovery_paths().get(ident)
                if (candidate is not None
                        and discovery._dsh_cached_path_matches(
                            candidate, config['root_path'], cid, anchors, include_subworkspaces)
                        and _binding(template, candidate, cid) == ident):
                    rule['path'] = candidate
                else:
                    project_dirs = dsh_project_dirs.get(config_key)
                    if project_dirs is None:
                        project_dirs = discovery._dsh_allowed_project_dirs(
                            config['root'], anchors, include_subworkspaces)
                        dsh_project_dirs[config_key] = project_dirs
                    matched = []
                    for project_dir in project_dirs:
                        for filename in ('session.v4.jsonl', 'session.v4.jsonl.zstd'):
                            candidate = str(project_dir / cid / filename)
                            if _binding(template, candidate, cid) == ident:
                                matched.append(candidate)
                    if len(matched) == 1:
                        rule['path'] = matched[0]
        elif provider == 'antigravity':
            candidate = str(Path(raw_row['brain_root']) / cid / '.system_generated' / 'logs' / 'transcript.jsonl')
            if _binding(template, candidate, cid) == ident:
                rule['path'] = candidate
        elif provider == 'codex':
            candidate = cached_discovery_paths().get(ident)
            if candidate is not None and _binding(template, candidate, cid) == ident:
                rule['path'] = candidate
        rules.append(rule)
    return rules, metrics


class Access:
    def __init__(self,rules,policy,project):
        self.rules=[r for r in rules if project is None or project==r['project_id']]
        self.denials=policy['denials']

    def denied(self, rule, cid=None):
        cid=cid or rule.get('conversation_id')
        return any(d['provider']==rule['provider']
                   and (d['project'] is None or d['project']==rule['project_id'])
                   and (d['source_id'] is None or d['source_id']==rule['source_id'])
                   and (d['conversation_id'] is None or d['conversation_id']==cid) for d in self.denials)

    def select(self, provider=None, source_id=None, cid=None):
        return [rule for rule in self.rules if (provider is None or provider==rule['provider'])
                and (source_id is None or source_id==rule['source_id'])
                and (cid is None or rule['conversation_id'] in (None,cid)) and not self.denied(rule,cid)]
