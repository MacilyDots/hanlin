"""Read-only adapter for authorized Cline / Roo Code api_conversation_history.json files."""

import json

from ._common import stamp


def _load(path):
    with path.open('rb') as stream:
        data = json.load(stream)
    if not isinstance(data, list):
        raise ValueError('Cline/Roo Code 会话 JSON 应为消息数组')
    return data


def _task_id(path, rule):
    cid = rule.get('conversation_id')
    if isinstance(cid, str) and cid:
        return cid
    return path.parent.name


def check_path(path, rule):
    if path.name.lower() != 'api_conversation_history.json':
        raise ValueError('Cline/Roo Code 会话文件名必须为 api_conversation_history.json')
    if path.parent.name != str(rule['conversation_id']):
        raise ValueError('Cline/Roo Code 任务目录与白名单会话不匹配')


def _extract_content(content):
    if isinstance(content, str):
        return content, False
    if not isinstance(content, list):
        return '', False
    parts = []
    all_tool_results = bool(content)
    for block in content:
        if not isinstance(block, dict):
            all_tool_results = False
            continue
        btype = block.get('type')
        if btype == 'text' and isinstance(block.get('text'), str) and block['text']:
            parts.append(block['text'])
            all_tool_results = False
        elif btype == 'tool_result':
            inner = block.get('content')
            if isinstance(inner, str) and inner:
                parts.append(inner)
            elif isinstance(inner, list):
                for sub in inner:
                    if isinstance(sub, dict) and sub.get('type') == 'text' and isinstance(sub.get('text'), str):
                        parts.append(sub['text'])
        else:
            all_tool_results = False
    return '\n'.join(parts), all_tool_results


def probe(path, rule):
    rows = _load(path)
    if not any(isinstance(row, dict) and row.get('role') in ('user', 'assistant') for row in rows):
        raise ValueError('Cline/Roo Code 会话缺少可导入的 user/assistant 消息')


def _messages(rows):
    seq = 0
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        raw_role = str(row.get('role') or '').lower()
        text, is_tool_result = _extract_content(row.get('content'))
        if not text:
            continue
        seq += 1
        if is_tool_result:
            role = 'tool'
        elif raw_role == 'user':
            role = 'human'
        elif raw_role == 'assistant':
            role = 'assistant'
        elif raw_role == 'system':
            role = 'system'
        else:
            role = 'unknown'
        ref = dict(kind='cline_json', index=idx, raw_role=raw_role)
        yield dict(
            key=f'idx:{idx}',
            message_id=None,
            parent_key=None,
            parent_message_id=None,
            seq=seq,
            main_seq=seq,
            role=role,
            timestamp=stamp(row.get('ts'), milliseconds=True) if isinstance(row.get('ts'), (int, float)) else stamp(row.get('timestamp')),
            changed=None,
            content=text,
            kind=f'{raw_role}/tool_result' if is_tool_result else (raw_role or 'message'),
            ref=ref,
        )


def groups(path, rule):
    rows = _load(path)
    cid = _task_id(path, rule)
    yield cid, rule.get('description'), _messages(rows)
