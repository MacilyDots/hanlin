"""Read-only adapter for authorized Gemini CLI chat session JSON files."""

import json
import re

from ._common import stamp

_ROLE_MAP = {
    'user': 'human',
    'human': 'human',
    'gemini': 'assistant',
    'model': 'assistant',
    'assistant': 'assistant',
    'tool': 'tool',
    'function': 'tool',
    'system': 'system',
    'info': 'system',
    'warning': 'system',
}
_FILENAME_RE = re.compile(r'^(?:session-)?([A-Za-z0-9._-]+)\.json$', re.I)


def _load(path):
    with path.open('rb') as stream:
        data = json.load(stream)
    if not isinstance(data, dict) or not isinstance(data.get('messages'), list):
        raise ValueError('Gemini CLI 会话 JSON 缺少 messages 数组')
    return data


def _session_id(path, data):
    raw_id = data.get('sessionId') or data.get('id')
    if isinstance(raw_id, str) and raw_id.strip():
        return raw_id.strip()
    match = _FILENAME_RE.match(path.name)
    return match.group(1) if match else path.stem


def _content_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str) and item:
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get('text')
                if isinstance(text, str) and text:
                    parts.append(text)
        return '\n'.join(parts)
    if isinstance(content, dict):
        text = content.get('text')
        return text if isinstance(text, str) else ''
    return ''


def probe(path, rule):
    data = _load(path)
    required = rule.get('conversation_id')
    sid = _session_id(path, data)
    if required is not None and sid != required:
        raise ValueError('Gemini CLI 会话 ID 与白名单不匹配')


def _messages(data):
    seq = 0
    for idx, msg in enumerate(data.get('messages') or []):
        if not isinstance(msg, dict):
            continue
        raw_role = str(msg.get('type') or msg.get('role') or '').lower()
        text = _content_text(msg.get('content'))
        if not text:
            continue
        seq += 1
        role = _ROLE_MAP.get(raw_role, 'unknown')
        msg_id = msg.get('id')
        key = f'id:{msg_id}' if isinstance(msg_id, str) and msg_id else f'idx:{idx}'
        ref = dict(kind='gemini_cli_json', index=idx, raw_role=raw_role)
        yield dict(
            key=key,
            message_id=msg_id if isinstance(msg_id, str) else None,
            parent_key=None,
            parent_message_id=None,
            seq=seq,
            main_seq=seq,
            role=role,
            timestamp=stamp(msg.get('timestamp')),
            changed=None,
            content=text,
            kind=raw_role or 'message',
            ref=ref,
        )


def groups(path, rule):
    data = _load(path)
    sid = _session_id(path, data)
    if rule.get('conversation_id') in (None, sid):
        title = data.get('summary') or rule.get('description')
        yield sid, title if isinstance(title, str) else None, _messages(data)
