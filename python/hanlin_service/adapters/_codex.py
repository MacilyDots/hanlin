"""Read-only adapter for authorized Codex CLI/Desktop rollout JSONL(.zst) sessions."""

from contextlib import closing
import re

from ._common import jsonl_events, stamp

_HOST_USER_PREFIXES = (
    '<environment_context>',
    '<user_instructions>',
    '<permissions instructions>',
    '<app-context>',
    '<codex_apps_client_time_context>',
    '<turn_aborted>',
    '<multi_agent_role>',
    '<multi_agent_mode>',
    '<collaboration_mode>',
    '# agents.md instructions',
)

_FILENAME_RE = re.compile(r'^(?:rollout-[^\\/]+-)?([0-9a-f-]{36})\.jsonl(?:\.zstd?)?$', re.I)


def check_path(path, rule):
    match = _FILENAME_RE.match(path.name)
    if not match or match.group(1).lower() != str(rule['conversation_id']).lower():
        raise ValueError('Codex 会话文件名与白名单会话不匹配')


def _header(events, cid):
    item = next(events, None)
    if item is None:
        raise ValueError('Codex 缺少 session_meta 会话头')
    _, event = item
    payload = event.get('payload') if isinstance(event, dict) else None
    if event.get('type') != 'session_meta' or not isinstance(payload, dict) or payload.get('id') != cid:
        raise ValueError('Codex 头部类型或会话标识不匹配')
    return payload


def _content_text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ''
    parts = []
    for block in content:
        if isinstance(block, dict) and block.get('type') in ('input_text', 'output_text', 'text'):
            text = block.get('text')
            if isinstance(text, str) and text:
                parts.append(text)
    return '\n'.join(parts)


def _is_host_user_block(text):
    stripped = text.lstrip().lower()
    return any(stripped.startswith(prefix) for prefix in _HOST_USER_PREFIXES)


def _records(events):
    call_owners = {}
    for line, event in events:
        if event.get('type') != 'response_item':
            continue
        payload = event.get('payload')
        if not isinstance(payload, dict):
            continue
        ptype = payload.get('type')
        ts = stamp(event.get('timestamp'))
        key = f'line:{line}'
        if ptype in ('custom_tool_call', 'function_call'):
            call_id = payload.get('call_id') or payload.get('id')
            if isinstance(call_id, str) and call_id:
                call_owners[call_id] = (key, payload.get('name'))
            continue
        if ptype in ('custom_tool_call_output', 'function_call_output'):
            call_id = payload.get('call_id')
            parent, tool = call_owners.get(call_id, (None, None))
            output = payload.get('output')
            text = output if isinstance(output, str) else ''
            ref = dict(kind='codex_jsonl', line=line, raw_role='tool', payload_type=ptype,
                       host_injected=False)
            yield dict(key=key, message_id=call_id if isinstance(call_id, str) else None,
                       parent_key=parent, parent_message_id=None, seq=line, main_seq=line,
                       role='tool', timestamp=ts, changed=None, content=text or None,
                       kind=tool if isinstance(tool, str) else ptype, ref=ref)
            continue
        if ptype != 'message':
            continue
        raw_role = payload.get('role')
        text = _content_text(payload.get('content'))
        if raw_role in ('developer', 'system'):
            role = 'system'
            host_injected = True
        elif raw_role == 'user':
            host_injected = _is_host_user_block(text)
            role = 'system' if host_injected else 'human'
        elif raw_role == 'assistant':
            role = 'assistant'
            host_injected = False
        else:
            role = 'unknown'
            host_injected = False
        ref = dict(kind='codex_jsonl', line=line, raw_role=raw_role, payload_type=ptype,
                   phase=payload.get('phase'), host_injected=host_injected)
        yield dict(key=key, message_id=payload.get('id') if isinstance(payload.get('id'), str) else None,
                   parent_key=None, parent_message_id=None, seq=line, main_seq=line,
                   role=role, timestamp=ts, changed=None, content=text or None,
                   kind=f'{raw_role}/message' if raw_role else 'message', ref=ref)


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
