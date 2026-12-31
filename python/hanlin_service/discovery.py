"""Fail-closed workspace-bound discovery for DSH v4 and Antigravity transcripts.

Only workspace identifiers are inspected for classification.  Transcript rows are
opened by the existing adapters after a conversation becomes an authorized rule.
"""
from collections import Counter
from contextlib import closing
import hmac
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import time
from urllib.parse import unquote, urlparse
from uuid import UUID

from .adapters import ROLES, inspect_source, read_groups, source_path
from .adapters._codex import _FILENAME_RE as _CODEX_FILENAME_RE
from .adapters._common import jsonl_events
from .vault import IDENTIFIER, atomic_json, digest, encode, plain_file, require, ServiceError

ALLOWED = {
    'dsh': ('C:\\workspace\\hanlin',),
    'antigravity': ('C:\\workspace\\hanlin', 'C:\\workspace\\research'),
    'codex': ('C:\\workspace\\hanlin', 'C:\\workspace\\research'),
}
_FORBIDDEN_WORKSPACE_PART = re.compile(
    r'^(?:\.env(?:\..*)?|\.credentials(?:\..*)?|credentials(?:\..*)?|\.ssh|\.gnupg|\.aws)$',
    re.IGNORECASE,
)
_FILE_URI_RE = re.compile(r'file:///[^\s<>"\')\]}]+', re.IGNORECASE)
_WORKSPACE_TAG_RE = re.compile(r'<workspace_path>\s*([A-Za-z]:[\\/][^<\r\n]+?)\s*</workspace_path>', re.IGNORECASE)
_WORKSPACE_KV_RE = re.compile(
    r'(?:Workspace(?:\s+Path|\s+Root)?|Active\s+Workspace|Working\s+[Dd]irectory|Current\s+working\s+directory|CWD|Repository)\s*[:=]\s*`?"?([A-Za-z]:[\\/][^\r\n<>"\'|*?`]+)`?"?',
    re.IGNORECASE,
)

CACHE_VERSION = 2
CACHE_TTL_SECONDS = 24 * 60 * 60
_WITNESS_FIELDS = ('path', 'size', 'mtime_ns', 'ctime_ns', 'device', 'inode')
_SKIP_REASONS = frozenset((
    'invalid_unreadable_or_no_importable_rows', 'unprovable_workspace', 'outside_or_mixed_workspace',
    'outside_workspace', 'sensitive_workspace', 'subagent_session',
    'no_transcript', 'invalid_or_unreadable', 'not_directory', 'invalid_id', 'no_session_file', 'invalid_db',
))
_DSH_SAFE_CHAR = re.compile(r'^[A-Za-z0-9._-]$')
_DSH_FORBIDDEN_DECODED = frozenset('<>"|?*')


