"""Read whitelisted Antigravity transcript JSONL without reading desktop caches."""

from collections import deque
from contextlib import closing
import re

from ._common import jsonl_events, stamp


_ROLES = {
    ('USER_INPUT', 'USER_EXPLICIT'): 'human',
    ('PLANNER_RESPONSE', 'MODEL'): 'assistant',
    ('GENERIC', 'MODEL'): 'tool',
    ('SYSTEM_MESSAGE', 'SYSTEM'): 'system',
}
_EVENTS = frozenset(event for event, _ in _ROLES)
_USER_REQUEST = re.compile(r'<USER_REQUEST>\r?\n?(.*?)\r?\n?</USER_REQUEST>', re.S)


def check_path(path, rule):
    if (path.name not in ('transcript.jsonl', 'transcript_full.jsonl') or len(path.parents) < 3
            or path.parents[2].name != rule['conversation_id']):
        raise ValueError('Antigravity 路径与白名单会话不匹配')


def probe(path, rule):
    with closing(jsonl_events(path)) as events:
        if not any(event.get('type') in _EVENTS for _, event in events):
            raise ValueError('Antigravity 日志缺少完整转录事件')


def _records(path):
    tool_queue = deque()
    parent = None
    for line, event in jsonl_events(path):
        event_type = event.get('type')
        if event_type not in _EVENTS:
            continue
        role = _ROLES.get((event_type, event.get('source')), 'unknown')
        value = event.get('content')
        key = f'line:{line}'
        parent_key = None
        kind = event_type
        if role == 'human':
            if not isinstance(value, str):
                continue
            match = _USER_REQUEST.search(value)
            value = match[1] if match else value
            tool_queue.clear()
        elif role == 'assistant':
            tool_queue = deque(call.get('name') for call in event.get('tool_calls') or [] if isinstance(call, dict))
            parent = key
        elif role == 'tool' and tool_queue:
            kind = tool_queue.popleft() or kind
            parent_key = parent
        if role == 'tool' and not value and isinstance(event.get('error'), str):
            value = event['error']
        yield dict(key=key, message_id=None, parent_key=parent_key, parent_message_id=None,
                   seq=line, main_seq=line, role=role, timestamp=stamp(event.get('created_at')), changed=None,
                   content=value if isinstance(value, str) else None, kind=kind,
                   ref={'kind': 'antigravity_jsonl', 'line': line, 'step_index': event.get('step_index'),
                        'raw_role': event.get('source'), 'source_event': event_type,
                        'truncated_fields': event.get('truncated_fields') or []})


def groups(path, rule):
    yield rule['conversation_id'], rule.get('description'), _records(path)
