"""Read DSH v4 logs with explicit source-kind attribution and tool anchors."""

from contextlib import closing

from ._common import jsonl_events, stamp, text_parts


_HOST_KINDS = frozenset((
    'runtime-context', 'time-context', 'agent-instructions', 'skill-catalog', 'ptc-mode',
    'file-mount', 'agent-message', 'subagent-settled', 'tool-jobs', 'goal', 'tool-goal', 'compact-checkpoint',
))


def check_path(path, rule):
    if (path.name not in ('session.v4.jsonl', 'session.v4.jsonl.zstd')
            or path.parent.name != rule['conversation_id']):
        raise ValueError('DSH 路径与白名单会话不匹配')


def _header(events, cid):
    item = next(events, None)
    if item is None:
        raise ValueError('DSH 缺少完整 v4 会话头')
    _, header = item
    if header.get('version') != 4 or header.get('id') != cid:
        raise ValueError('DSH 头部会话或版本不匹配')


def _role(event_type, raw, source):
    if event_type == 'user/message' and source in _HOST_KINDS:
        return 'system'
    if event_type == 'user/message' and raw == 'user' and source == 'user':
        return 'human'
    if event_type == 'assistant/message' and raw == 'assistant' and source == 'model':
        return 'assistant'
    if event_type == 'tool/result':
        return 'tool'
    return 'unknown'


def _records(events):
    call_owners = {}
    for line, event in events:
        event_type = event.get('type')
        if event_type not in ('user/message', 'assistant/message', 'tool/result'):
            continue
        data = event.get('data') or {}
        message = data if event_type == 'user/message' else data.get('message') or {}
        raw_role = message.get('role')
        if event_type == 'assistant/message' and raw_role not in ('assistant', None):
            continue
        source = message.get('source')
        source_kind = source.get('kind') if isinstance(source, dict) else None
        role = _role(event_type, raw_role, source_kind)
        ref = dict(kind='dsh_jsonl', line=line, event_seq=event.get('seq'), raw_role=raw_role,
                   source_kind=source_kind, host_injected=role == 'system')
        content = message.get('content')
        key = f"event:{event['seq']}" if isinstance(event.get('seq'), int) else f'line:{line}'
        if role == 'assistant' and isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get('type') == 'tool-call' and block.get('id'):
                    call_owners[block['id']] = (key, message.get('id'), block.get('name'))
        parent, parent_id, tool = (None, None, None)
        if role == 'tool':
            parent, parent_id, tool = call_owners.get(message.get('toolCallId'), (None, None, None))
        yield dict(key=key, message_id=message.get('id'), parent_key=parent, parent_message_id=parent_id,
                   seq=line, main_seq=line, role=role, timestamp=stamp(event.get('time'), milliseconds=True),
                   changed=None, content=text_parts(content) or None,
                   kind=tool if isinstance(tool, str) else event_type, ref=ref)


def probe(path, rule):
    with closing(jsonl_events(path)) as events:
        _header(events, rule['conversation_id'])


def _session_records(events):
    with closing(events):
        yield from _records(events)


def groups(path, rule):
    cid = rule['conversation_id']
    events = jsonl_events(path)
    try:
        _header(events, cid)
    except (OSError, ValueError, EOFError):
        events.close()
        raise
    yield cid, rule.get('description'), _session_records(events)