def _stat_id(path, *, candidate=False):
    """Cheap, non-following identity used only after the configured trust checks."""
    try:
        value = path.lstat()
    except OSError:
        return None
    if (not candidate and not stat.S_ISREG(value.st_mode)) or (
        getattr(value, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        return None
    return dict(path=str(path), size=value.st_size, mtime_ns=value.st_mtime_ns,
                ctime_ns=value.st_ctime_ns, device=value.st_dev, inode=value.st_ino)


def _cache_key(root):
    path = root / '.discovery-cache.key'
    try:
        with open(path, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
            stream.write(os.urandom(32))
            stream.flush()
            os.fsync(stream.fileno())
    except FileExistsError:
        pass
    key = plain_file(path).read_bytes()
    require(len(key) == 32, 'STATE_INVALID', '发现缓存签名密钥无效')
    return key


class _Cache:
    """Signed discovery metadata. Rules are still checked against current config and paths."""
    def __init__(self, root, config_sha256):
        self.path = Path(root) / 'discovery-cache.json'
        self.config_sha256 = config_sha256
        self.created_at = int(time.time())
        self.records = {}
        self.seen = set()
        self.dirty = True
        self.key = None
        try:
            self.key = _cache_key(self.path.parent)
            plain_file(self.path)
            require(self.path.stat().st_size <= 32 * 1024 * 1024, 'STATE_INVALID', '发现缓存过大')
            envelope = json.loads(self.path.read_bytes())
            payload, signature = envelope['payload'], envelope['hmac_sha256']
            require(set(envelope) == {'payload', 'hmac_sha256'} and isinstance(signature, str)
                    and signature.isascii() and hmac.compare_digest(signature, self._sign(payload)),
                    'STATE_INVALID', '发现缓存签名无效')
            require(isinstance(payload, dict) and set(payload) == {
                'version', 'created_at', 'config_sha256', 'records'
            } and type(payload['version']) is int and payload['version'] == CACHE_VERSION
                and payload['config_sha256'] == config_sha256
                and type(payload['created_at']) is int and 0 <= time.time() - payload['created_at'] <= CACHE_TTL_SECONDS
                and isinstance(payload['records'], dict)
                and all(isinstance(k, str) and self._valid_record(v) for k, v in payload['records'].items()),
                'STATE_INVALID', '发现缓存内容无效')
            self.created_at, self.records, self.dirty = payload['created_at'], payload['records'], False
        except (ServiceError, OSError, ValueError, TypeError, KeyError):
            pass

    @staticmethod
    def _valid_record(record):
        if not isinstance(record, dict) or record.get('status') not in ('rule', 'skip'):
            return False
        expected = {*_WITNESS_FIELDS, 'status', 'dependencies', 'rule' if record['status'] == 'rule' else 'skip_reason'}
        if set(record) != expected or not isinstance(record['dependencies'], list):
            return False
        if not _Cache._valid_witness(record):
            return False
        for dep in record['dependencies']:
            if not isinstance(dep, dict) or set(dep) != set(_WITNESS_FIELDS) or not _Cache._valid_witness(dep):
                return False
        return isinstance(record['rule'], dict) if record['status'] == 'rule' else record['skip_reason'] in _SKIP_REASONS

    @staticmethod
    def _valid_witness(record):
        return (isinstance(record['path'], str) and Path(record['path']).is_absolute()
                and all(type(record[k]) is int for k in _WITNESS_FIELDS[1:]))

    def _sign(self, payload):
        return hmac.digest(self.key, encode(payload).encode('utf-8'), 'sha256').hex()

    def lookup(self, key, witnesses):
        self.seen.add(key)
        record = self.records.get(key)
        if record is not None:
            expected = [{k: record[k] for k in _WITNESS_FIELDS}, *record['dependencies']]
            if expected == witnesses:
                return record

    def put(self, key, witnesses, status, value=None):
        primary, *dependencies = witnesses
        record = dict(primary, status=status, dependencies=dependencies,
                      **({'rule': value} if status == 'rule' else {'skip_reason': value}))
        self.seen.add(key)
        if self.records.get(key) != record:
            self.records[key] = record
            self.dirty = True

    def save(self):
        if self.records.keys() - self.seen:
            self.records = {key: row for key, row in self.records.items() if key in self.seen}
            self.dirty = True
        if not self.dirty or self.key is None:
            return
        try:
            payload = dict(version=CACHE_VERSION, created_at=self.created_at,
                           config_sha256=self.config_sha256, records=self.records)
            atomic_json(self.path, dict(payload=payload, hmac_sha256=self._sign(payload)))
            self.dirty = False
        except (ServiceError, OSError, ValueError):
            pass


def _key(entry, cid, provider):
    return digest(encode([provider, entry['source_id'], entry['project_id'], entry['permission_scope'], cid]))


def _skip_candidate(cache, entry, path, reason):
    if cache is not None and (witness := _stat_id(path, candidate=True)) is not None:
        key = _key(entry, str(path), entry['provider'])
        cache.put(key, [witness], 'skip', reason)


def _normalize_path_str(value):
    raw = str(value).strip()
    norm = raw.replace('/', '\\').rstrip('\\')
    if re.match(r'^[a-z]:\\', norm):
        norm = norm[0].upper() + norm[1:]
    return norm


def _path_key(value):
    norm = _normalize_path_str(value)
    return norm.upper() if re.match(r'^[A-Za-z]:\\', norm) else norm


def _path_is_within(candidate, root):
    cand_key = _path_key(candidate)
    root_key = _path_key(root)
    return cand_key == root_key or cand_key.startswith(root_key + '\\')


def _validate_workspace_path(value, field='工作区'):
    require(isinstance(value, str) and value.strip() and len(value) < 32768 and '\0' not in value,
            'CONFIG_INVALID', f'{field}无效')
    raw = value.strip()
    require(not raw.startswith('\\\\') and not raw.startswith('//'),
            'CONFIG_INVALID', f'{field}禁止网络或 UNC 路径')
    path = Path(raw)
    require(path.is_absolute() and '..' not in path.parts,
            'CONFIG_INVALID', f'{field}必须是规范绝对路径')
    require(path.parent != path and not re.fullmatch(r'[A-Za-z]:[\\/]*', raw),
            'CONFIG_INVALID', f'{field}禁止配置根目录')
    for part in path.parts:
        require(not _FORBIDDEN_WORKSPACE_PART.match(part),
                'CONFIG_INVALID', f'{field}禁止包含凭据或敏感目录')
    cur = path
    while True:
        try:
            st = cur.lstat()
        except OSError:
            st = None
        if st is not None:
            if stat.S_ISLNK(st.st_mode) or (
                getattr(st, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)
            ):
                raise ServiceError('CONFIG_INVALID', f'{field}禁止符号链接或重解析点')
        if cur.parent == cur:
            break
        cur = cur.parent
    if path.exists() and not path.is_dir():
        raise ServiceError('CONFIG_INVALID', f'{field}必须是目录')
    norm = _normalize_path_str(path)
    key = _path_key(norm)
    for conventional in (*ALLOWED['antigravity'], *ALLOWED['dsh']):
        if _path_key(conventional) == key:
            return conventional
    return norm


def resolve_allowed_workspaces(raw_value):
    if raw_value is None:
        return None
    require(isinstance(raw_value, list) and 1 <= len(raw_value) <= 32,
            'CONFIG_INVALID', 'allowed_workspaces 必须是非空路径列表')
    resolved, seen = [], set()
    for item in raw_value:
        norm = _validate_workspace_path(item, 'allowed_workspaces')
        key = _path_key(norm)
        if key not in seen:
            seen.add(key)
            resolved.append(norm)
    return tuple(resolved)


def effective_allowed_workspaces(provider, row, global_allowed=None):
    entry_allowed = resolve_allowed_workspaces(row.get('allowed_workspaces'))
    if entry_allowed is not None:
        return entry_allowed
    if global_allowed is not None:
        return global_allowed
    return ALLOWED[provider]


def _workspace(value, allowed=None):
    norm = _validate_workspace_path(value, '自动发现工作区')
    key = _path_key(norm)
    pool = ALLOWED['antigravity'] if allowed is None else allowed
    for name in pool:
        if _path_key(name) == key:
            return name
    if allowed is not None:
        for name in pool:
            if _path_is_within(norm, name):
                return norm
    else:
        for name in ALLOWED['dsh']:
            if _path_key(name) == key:
                return name
    raise ServiceError('CONFIG_INVALID', '自动发现工作区不在授权列表内')


def _root(value, field):
    require(isinstance(value, str) and len(value) < 32768 and '\0' not in value,
            'CONFIG_INVALID', field + '无效')
    path = Path(value)
    require(path.is_absolute() and '..' not in path.parts, 'CONFIG_INVALID', field + '必须是规范绝对路径')
    try:
        resolved = path.resolve(strict=True)
    except OSError:
        return None
    require(resolved == path and resolved.is_dir(), 'CONFIG_INVALID', field + '缺失或被重定向')
    return resolved


def _is_symlink_or_reparse(path):
    try:
        value = path.lstat()
    except OSError:
        return True
    return stat.S_ISLNK(value.st_mode) or bool(
        getattr(value, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)
    )


def _dsh_project_key(workspace):
    """Mirror DSH's lossy, Windows-safe project directory key."""
    units = workspace.encode('utf-16-le', 'surrogatepass')
    readable = []
    separator_run = False
    for index in range(0, len(units), 2):
        code = units[index] | (units[index + 1] << 8)
        ch = chr(code)
        if ch in ('/', '\\', ':'):
            if not separator_run:
                readable.append('-')
            separator_run = True
        elif ch != '~' and _DSH_SAFE_CHAR.match(ch):
            readable.append(ch)
            separator_run = False
        else:
            readable.append(f'~{code:04X}')
            separator_run = False
    body = (''.join(readable).lstrip('-') or 'root')[:251]
    return f'--{body}--'


def _dsh_decode_project_name(name):
    """Decode a DSH project directory name, rejecting non-canonical escapes."""
    if not isinstance(name, str) or not name.startswith('--') or not name.endswith('--'):
        return None
    body = name[2:-2]
    if not body or len(body) > 251 or body.startswith('-'):
        return None
    decoded = []
    index = 0
    while index < len(body):
        ch = body[index]
        if ch == '~':
            if index + 5 > len(body):
                return None
            escape = body[index + 1:index + 5]
            if any(part not in '0123456789ABCDEF' for part in escape):
                return None
            code = int(escape, 16)
            if 0xD800 <= code <= 0xDFFF:
                return None
            value = chr(code)
            if value in '/\\:' or (value != '~' and _DSH_SAFE_CHAR.match(value)):
                return None
            if value in _DSH_FORBIDDEN_DECODED or ord(value) < 32 or ord(value) == 127:
                return None
            decoded.append(value)
            index += 5
        else:
            if ch == '~' or not _DSH_SAFE_CHAR.match(ch):
                return None
            decoded.append(ch)
            index += 1
    return body, ''.join(decoded)


def _dsh_has_forbidden_segment(decoded):
    for token in decoded.split('-'):
        if not token:
            continue
        if token in ('.', '..'):
            return True
        probe = token.strip().rstrip(' .')
        if probe in ('.', '..') or _FORBIDDEN_WORKSPACE_PART.match(probe):
            return True
    return False


def _dsh_project_dir_status(name, allowed_workspaces, include_subworkspaces):
    parsed = _dsh_decode_project_name(name)
    if parsed is None:
        return 'outside_workspace'
    body, decoded = parsed
    if _dsh_has_forbidden_segment(decoded):
        return 'sensitive_workspace'
    body_key = body.upper()
    for workspace in allowed_workspaces:
        key = _dsh_project_key(workspace)[2:-2].upper()
        if body_key == key:
            return None
        if include_subworkspaces and body_key.startswith(key + '-') and len(body_key) > len(key) + 1:
            return None
    return 'outside_workspace'


def _dsh_allowed_project_dirs(root, allowed_workspaces, include_subworkspaces):
    if root is None or _is_symlink_or_reparse(root) or not root.is_dir():
        return []
    try:
        children = sorted(root.iterdir(), key=lambda path: path.name)
    except OSError:
        return []
    result = []
    for child in children:
        if _is_symlink_or_reparse(child) or not child.is_dir():
            continue
        if _dsh_project_dir_status(child.name, allowed_workspaces, include_subworkspaces) is None:
            result.append(child)
    return result


def _dsh_cached_path_matches(candidate, root, cid, allowed_workspaces, include_subworkspaces):
    try:
        path = Path(candidate)
    except (TypeError, ValueError):
        return False
    if (not path.is_absolute() or '..' in path.parts
            or path.name not in ('session.v4.jsonl', 'session.v4.jsonl.zstd')
            or path.parent.name != cid):
        return False
    project_dir = path.parent.parent
    if _path_key(project_dir.parent) != _path_key(root) or not _path_is_within(path, root):
        return False
    return _dsh_project_dir_status(project_dir.name, allowed_workspaces, include_subworkspaces) is None


def _dsh_config(entry, effective):
    include_subworkspaces = entry.get('include_subworkspaces', True)
    require(type(include_subworkspaces) is bool, 'CONFIG_INVALID', 'include_subworkspaces 必须为布尔值')
    session_root = entry.get('session_root')
    sessions_root = entry.get('sessions_root')
    workspace_value = entry.get('workspace')
    if sessions_root is not None:
        require(session_root is None, 'CONFIG_INVALID', 'DSH session_root 与 sessions_root 不能同时配置')
        anchors = tuple(effective)
        if workspace_value is not None:
            workspace = _workspace(workspace_value, effective)
            require(any(_path_is_within(workspace, root) for root in effective),
                    'CONFIG_INVALID', 'DSH 自动发现工作区不在授权列表内')
            anchors = (workspace,)
        root = _root(sessions_root, 'sessions_root')
        return dict(mode='sessions_root', root=root, root_path=Path(sessions_root),
                    anchors=anchors, include_subworkspaces=include_subworkspaces)
    require(session_root is not None, 'CONFIG_INVALID', 'DSH 自动发现需要 session_root 或 sessions_root')
    require(workspace_value is not None, 'CONFIG_INVALID', 'DSH 单目录发现需要 workspace')
    workspace = _workspace(workspace_value, effective)
    require(any(_path_is_within(workspace, root) for root in effective),
            'CONFIG_INVALID', 'DSH 自动发现工作区不在授权列表内')
    root = _root(session_root, 'session_root')
    expected = _dsh_project_key(workspace)
    require(Path(session_root).name == expected, 'CONFIG_INVALID', 'DSH sessions 目录与授权工作区不匹配')
    return dict(mode='session_root', root=root, root_path=Path(session_root),
                anchors=(workspace,), include_subworkspaces=False, workspace=workspace, expected=expected)


def _rule(template, cid, path):
    identity = [template['provider'], template['source_id'], str(path), template['project_id'], cid]
    return {**template, 'conversation_id': cid, 'path': str(path), 'sha256': None,
            'evidence_only': False, 'binding': digest(encode(identity))}


def _dsh(entry, stats, cache=None, allowed_workspaces=None):
    effective = ALLOWED['dsh'] if allowed_workspaces is None else allowed_workspaces
    config = _dsh_config(entry, effective)
    root = config['root']
    stats.update(candidates=0, discovered=0, skipped={}, cache_hits=0)
    if root is None:
        stats['skipped']['root_unavailable'] = 1
        return []
    rules, skipped = [], Counter()
    if config['mode'] == 'session_root':
        project_dirs = [root]
    else:
        project_dirs = []
        for child in sorted(root.iterdir(), key=lambda p: p.name):
            if _is_symlink_or_reparse(child) or not child.is_dir():
                skipped['not_directory'] += 1
                _skip_candidate(cache, entry, child, 'not_directory')
                continue
            reason = _dsh_project_dir_status(
                child.name, config['anchors'], config['include_subworkspaces'])
            if reason is not None:
                skipped[reason] += 1
                _skip_candidate(cache, entry, child, reason)
                continue
            project_dirs.append(child)
    raw_candidates = []
    for project_dir in project_dirs:
        for child in sorted(project_dir.iterdir(), key=lambda p: p.name):
            stats['candidates'] += 1
            if _is_symlink_or_reparse(child) or not child.is_dir():
                skipped['not_directory'] += 1
                _skip_candidate(cache, entry, child, 'not_directory')
                continue
            # DSH has used both bare UUIDs and the legacy session-<uuid> form.
            # Keep the directory name verbatim because the v4 header must match it.
            raw_cid = child.name
            identity = raw_cid[8:] if raw_cid.startswith('session-') else raw_cid
            try:
                cid = str(UUID(identity))
            except ValueError:
                skipped['invalid_id'] += 1
                _skip_candidate(cache, entry, child, 'invalid_id')
                continue
            if cid != identity or raw_cid != (('session-' + cid) if raw_cid.startswith('session-') else cid):
                skipped['invalid_id'] += 1
                _skip_candidate(cache, entry, child, 'invalid_id')
                continue
            cid = raw_cid
            # A session can have both forms. Prefer the readable JSONL and never
            # produce two rules for one conversation.
            candidates = [child / 'session.v4.jsonl', child / 'session.v4.jsonl.zstd']
            path = next((p for p in candidates if p.exists()), None)
            if path is None:
                skipped['no_session_file'] += 1
                _skip_candidate(cache, entry, child, 'no_session_file')
                continue
            raw_candidates.append((cid, path))
    by_cid = {}
    for cid, path in raw_candidates:
        existing = by_cid.get(cid)
        if existing is None:
            by_cid[cid] = path
            continue
        existing_jsonl = existing.name == 'session.v4.jsonl'
        candidate_jsonl = path.name == 'session.v4.jsonl'
        if ((not existing_jsonl and candidate_jsonl)
                or (existing_jsonl == candidate_jsonl and _path_key(path) < _path_key(existing))):
            by_cid[cid] = path
    for cid in sorted(by_cid):
        path = by_cid[cid]
        rule = _rule(entry, cid, path)
        key, witness, cacheable = _key(entry, cid, 'dsh'), None, False
        try:
            canonical = source_path(rule)
            witness = _stat_id(canonical)
            cacheable = witness is not None and canonical == path
            if cacheable and cache is not None:
                hit = cache.lookup(key, [witness])
                if hit is not None:
                    if hit['status'] == 'skip':
                        stats['cache_hits'] += 1
                        skipped[hit['skip_reason']] += 1
                        continue
                    if hit['rule'] == rule:
                        rules.append(rule)
                        stats['cache_hits'] += 1
                        continue
                    # A stored rule is only a proposal; mismatch falls through to full validation.
            meta = inspect_source(rule, with_hash=False)
            require(meta['status'] == 'ok', 'CONFIG_INVALID', 'DSH 会话头无效')
            # A valid v4 header is not enough: host-injected/tool-only logs can
            # expose zero ordinary history rows. Such a discovered empty source
            # must be skipped rather than failing the whole scheduled scan.
            has_rows = False
            seen_keys = set()
            for _, _, _, rows in read_groups(rule):
                for row in rows:
                    row_key = row.get('key')
                    require(isinstance(row_key, str) and row_key and row_key not in seen_keys
                            and row.get('role') in ROLES, 'CONFIG_INVALID', 'DSH 会话行标识或角色无效')
                    seen_keys.add(row_key)
                    if row['role'] in ('human', 'assistant', 'tool'):
                        has_rows = True
            require(has_rows, 'CONFIG_INVALID', 'DSH 会话没有可导入记录')
            require(witness is not None and _stat_id(canonical) == witness, 'SOURCE_CHANGED', 'DSH 来源在发现期间改变')
        except (OSError, ValueError, ServiceError):
            skipped['invalid_unreadable_or_no_importable_rows'] += 1
            if cache is not None and cacheable and _stat_id(canonical) == witness:
                cache.put(key, [witness], 'skip', 'invalid_unreadable_or_no_importable_rows')
            continue
        if cache is not None and cacheable:
            cache.put(key, [witness], 'rule', rule)
        rules.append(rule)
    stats['discovered'] = len(rules)
    stats['skipped'] = dict(sorted(skipped.items()))
    return rules


def _varint(data, offset):
    value = shift = 0
    while offset < len(data):
        byte = data[offset]
        offset += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, offset
        shift += 7
        if shift > 63:
            raise ValueError('invalid protobuf varint')
    raise ValueError('truncated protobuf varint')


def _fields(data):
    offset = 0
    while offset < len(data):
        tag, offset = _varint(data, offset)
        number, wire = tag >> 3, tag & 7
        if wire == 0:
            value, offset = _varint(data, offset)
        elif wire == 2:
            size, offset = _varint(data, offset)
            value = data[offset:offset + size]
            offset += size
            if len(value) != size:
                raise ValueError('truncated protobuf field')
        elif wire == 1:
            value, offset = data[offset:offset + 8], offset + 8
        elif wire == 5:
            value, offset = data[offset:offset + 4], offset + 4
        else:
            raise ValueError('unsupported protobuf wire type')
        if number <= 0:
            raise ValueError('invalid protobuf field')
        yield number, wire, value
    if offset != len(data):
        raise ValueError('protobuf field overrun')


def _workspace_uris(blob):
    """Read URIs from the authoritative trajectory_metadata_blob main message."""
    result = set()
    for number, wire, value in _fields(blob):
        if number != 1 or wire != 2:
            continue
        for child_number, child_wire, child in _fields(value):
            if child_number == 1 and child_wire == 2 and child.startswith(b'file:///'):
                parsed = urlparse(child.decode('utf-8'))
                if parsed.scheme != 'file' or parsed.netloc:
                    continue
                text = unquote(parsed.path)
                if re.match(r'^/[A-Za-z]:/', text):
                    text = text[1:]
                raw = str(Path(text).resolve()).replace('/', '\\').rstrip('\\')
                # A bare drive is an ancestor container, not evidence that a
                # private directory is an authorized research workspace.
                if not re.match(r'^[A-Za-z]:\\?$', raw):
                    result.add(raw)
    return result


def _ro_db(path):
    uri = path.as_uri() + '?mode=ro&immutable=1'
    db = sqlite3.connect(uri, uri=True)
    db.execute('PRAGMA query_only=ON')
    return db


def _extract_file_uri_path(uri):
    parsed = urlparse(uri)
    if parsed.scheme != 'file' or parsed.netloc:
        return None
    text = unquote(parsed.path)
    if re.match(r'^/[A-Za-z]:/', text):
        text = text[1:]
    raw = _normalize_path_str(Path(text).resolve())
    if re.match(r'^[A-Za-z]:\\?$', raw):
        return None
    return raw


def _collect_path_candidate(raw, result):
    if not isinstance(raw, str) or not raw.strip():
        return
    val = raw.strip().strip('`"\'')
    if val.lower().startswith('file:///'):
        extracted = _extract_file_uri_path(val)
        if extracted:
            result.add(extracted)
        return
    if val.startswith('\\\\?\\'):
        val = val[4:]
    try:
        p = Path(val)
        if not p.is_absolute() or '..' in p.parts:
            return
        norm = _normalize_path_str(p.resolve())
        if not re.match(r'^[A-Za-z]:\\?$', norm) and Path(norm).parent != Path(norm):
            result.add(norm)
    except OSError:
        return


def _transcript_workspaces(transcript_path):
    """Extract workspace paths from Antigravity/Antigravity-CLI transcript JSONL (fail-closed)."""
    result = set()
    with closing(jsonl_events(transcript_path)) as events:
        for idx, (_, event) in enumerate(events):
            if idx >= 120:
                break
            if not isinstance(event, dict):
                continue
            containers = [event]
            meta = event.get('metadata')
            if isinstance(meta, dict):
                containers.append(meta)
            for obj in containers:
                for key in ('workspace', 'cwd', 'working_directory', 'workspace_uri', 'workspace_path'):
                    _collect_path_candidate(obj.get(key), result)
                for key in ('workspaces', 'workspace_uris'):
                    vals = obj.get(key)
                    if isinstance(vals, list):
                        for item in vals:
                            _collect_path_candidate(item, result)
            content = event.get('content')
            if isinstance(content, str) and content:
                for match in _FILE_URI_RE.findall(content):
                    _collect_path_candidate(match, result)
                for match in _WORKSPACE_TAG_RE.findall(content):
                    _collect_path_candidate(match, result)
                for match in _WORKSPACE_KV_RE.findall(content):
                    _collect_path_candidate(match.rstrip('.,;:)）]'), result)
    return result


def _antigravity(entry, stats, cache=None, allowed_workspaces=None, allow_implicit_workspaces=False):
    effective = ALLOWED['antigravity'] if allowed_workspaces is None else allowed_workspaces
    raw_workspaces = entry.get('workspaces')
    if raw_workspaces is None and allow_implicit_workspaces:
        workspaces = list(effective)
    else:
        require(isinstance(raw_workspaces, list), 'CONFIG_INVALID', 'Antigravity 工作区配置无效')
        workspaces = [_workspace(w, effective) for w in raw_workspaces]
    require(workspaces and all(any(_path_is_within(w, root) for root in effective) for w in workspaces),
            'CONFIG_INVALID', 'Antigravity 自动发现仅允许经核准研发工作区')
    conv_raw = entry.get('conversations_root')
    conversations = _root(conv_raw, 'conversations_root') if conv_raw is not None else None
    brain = _root(entry['brain_root'], 'brain_root')
    stats.update(candidates=0, discovered=0, skipped={}, cache_hits=0)
    if brain is None or (conv_raw is not None and conversations is None):
        stats['skipped']['root_unavailable'] = 1
        return []
    rules, skipped = [], Counter()
    allowed = [Path(w) for w in workspaces]

    if conversations is not None:
        for db_path in sorted(conversations.glob('*.db'), key=lambda p: p.name):
            stats['candidates'] += 1
            try:
                cid = str(UUID(db_path.stem))
            except ValueError:
                skipped['invalid_id'] += 1
                _skip_candidate(cache, entry, db_path, 'invalid_id')
                continue
            if cid != db_path.stem or db_path.is_symlink() or not db_path.is_file():
                skipped['invalid_db'] += 1
                _skip_candidate(cache, entry, db_path, 'invalid_db')
                continue
            db_witness = _stat_id(db_path)
            if db_witness is None or db_witness['path'] != str(db_path):
                skipped['invalid_db'] += 1
                continue
            transcript = brain / cid / '.system_generated' / 'logs' / 'transcript.jsonl'
            transcript_witness = _stat_id(transcript) if transcript.exists() else None
            witnesses = [transcript_witness, db_witness] if transcript_witness is not None else [db_witness]
            key = _key(entry, cid, 'antigravity')
            if cache is not None:
                hit = cache.lookup(key, witnesses)
                if hit is not None:
                    if hit['status'] == 'skip':
                        skipped[hit['skip_reason']] += 1
                        stats['cache_hits'] += 1
                        continue
                    rule = _rule(entry, cid, transcript)
                    try:
                        require(transcript_witness is not None and hit['rule'] == rule, 'CONFIG_INVALID', '缓存规则不符')
                        canonical = source_path(rule)
                        require(_stat_id(canonical) == transcript_witness, 'SOURCE_CHANGED', '转录在发现期间改变')
                    except (OSError, ValueError, ServiceError):
                        pass  # Do not trust or cache an inconsistent hit; run full validation below.
                    else:
                        rules.append(rule)
                        stats['cache_hits'] += 1
                        continue
            try:
                with closing(_ro_db(db_path)) as db:
                    rows = db.execute("SELECT data FROM trajectory_metadata_blob WHERE id='main'").fetchall()
                if len(rows) != 1 or not isinstance(rows[0][0], bytes):
                    raise ValueError('missing authoritative metadata')
                uris = _workspace_uris(rows[0][0])
                require(_stat_id(db_path) == db_witness, 'SOURCE_CHANGED', '工作区元数据在发现期间改变')
            except (OSError, sqlite3.Error, ValueError, UnicodeError):
                skipped['unprovable_workspace'] += 1
                if cache is not None:
                    cache.put(key, witnesses, 'skip', 'unprovable_workspace')
                continue
            except ServiceError:
                skipped['unprovable_workspace'] += 1
                continue
            paths = [Path(uri) for uri in uris]
            inside = [p for p in paths if any(_path_is_within(p, root) for root in allowed)]
            outside = [p for p in paths if not any(_path_is_within(p, root) for root in allowed)]
            if not inside or outside:
                skipped['outside_or_mixed_workspace'] += 1
                if cache is not None:
                    cache.put(key, witnesses, 'skip', 'outside_or_mixed_workspace')
                continue
            if transcript_witness is None:
                skipped['no_transcript'] += 1
                if cache is not None:
                    cache.put(key, [db_witness], 'skip', 'no_transcript')
                continue
            rule = _rule(entry, cid, transcript)
            try:
                meta = inspect_source(rule, with_hash=False)
                require(meta['status'] == 'ok', 'CONFIG_INVALID', 'Antigravity 转录无效')
                require(_stat_id(transcript) == transcript_witness, 'SOURCE_CHANGED', '转录在发现期间改变')
            except (OSError, ValueError, ServiceError):
                skipped['invalid_or_unreadable'] += 1
                if cache is not None:
                    cache.put(key, [transcript_witness, db_witness], 'skip', 'invalid_or_unreadable')
                continue
            if cache is not None:
                cache.put(key, witnesses, 'rule', rule)
            rules.append(rule)
    else:
        # Brain-only discovery (e.g. antigravity-cli): enumerate brain/<uuid>/.system_generated/logs/transcript.jsonl
        for child in sorted(brain.iterdir(), key=lambda p: p.name):
            stats['candidates'] += 1
            if child.is_symlink() or not child.is_dir():
                skipped['not_directory'] += 1
                _skip_candidate(cache, entry, child, 'not_directory')
                continue
            try:
                cid = str(UUID(child.name))
            except ValueError:
                skipped['invalid_id'] += 1
                _skip_candidate(cache, entry, child, 'invalid_id')
                continue
            if cid != child.name:
                skipped['invalid_id'] += 1
                _skip_candidate(cache, entry, child, 'invalid_id')
                continue
            transcript = child / '.system_generated' / 'logs' / 'transcript.jsonl'
            transcript_witness = _stat_id(transcript) if transcript.exists() else None
            if transcript_witness is None:
                skipped['no_transcript'] += 1
                _skip_candidate(cache, entry, child, 'no_transcript')
                continue
            sibling_db = brain.parent / 'conversations' / f'{cid}.db'
            db_witness = _stat_id(sibling_db) if sibling_db.exists() else None
            witnesses = [transcript_witness, db_witness] if db_witness is not None else [transcript_witness]
            key = _key(entry, cid, 'antigravity')
            if cache is not None:
                hit = cache.lookup(key, witnesses)
                if hit is not None:
                    if hit['status'] == 'skip':
                        skipped[hit['skip_reason']] += 1
                        stats['cache_hits'] += 1
                        continue
                    rule = _rule(entry, cid, transcript)
                    try:
                        require(hit['rule'] == rule, 'CONFIG_INVALID', '缓存规则不符')
                        canonical = source_path(rule)
                        require(_stat_id(canonical) == transcript_witness, 'SOURCE_CHANGED', '转录在发现期间改变')
                    except (OSError, ValueError, ServiceError):
                        pass
                    else:
                        rules.append(rule)
                        stats['cache_hits'] += 1
                        continue
            try:
                if db_witness is not None:
                    with closing(_ro_db(sibling_db)) as db:
                        rows = db.execute("SELECT data FROM trajectory_metadata_blob WHERE id='main'").fetchall()
                    if len(rows) != 1 or not isinstance(rows[0][0], bytes):
                        raise ValueError('missing authoritative metadata')
                    uris = _workspace_uris(rows[0][0])
                    require(_stat_id(sibling_db) == db_witness, 'SOURCE_CHANGED', '工作区元数据在发现期间改变')
                else:
                    uris = _transcript_workspaces(transcript)
            except (OSError, sqlite3.Error, ValueError, UnicodeError):
                skipped['unprovable_workspace'] += 1
                if cache is not None:
                    cache.put(key, witnesses, 'skip', 'unprovable_workspace')
                continue
            except ServiceError:
                skipped['unprovable_workspace'] += 1
                continue
            paths = [Path(uri) for uri in uris]
            if not paths:
                skipped['unprovable_workspace'] += 1
                if cache is not None:
                    cache.put(key, witnesses, 'skip', 'unprovable_workspace')
                continue
            inside = [p for p in paths if any(_path_is_within(p, root) for root in allowed)]
            outside = [p for p in paths if not any(_path_is_within(p, root) for root in allowed)]
            if not inside or outside:
                skipped['outside_or_mixed_workspace'] += 1
                if cache is not None:
                    cache.put(key, witnesses, 'skip', 'outside_or_mixed_workspace')
                continue
            rule = _rule(entry, cid, transcript)
            try:
                meta = inspect_source(rule, with_hash=False)
                require(meta['status'] == 'ok', 'CONFIG_INVALID', 'Antigravity 转录无效')
                require(_stat_id(transcript) == transcript_witness, 'SOURCE_CHANGED', '转录在发现期间改变')
            except (OSError, ValueError, ServiceError):
                skipped['invalid_or_unreadable'] += 1
                if cache is not None:
                    cache.put(key, witnesses, 'skip', 'invalid_or_unreadable')
                continue
            if cache is not None:
                cache.put(key, witnesses, 'rule', rule)
            rules.append(rule)
    stats['discovered'] = len(rules)
    stats['skipped'] = dict(sorted(skipped.items()))
    return rules


def _codex(entry, stats, cache=None, allowed_workspaces=None, allow_implicit_workspaces=False):
    effective = ALLOWED['codex'] if allowed_workspaces is None else allowed_workspaces
    raw_workspaces = entry.get('workspaces')
    if raw_workspaces is None and allow_implicit_workspaces:
        workspaces = list(effective)
    else:
        require(isinstance(raw_workspaces, list), 'CONFIG_INVALID', 'Codex 工作区配置无效')
        workspaces = [_workspace(w, effective) for w in raw_workspaces]
    require(workspaces and all(any(_path_is_within(w, root) for root in effective) for w in workspaces),
            'CONFIG_INVALID', 'Codex 自动发现仅允许经核准研发工作区')
    root = _root(entry['sessions_root'], 'sessions_root')
    stats.update(candidates=0, discovered=0, cache_hits=0, skipped={})
    if root is None:
        stats['skipped']['root_unavailable'] = 1
        return []
    allowed = [Path(w) for w in workspaces]
    by_cid = {}
    stack = [root]
    while stack:
        current = stack.pop()
        for child in sorted(current.iterdir(), key=lambda p: p.name):
            if child.is_symlink():
                continue
            if child.is_dir():
                stack.append(child)
                continue
            if not child.is_file():
                continue
            match = _CODEX_FILENAME_RE.match(child.name)
            if not match:
                continue
            cid = match.group(1).lower()
            try:
                if str(UUID(cid)) != cid:
                    continue
            except ValueError:
                continue
            existing = by_cid.get(cid)
            if existing is None or (existing.suffix.lower() != '.jsonl' and child.suffix.lower() == '.jsonl'):
                by_cid[cid] = child
    rules, skipped = [], Counter()
    for cid in sorted(by_cid):
        path = by_cid[cid]
        stats['candidates'] += 1
        rule = _rule(entry, cid, path)
        key, witness, cacheable = _key(entry, cid, 'codex'), None, False
        try:
            canonical = source_path(rule)
            witness = _stat_id(canonical)
            cacheable = witness is not None and canonical == path
            if cacheable and cache is not None:
                hit = cache.lookup(key, [witness])
                if hit is not None:
                    if hit['status'] == 'skip':
                        stats['cache_hits'] += 1
                        skipped[hit['skip_reason']] += 1
                        continue
                    if hit['rule'] == rule:
                        rules.append(rule)
                        stats['cache_hits'] += 1
                        continue
            with closing(jsonl_events(canonical)) as events:
                first = next(events, None)
            if first is None:
                raise ValueError('Codex 会话为空')
            _, ev0 = first
            payload = ev0.get('payload') if isinstance(ev0, dict) else None
            if ev0.get('type') != 'session_meta' or not isinstance(payload, dict) or payload.get('id') != cid:
                raise ValueError('Codex 头部会话无效')
            if isinstance(payload.get('source'), dict):
                skipped['subagent_session'] += 1
                if cache is not None and cacheable and _stat_id(canonical) == witness:
                    cache.put(key, [witness], 'skip', 'subagent_session')
                continue
            raw_cwd = payload.get('cwd')
            if not isinstance(raw_cwd, str) or not raw_cwd.strip():
                skipped['unprovable_workspace'] += 1
                if cache is not None and cacheable and _stat_id(canonical) == witness:
                    cache.put(key, [witness], 'skip', 'unprovable_workspace')
                continue
            clean_cwd = raw_cwd[4:] if raw_cwd.startswith('\\\\?\\') else raw_cwd
            cwd_path = Path(clean_cwd).resolve()
            if not any(_path_is_within(cwd_path, allowed_root) for allowed_root in allowed):
                skipped['outside_workspace'] += 1
                if cache is not None and cacheable and _stat_id(canonical) == witness:
                    cache.put(key, [witness], 'skip', 'outside_workspace')
                continue
            meta = inspect_source(rule, with_hash=False)
            require(meta['status'] == 'ok', 'CONFIG_INVALID', 'Codex 会话头无效')
            has_rows = False
            seen_keys = set()
            for _, _, _, rows in read_groups(rule):
                for row in rows:
                    row_key = row.get('key')
                    require(isinstance(row_key, str) and row_key and row_key not in seen_keys
                            and row.get('role') in ROLES, 'CONFIG_INVALID', 'Codex 会话行标识或角色无效')
                    seen_keys.add(row_key)
                    if row['role'] in ('human', 'assistant', 'tool'):
                        has_rows = True
            require(has_rows, 'CONFIG_INVALID', 'Codex 会话没有可导入记录')
            require(witness is not None and _stat_id(canonical) == witness, 'SOURCE_CHANGED', 'Codex 来源在发现期间改变')
        except (OSError, ValueError, ServiceError):
            skipped['invalid_unreadable_or_no_importable_rows'] += 1
            if cache is not None and cacheable and _stat_id(canonical) == witness:
                cache.put(key, [witness], 'skip', 'invalid_unreadable_or_no_importable_rows')
            continue
        if cache is not None and cacheable:
            cache.put(key, [witness], 'rule', rule)
        rules.append(rule)
    stats['discovered'] = len(rules)
    stats['skipped'] = dict(sorted(skipped.items()))
    return rules


def expand(config, *, cache_root=None, config_sha256=None):
    """Expand optional discovery specifications into ordinary hardened rules."""
    global_allowed = resolve_allowed_workspaces(config.get('allowed_workspaces'))
    entries = config.get('discovery', [])
    require(isinstance(entries, list) and len(entries) <= 64, 'CONFIG_INVALID', '自动发现配置须为受控数组')
    cache = None
    if cache_root is not None:
        require(isinstance(config_sha256, str) and re.fullmatch(r'[a-f0-9]{64}', config_sha256) is not None,
                'CONFIG_INVALID', '发现缓存需要绑定配置摘要')
        cache = _Cache(cache_root, config_sha256)
    rules, reports, keys = [], [], set()
    for row in entries:
        require(isinstance(row, dict), 'CONFIG_INVALID', '自动发现条目无效')
        allowed_fields = {'provider', 'source_id', 'project_id', 'permission_scope', 'enabled', 'workspace',
                          'session_root', 'sessions_root', 'include_subworkspaces', 'workspaces', 'allowed_workspaces',
                          'brain_root', 'conversations_root'}
        require(set(row) <= allowed_fields and set(row) >= {'provider', 'source_id', 'project_id', 'permission_scope'},
                'CONFIG_INVALID', '自动发现条目包含未知字段')
        require(type(row.get('enabled', True)) is bool, 'CONFIG_INVALID', '自动发现 enabled 必须为布尔值')
        provider, sid, project = row.get('provider'), row.get('source_id'), row.get('project_id')
        require(provider in ALLOWED and isinstance(sid, str) and IDENTIFIER.fullmatch(sid)
                and isinstance(project, str) and IDENTIFIER.fullmatch(project)
                and row.get('permission_scope') in ('local', 'local_audit'),
                'CONFIG_INVALID', '自动发现来源、项目或权限范围无效')
        require((provider, sid) not in keys, 'CONFIG_INVALID', '同一 provider 内自动发现 source_id 必须唯一')
        keys.add((provider, sid))
        if row.get('enabled', True) is False:
            continue
        effective_allowed = effective_allowed_workspaces(provider, row, global_allowed)
        explicit_allowed = row.get('allowed_workspaces') is not None or global_allowed is not None
        template = {k: row[k] for k in ('provider', 'source_id', 'project_id', 'permission_scope')}
        stats = {}
        if provider == 'dsh':
            found = _dsh({**template, 'workspace': row.get('workspace'),
                          'session_root': row.get('session_root'),
                          'sessions_root': row.get('sessions_root'),
                          'include_subworkspaces': row.get('include_subworkspaces', True)},
                         stats, cache, allowed_workspaces=effective_allowed)
        elif provider == 'codex':
            found = _codex({**template, 'workspaces': row.get('workspaces'), 'sessions_root': row.get('sessions_root')},
                           stats, cache, allowed_workspaces=effective_allowed,
                           allow_implicit_workspaces=explicit_allowed)
        else:
            found = _antigravity({**template, 'workspaces': row.get('workspaces'),
                                  'brain_root': row.get('brain_root'),
                                  'conversations_root': row.get('conversations_root')},
                                 stats, cache, allowed_workspaces=effective_allowed,
                                 allow_implicit_workspaces=explicit_allowed)
        rules.extend(found)
        reports.append({**template, **({k: row[k] for k in ('workspace', 'workspaces', 'allowed_workspaces') if k in row}),
                        **stats, 'discovered_ids': [r['conversation_id'] for r in found]})
    bindings = [r['binding'] for r in rules]
    require(len(bindings) == len(set(bindings)), 'CONFIG_INVALID', '自动发现产生重复绑定')
    if cache is not None:
        cache.save()
    return rules, reports
