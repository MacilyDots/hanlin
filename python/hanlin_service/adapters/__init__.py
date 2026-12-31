"""Read-only adapters for explicitly authorized local session files.

Groups expose original rows for hashing and trace verification. Callers apply
redaction before persisting or exposing source text and metadata.
"""

from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
import os
from pathlib import Path
import re
import stat
from zipfile import BadZipFile

from . import (
    _antigravity,
    _chatgpt,
    _claude_code,
    _claude_export,
    _cline,
    _codex,
    _cursor,
    _dot,
    _dsh,
    _gemini_cli,
)
from ._common import ROLES, clean, digest, encode, fingerprint, scrub


PROVIDERS = (
    'chatgpt_official',
    'chatgpt_incremental',
    'dot',
    'dsh',
    'antigravity',
    'codex',
    'claude_code',
    'gemini_cli',
    'cline',
    'claude_export',
    'cursor',
)
__all__ = (
    'PROVIDERS', 'ROLES', 'clean', 'scrub', 'encode', 'digest', 'fingerprint',
    'source_path', 'inspect_source', 'read_groups', 'register_adapter', 'registered_providers',
)

_SENSITIVE_COMPONENTS = frozenset((
    'network', 'credentials', 'payments', 'cache', 'code cache', 'gpucache', 'browser cache',
    '.ssh', '.aws', '.gnupg',
))


@dataclass(frozen=True)
class _Adapter:
    formats: Mapping[str, str]
    read: Callable
    probe: Callable
    check_path: Callable | None
    requires_conversation_id: bool


_ADAPTERS: dict[str, _Adapter] = {}


def register_adapter(provider, *, formats, read, probe, check_path=None, requires_conversation_id=False):
    """Register callbacks explicitly from trusted Python application code.

    Formats maps final suffixes (e.g. '.json') to reported format names.
    Callbacks accept (canonical Path, rule). read yields (cid, title, rows)
    and probe checks the source format and its scope-specific metadata.
    Rows use the read_groups contract. Use registered_providers() for
    validation after registration at application startup.
    """
    if not isinstance(provider, str) or not re.fullmatch(r'[a-z][a-z0-9_]*', provider):
        raise ValueError('适配器 provider 名称无效')
    if provider in _ADAPTERS:
        raise ValueError('适配器 provider 已注册')
    if not formats or any(not isinstance(suffix, str) or not re.fullmatch(r'\.[a-z0-9]+', suffix)
                          or not isinstance(name, str) or not name for suffix, name in formats.items()):
        raise ValueError('适配器格式映射无效')
    if not callable(read) or not callable(probe) or (check_path is not None and not callable(check_path)):
        raise ValueError('适配器需要可调用的读取和检查函数')
    _ADAPTERS[provider] = _Adapter(dict(formats), read, probe, check_path, requires_conversation_id)


def registered_providers():
    return tuple(_ADAPTERS)


for _provider in PROVIDERS[:2]:
    register_adapter(_provider, formats={'.zip': 'chatgpt_zip', '.json': 'chatgpt_json'},
                     read=_chatgpt.groups, probe=_chatgpt.probe)
register_adapter('dot', formats={'.zip': 'dot_zip', '.json': 'dot_json', '.md': 'dot_md'},
                 read=_dot.groups, probe=_dot.probe, requires_conversation_id=True)
register_adapter('dsh', formats={'.jsonl': 'dsh_jsonl', '.zstd': 'dsh_jsonl_zstd'},
                 read=_dsh.groups, probe=_dsh.probe, check_path=_dsh.check_path, requires_conversation_id=True)
register_adapter('antigravity', formats={'.jsonl': 'antigravity_jsonl'},
                 read=_antigravity.groups, probe=_antigravity.probe, check_path=_antigravity.check_path,
                 requires_conversation_id=True)
register_adapter('codex', formats={'.jsonl': 'codex_jsonl', '.zst': 'codex_jsonl_zst', '.zstd': 'codex_jsonl_zstd'},
                 read=_codex.groups, probe=_codex.probe, check_path=_codex.check_path,
                 requires_conversation_id=True)
register_adapter('claude_code', formats={'.jsonl': 'claude_code_jsonl', '.zst': 'claude_code_jsonl_zst', '.zstd': 'claude_code_jsonl_zstd'},
                 read=_claude_code.groups, probe=_claude_code.probe, check_path=_claude_code.check_path,
                 requires_conversation_id=True)
register_adapter('gemini_cli', formats={'.json': 'gemini_cli_json'},
                 read=_gemini_cli.groups, probe=_gemini_cli.probe,
                 requires_conversation_id=False)
