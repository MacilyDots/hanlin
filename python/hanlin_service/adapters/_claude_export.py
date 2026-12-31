"""Read-only adapter for official Claude.ai export archives (zip / conversations.json)."""

import json
from pathlib import PurePosixPath
import re
from zipfile import ZipFile

from ._common import stamp

_SHARD = re.compile(r'conversations(?:-\d+)?\.json\Z', re.I)
_ROLE_MAP = {
    'human': 'human',
    'user': 'human',
    'assistant': 'assistant',
    'tool': 'tool',
    'system': 'system',
}


def _shards(archive):
    found = [
        info for info in archive.infolist()
        if not info.is_dir() and _SHARD.fullmatch(PurePosixPath(info.filename).name)
    ]
    if not found:
        raise ValueError('Claude 导出 ZIP 缺少 conversations.json 成员')
    if len({info.filename for info in found}) != len(found):
        raise ValueError('Claude 导出 ZIP 的会话成员名重复')
    if any(info.flag_bits & 1 for info in found):
        raise ValueError('Claude 导出 ZIP 的会话成员已加密')
    return found


def _sessions(path):
    if path.suffix.lower() == '.zip':
        with ZipFile(path) as archive:
            for info in _shards(archive):
                with archive.open(info) as stream:
                    values = json.load(stream)
                if not isinstance(values, list):
                    raise ValueError('Claude 导出 ZIP 的会话成员应为数组')
                for idx, conv in enumerate(values):
                    yield conv, dict(kind='claude_export_zip', member=info.filename, pointer=f'/{idx}')
        return
    with path.open('rb') as stream:
        data = json.load(stream)
    if isinstance(data, list):
        for idx, conv in enumerate(data):
            yield conv, dict(kind='claude_export_json', pointer=f'/{idx}')
        return
    if isinstance(data, dict) and isinstance(data.get('chat_messages'), list):
        yield data, dict(kind='claude_export_json', pointer='')
        return
    raise ValueError('Claude 导出 JSON 应为会话数组或含 chat_messages 的对象')


def _message_text(msg):
    text = msg.get('text')
    if isinstance(text, str) and text:
        return text
    content = msg.get('content')
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get('type') == 'text' and isinstance(block.get('text'), str):
                parts.append(block['text'])
        return '\n'.join(parts)
    return ''


def probe(path, rule):
    required = rule.get('conversation_id')
    found = False
    for conv, _ in _sessions(path):
        if not isinstance(conv, dict):
            raise ValueError('Claude 导出会话应为对象')
        cid = conv.get('uuid') or conv.get('id')
        if required is not None and cid != required:
            continue
        if not isinstance(conv.get('chat_messages'), list):
            raise ValueError('Claude 导出会话缺少 chat_messages 数组')
        found = True
    if required is not None and not found:
        raise ValueError('Claude 导出缺少授权会话')


def _messages(conv, ref):
    seq = 0
    for idx, msg in enumerate(conv.get('chat_messages') or []):
        if not isinstance(msg, dict):
            continue
        text = _message_text(msg)
        if not text:
            continue
        seq += 1
        sender = str(msg.get('sender') or msg.get('role') or '').lower()
        role = _ROLE_MAP.get(sender, 'unknown')
        msg_id = msg.get('uuid') or msg.get('id')
        key = f'uuid:{msg_id}' if isinstance(msg_id, str) and msg_id else f'idx:{idx}'
        location = {**ref, 'pointer': f"{ref['pointer']}/chat_messages/{idx}", 'raw_role': sender}
        yield dict(
            key=key,
            message_id=msg_id if isinstance(msg_id, str) else None,
            parent_key=None,
            parent_message_id=None,
            seq=seq,
            main_seq=seq,
            role=role,
            timestamp=stamp(msg.get('created_at')),
            changed=stamp(msg.get('updated_at')),
            content=text,
            kind=sender or 'message',
            ref=location,
        )


def groups(path, rule):
    for conv, ref in _sessions(path):
        cid = conv.get('uuid') or conv.get('id')
        if isinstance(cid, str) and cid and rule.get('conversation_id') in (None, cid):
            title = conv.get('name') or conv.get('title')
            yield cid, title if isinstance(title, str) else None, _messages(conv, ref)
