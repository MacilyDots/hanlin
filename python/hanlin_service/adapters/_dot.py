"""Dot source anchors preserve raw role labels; sender attribution is unknown."""

import json
import re
from zipfile import ZipFile

from ._common import digest, encode, stamp


_MD_HEADER = re.compile(r'^## (user|assistant|tool) \| (\S+)(?: \| (\S+))?$', re.M)
_ZIP_ID = re.compile(r'(?:official-dot-room-)?(\d+)\Z', re.ASCII)
_ZIP_MEMBER = 'group_chats.json'


def _manual_json(path, cid):
    with path.open('rb') as file:
        data = json.load(file)
    if data.get('conversation_id') != cid:
        raise ValueError('Dot JSON 会话标识与授权不同')
    if not isinstance(data.get('messages'), list) or not data['messages']:
        raise ValueError('没有 Dot 消息')
    return data


def _manual_md(path):
    text = path.read_text(encoding='utf-8-sig')
    if not text.startswith('# '):
        raise ValueError('Dot Markdown 首行应为标题')
    headers = list(_MD_HEADER.finditer(text))
    if not headers:
        raise ValueError('没有 Dot 消息')
    return text, headers


def _manual_records(path, cid):
    if path.suffix.lower() == '.json':
        data = _manual_json(path, cid)
        rows = [(row['role'], row.get('timestamp'), row.get('message_id'), row.get('parent_message_id'),
                 row['content'], {'kind': 'json', 'pointer': f'/messages/{index}'})
                for index, row in enumerate(data['messages'])]
        title = data.get('title')
    else:
        text, headers = _manual_md(path)
        title = text.splitlines()[0][2:]
        rows = []
        for index, header in enumerate(headers):
            end = headers[index + 1].start() if index + 1 < len(headers) else len(text)
            rows.append((header[1], header[2], header[3], None, text[header.end():end].strip('\n'),
                         {'kind': 'dot_md', 'line': text.count('\n', 0, header.start()) + 1,
                          'last_line': text.count('\n', 0, end) + bool(end and text[end - 1] != '\n')}))
    records = []
    for seq, (role, when, mid, parent, body, ref) in enumerate(rows, 1):
        if role not in ('user', 'assistant', 'tool') or not isinstance(body, str):
            raise ValueError('Dot 消息角色或正文无效')
        when = stamp(when)
        key = mid if isinstance(mid, str) and mid else 'content:' + digest(encode([role, when, body]))
        records.append(dict(key=key, message_id=mid, parent_key=parent, parent_message_id=parent,
                            seq=seq, main_seq=seq, role='unknown', timestamp=when, changed=None,
                            content=body, kind='manual',
                            ref={**ref, 'raw_role': role, 'role_evidence': 'quoted_manual_fragment'}))
    return title, records


def _room(path, cid):
    match = _ZIP_ID.fullmatch(cid)
    if not match:
        raise ValueError('Dot ZIP 会话标识应为非负索引或 official-dot-room-N')
    index = int(match[1])
    with ZipFile(path) as archive:
        if archive.namelist().count(_ZIP_MEMBER) != 1:
            raise ValueError('Dot ZIP 应包含唯一的 group_chats.json')
        info = archive.getinfo(_ZIP_MEMBER)
        if info.flag_bits & 1:
            raise ValueError('Dot ZIP 会话成员已加密')
        with archive.open(info) as file:
            rooms = json.load(file)['chats']
    if not isinstance(rooms, list) or index >= len(rooms):
        raise ValueError('Dot ZIP 缺少授权会话')
    room = rooms[index]
    if not isinstance(room.get('messages'), list):
        raise ValueError('Dot ZIP 会话缺少 messages 数组')
    return index, room


def _zip_records(path, cid):
    index, room = _room(path, cid)
    located = [(stamp(raw.get('created_at')), position, raw)
               for position, raw in enumerate(room['messages'])]
    located.sort(key=lambda item: (item[0] or '', item[1]))
    records = []
    for seq, (when, position, raw) in enumerate(located, 1):
        ref = dict(kind='zip_json', member=_ZIP_MEMBER, pointer=f'/chats/{index}/messages/{position}',
                   raw_role=raw.get('role'), role_evidence='no_sender_discriminator')
        text = raw.get('text')
        records.append(dict(key=f'dot-message:{position}', message_id=None, parent_key=None,
                            parent_message_id=None, seq=seq, main_seq=seq, role='unknown',
                            timestamp=when, changed=stamp(raw.get('updated_at')),
                            content=text if isinstance(text, str) else None, kind='dot_group_message', ref=ref))
    return room.get('name'), records


def probe(path, rule):
    cid = rule['conversation_id']
    if path.suffix.lower() == '.zip':
        _room(path, cid)
    elif path.suffix.lower() == '.json':
        _manual_json(path, cid)
    else:
        _manual_md(path)


def groups(path, rule):
    cid = rule['conversation_id']
    title, records = _zip_records(path, cid) if path.suffix.lower() == '.zip' else _manual_records(path, cid)
    yield cid, title, records
