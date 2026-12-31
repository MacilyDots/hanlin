"""Official exports and incremental archives share the ChatGPT graph format."""

import json
from pathlib import PurePosixPath
import re
from zipfile import ZipFile

from ._common import pointer, stamp


_SHARD = re.compile(r'conversations(?:-\d+)?\.json\Z', re.I)
_ROLES = {'user': 'human', 'assistant': 'assistant', 'tool': 'tool', 'system': 'system'}


def _shards(archive):
    found = [info for info in archive.infolist()
             if not info.is_dir() and _SHARD.fullmatch(PurePosixPath(info.filename).name)]
    if not found:
        raise ValueError('ChatGPT ZIP 缺少 conversations JSON 成员')
    if len({info.filename for info in found}) != len(found):
        raise ValueError('ChatGPT ZIP 的会话成员名重复')
    if any(info.flag_bits & 1 for info in found):
        raise ValueError('ChatGPT ZIP 的会话成员已加密')
    return found


def _json_conversations(path):
    with path.open('rb') as file:
        data = json.load(file)
    if isinstance(data, list):
        return data, ''
    if isinstance(data, dict) and 'conversations' in data:
        if not isinstance(data['conversations'], list):
            raise ValueError('ChatGPT conversations 应为数组')
        return data['conversations'], '/conversations'
    if isinstance(data, dict):
        return [data], None
    raise ValueError('ChatGPT JSON 应为会话对象或数组')


def probe(path, rule):
    required = rule.get('conversation_id')
    found = False
    for conv, _ in _sessions(path):
        if not isinstance(conv, dict):
            raise ValueError('ChatGPT 会话应为对象')
        if required is not None and required != (conv.get('conversation_id') or conv.get('id')):
            continue
        if not isinstance(conv.get('mapping'), dict):
            raise ValueError('ChatGPT JSON 缺少会话 mapping 对象')
        found = True
    if required is not None and not found:
        raise ValueError('ChatGPT 来源缺少授权会话')


def _sessions(path):
    if path.suffix.lower() == '.zip':
        with ZipFile(path) as archive:
            for info in _shards(archive):
                with archive.open(info) as file:
                    values = json.load(file)
                if not isinstance(values, list):
                    raise ValueError('ChatGPT ZIP 的会话成员应为数组')
                for index, conv in enumerate(values):
                    yield conv, {'kind': 'zip_json', 'member': info.filename, 'pointer': f'/{index}'}
        return
    conversations, prefix = _json_conversations(path)
    for index, conv in enumerate(conversations):
        yield conv, {'kind': 'json', 'pointer': f'{prefix}/{index}' if prefix is not None else ''}


def _messages(conv, ref):
    mapping = conv.get('mapping')
    if not isinstance(mapping, dict):
        raise ValueError('ChatGPT 会话缺少 mapping 对象')
    current = conv.get('current_node')
    chain = []
    seen = set()
    while current is not None and current in mapping and current not in seen:
        seen.add(current)
        chain.append(current)
        current = mapping[current].get('parent')
    position = {key: index for index, key in enumerate(reversed(chain), 1)}
    for seq, (key, node) in enumerate(mapping.items(), 1):
        message = node.get('message') or {}
        content = message.get('content') or {}
        role = (message.get('author') or {}).get('role')
        kind = content.get('content_type')
        text = None
        if (kind in ('text', 'multimodal_text') and role in ('user', 'assistant', 'tool')
                and not (message.get('metadata') or {}).get('is_visually_hidden_from_conversation')):
            text = '\n'.join(part for part in content.get('parts') or [] if isinstance(part, str)) or None
        parent = node.get('parent')
        parent_id = ((mapping.get(parent) or {}).get('message') or {}).get('id')
        location = {**ref, 'pointer': ref['pointer'] + '/mapping/' + pointer(key), 'raw_role': role}
        yield dict(key=key, message_id=message.get('id'), parent_key=parent, parent_message_id=parent_id,
                   seq=seq, main_seq=position.get(key), role=_ROLES.get(role, 'unknown'),
                   timestamp=stamp(message.get('create_time')), changed=stamp(message.get('update_time')),
                   content=text, kind=kind, ref=location)


def groups(path, rule):
    for conv, ref in _sessions(path):
        cid = conv.get('conversation_id') or conv.get('id')
        if isinstance(cid, str) and cid and rule.get('conversation_id') in (None, cid):
            yield cid, conv.get('title'), _messages(conv, ref)