register_adapter('cline', formats={'.json': 'cline_json'},
                 read=_cline.groups, probe=_cline.probe, check_path=_cline.check_path,
                 requires_conversation_id=True)
register_adapter('claude_export', formats={'.zip': 'claude_export_zip', '.json': 'claude_export_json'},
                 read=_claude_export.groups, probe=_claude_export.probe,
                 requires_conversation_id=False)
register_adapter('cursor', formats={'.vscdb': 'cursor_vscdb', '.sqlite': 'cursor_sqlite', '.db': 'cursor_db'},
                 read=_cursor.groups, probe=_cursor.probe,
                 requires_conversation_id=False)


def _adapter(rule):
    provider = rule.get('provider')
    if not isinstance(provider, str) or provider not in _ADAPTERS:
        raise ValueError('来源 provider 未注册')
    return _ADAPTERS[provider]


def _sensitive(path):
    for part in path.parts[1:]:
        name = part.lower().rstrip(' .')
        if ('cookie' in name or name in _SENSITIVE_COMPONENTS
                or name.startswith(('login data', 'web data'))):
            return True
    return False


def source_path(rule: dict) -> Path:
    """Return the canonical regular file inside the rule's local source scope."""
    adapter = _adapter(rule)
    cid = rule.get('conversation_id')
    if (cid is not None or adapter.requires_conversation_id) and (not isinstance(cid, str) or not cid):
        raise ValueError('来源需要有效的会话级白名单')
    if rule.get('permission_scope', 'local') not in ('local', 'local_audit'):
        raise ValueError('来源授权范围必须是 local 或 local_audit')
    try:
        raw = Path(rule['path'])
    except (KeyError, TypeError) as exc:
        raise ValueError('白名单路径无效') from exc
    if (not raw.is_absolute() or raw.anchor.startswith(('\\\\', '//')) or '..' in raw.parts
            or (os.name == 'nt' and any(':' in part for part in raw.parts[1:]))):
        raise ValueError('白名单路径必须是本地绝对路径')
    if _sensitive(raw):
        raise ValueError('来源位于排除的敏感数据路径')
    if raw.suffix.lower() not in adapter.formats:
        raise ValueError('来源文件格式未获该 provider 支持')
    for component in (*reversed(raw.parents), raw):
        attributes = component.lstat()
        if stat.S_ISLNK(attributes.st_mode) or (
            getattr(attributes, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise ValueError('白名单路径包含符号链接或重解析点')
    real = raw.resolve(strict=True)
    if real != raw or not stat.S_ISREG(attributes.st_mode):
        raise ValueError('白名单路径重定向或不是文件')
    if _sensitive(real):
        raise ValueError('来源位于排除的敏感数据路径')
    if adapter.check_path is not None:
        adapter.check_path(real, rule)
    return real


@contextmanager
def _source_errors():
    try:
        yield
    except (BadZipFile, EOFError, KeyError, IndexError, TypeError, AttributeError,
            OverflowError, NotImplementedError, RecursionError) as exc:
        raise ValueError('来源数据格式无效或不受支持') from exc


def inspect_source(rule: dict, *, with_hash=True) -> dict:
    """Probe readable format metadata and optionally fingerprint the whole file.

    Full row validation takes place during iteration. Invalid scope or format
    raises ValueError, and inaccessible sources raise OSError.
    """
    path = source_path(rule)
    adapter = _adapter(rule)
    before = path.stat()
    with _source_errors():
        adapter.probe(path, rule)
    result = dict(path=str(path), provider=rule['provider'], format=adapter.formats[path.suffix.lower()],
                  status='ok', size=before.st_size, mtime_ns=before.st_mtime_ns)
    if with_hash:
        result['sha256'] = fingerprint(path)
    after = path.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns) or not os.path.samestat(before, after):
        raise OSError('来源在检查期间发生变化')
    return result


def _rows(rows):
    with _source_errors():
        yield from rows


def read_groups(rule: dict) -> Iterator[tuple]:
    """Yield (conversation_id, title, configured project_id, iterable of rows).

    Rows contain key, message_id, parent_key, parent_message_id, seq, main_seq,
    role, timestamp, changed, content, kind and ref. Roles come from ROLES.
    Timestamps are UTC ISO 8601 strings or None. Optional message metadata
    and text use None, and ref holds the provider's physical locator.
    """
    path = source_path(rule)
    adapter = _adapter(rule)
    project = rule.get('project_id')
    with _source_errors():
        for cid, title, rows in adapter.read(path, rule):
            if not isinstance(cid, str) or not cid:
                raise ValueError('适配器返回无效的会话标识')
            if rule.get('conversation_id') in (None, cid):
                yield cid, title, project, _rows(rows)
