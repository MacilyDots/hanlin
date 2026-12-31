"""Read-only adapter for authorized Claude Code CLI JSONL session transcripts."""

from contextlib import closing
import re

from ._common import jsonl_events, stamp

_SESSION_NAME_RE = re.compile(r'^([A-Za-z0-9._-]+)\.jsonl(?:\.zstd?)?$', re.I)


def check_path(path, rule):
    match = _SESSION_NAME_RE.match(path.name)
    if not match or match.group(1).lower() != str(rule['conversation_id']).lower():
        raise ValueError('Claude Code 会话文件名与白名单会话不匹配')


def _content_text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ''
    parts = []
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = block.get('type')
        if btype == 'text' and isinstance(block.get('text'), str) and block['text']:
            parts.append(block['text'])
        elif btype == 'tool_result':
            inner = block.get('content')
            if isinstance(inner, str) and inner:
                parts.append(inner)
            elif isinstance(inner, list):
                for sub in inner:
                    if isinstance(sub, dict) and sub.get('type') == 'text' and isinstance(sub.get('text'), str):
                        parts.append(sub['text'])
    return '\n'.join(parts)


def _records(events, cid):
    seq = 0
    seen_keys = set()
    for line, event in events:
        if event.get('isSidechain') is True:
            continue
        session_id = event.get('sessionId')
        if isinstance(session_id, str) and session_id and session_id.lower() != cid.lower():
            continue
        etype = event.get('type')
        if etype not in ('user', 'assistant'):
            continue
        message = event.get('message')
        if not isinstance(message, dict):
            continue
        raw_role = message.get('role') or etype
        content = message.get('content')
        is_tool_result = (
            isinstance(content, list)
            and bool(content)
            and all(isinstance(b, dict) and b.get('type') == 'tool_result' for b in content)
        )
        text = _content_text(content)
        if not text:
            continue
        seq += 1
        if is_tool_result:
            role = 'tool'
        elif raw_role == 'user':
            role = 'human'
        elif raw_role == 'assistant':
            role = 'assistant'
        elif raw_role in ('system', 'developer'):
            role = 'system'
        else:
            role = 'unknown'
        uuid = event.get('uuid')
        parent_uuid = event.get('parentUuid')
        key = f'uuid:{uuid}' if isinstance(uuid, str) and uuid else f'line:{line}'
        if key in seen_keys:
            key = f'line:{line}'
        seen_keys.add(key)
        parent_key = f'uuid:{parent_uuid}' if isinstance(parent_uuid, str) and parent_uuid else None
        ref = dict(
            kind='claude_code_jsonl',
            line=line,
            raw_role=raw_role,
            is_meta=bool(event.get('isMeta')),
        )
        yield dict(
            key=key,
            message_id=uuid if isinstance(uuid, str) else None,
            parent_key=parent_key,
            parent_message_id=parent_uuid if isinstance(parent_uuid, str) else None,
            seq=seq,
            main_seq=seq,
            role=role,
            timestamp=stamp(event.get('timestamp')),
            changed=None,
            content=text,
            kind=f'{raw_role}/tool_result' if is_tool_result else f'{raw_role}/message',
            ref=ref,
        )


def probe(path, rule):
    cid = rule['conversation_id']
    found = False
    with closing(jsonl_events(path)) as events:
        for _, event in events:
            sid = event.get('sessionId')
            if isinstance(sid, str) and sid and sid.lower() != cid.lower():
                continue
            if event.get('type') in ('user', 'assistant') and isinstance(event.get('message'), dict):
                found = True
                break
    if not found:
        raise ValueError('Claude Code 会话文件缺少可导入的 user/assistant 消息')


def _session_records(events, cid):
    with closing(events):
        yield from _records(events, cid)


def groups(path, rule):
    cid = rule['conversation_id']
    events = jsonl_events(path)
    yield cid, rule.get('description'), _session_records(events, cid)
