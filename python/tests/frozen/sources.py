"""Read explicitly authorized source formats. Network and app caches are out of scope."""
from collections import Counter
from compression import zstd
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parent
ZONE = '+08:00'
OFFICIAL = Path(r'D:\Download\b0d9028a29594b869d7a005c4139fc7a3d9b22ff9938d743178444ca3c0ba639-2026-12-19-00-33-00-9909400ff295432798ec75e1d53107fb.zip')
OFFICIAL_SHA = '1a31a058ac2f9a7407b880a07734f7eee3f88cd85f16765f0a663fb2245b527c'
SHARD = re.compile(r'conversations(?:-\d+)?\.json\Z', re.I)
PROVIDERS = ('chatgpt_official', 'chatgpt_incremental', 'dot', 'dsh', 'antigravity')
ROLES = frozenset(('human','assistant','tool','system','unknown'))
HOST_KINDS = frozenset(('runtime-context','time-context','agent-instructions','skill-catalog','ptc-mode',
                        'file-mount','agent-message','subagent-settled','tool-jobs','goal','tool-goal','compact-checkpoint'))
PROBES = [
    ('2026-12-15T18:11:36+08:00', '好，用云端的真实 DSH 和 DeepSeek 验王朝、翰林，测试数据用合成的。'),
    ('2026-12-17T09:18:51+08:00', '可以，资料库原件不动，Google Drive 里单独留一份备份。'),
    ('2026-12-18T08:46:31+08:00', '这些只证明请求参数，不等于已经生成过 25.6 万 token。'),
]

RULES = {
    'private_key': r'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|\Z)',
    'named_credential': r'''(?ix)(?:\b[\w-]*(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|session[_ -]?token|secret|password|passwd|pwd|cookie)\b|密码|访问令牌|密钥)\s*["']?\s*[:=：]\s*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[a-z0-9_.$@+/=~%!-]{6,})''',
    'authorization': r'(?i)\b(?:authorization\s*[:=]\s*[\'"]?|bearer\s+|basic\s+)(?:bearer\s+|basic\s+)?[a-z0-9._~+/=-]{12,}',
    'provider_token': r'(?<![\w-])(?:sk-(?:(?:proj|svcacct|ant-api\d+|or-v1)-)?[\w-]{20,}|(?:gh[pousr]_|github_pat_|hf_|gsk_|pplx-|xox[baprs]-|npm_|ya29\.)[A-Za-z0-9_\-.]{18,}|AIza[A-Za-z0-9_\-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})(?![\w-])',
    'jwt': r'(?<![\w-])eyJ[\w-]{6,}\.eyJ[\w-]{6,}\.[\w-]{10,}',
    'url_credential': r'(?i)\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|ftp)://[^\s:/@<>]+:[^\s/@<>]+@',
    'email': r'(?i)\b[A-Z0-9.!#$%&\'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+\b',
    'url_secret': r'(?i)(?P<name>[?&](?:token|key|secret|signature|sig|password|access_token)=)[^\s&#>]+',
    'cookie_header': r'(?im)^\s*(?:set-cookie|cookie)\s*:\s*[^\r\n]+',
}
COMPILED = {name: re.compile(pattern) for name, pattern in RULES.items()}


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=True)


def digest(value):
    return hashlib.sha256(value.encode('utf-8') if isinstance(value, str) else value).hexdigest()


def fingerprint(path):
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def clean(text):
    hits = Counter()
    for name, expr in COMPILED.items():
        text, count = expr.subn(f'[已脱敏/{name}]', text)
        if count:
            hits[name] = count
    return text, dict(hits)


def scrub(text):
    """Redact credentials and host-generated blocks before a context is sent anywhere."""
    out,_=clean(text)
    out=re.sub(r'<system-reminder\b[^>]*>[\s\S]*?</system-reminder\s*>','[已脱敏/转录中的宿主块]',out,flags=re.I)
    out=re.sub(r'</?system-reminder\b[^>]*>','[宿主提醒标签]',out,flags=re.I)
    out=re.sub(r'\[file-mount:[^\]\r\n]*\]','[已脱敏/文件挂载提示]',out,flags=re.I)
    for expr,replace in [
        (r'(?i)(?:https?://|file://|sandbox:/)[^\s<>\]\)"`，。；、]+','[已脱敏/链接]'),
        (r'(?i)(?<![\w])[A-Z]:[\\/][^\s<>\]\)"`，。；、]+|(?<![\w:])/(?:home|Users|mnt|tmp|var|opt)/[^\s<>\]\)"`]+','[已脱敏/路径]'),
        (r'(?i)\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b','[已脱敏/标识]'),
        (r'(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)','[已脱敏/号码]'),
    ]:
        out=re.sub(expr,replace,out)
    if clean(out)[1] or re.search(r'<system-reminder(?:\s|>)|\[file-mount:',out,re.I):
        raise ValueError('出站正文仍含可识别凭据或宿主注入')
    return out


def stamp(value, *, milliseconds=False):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return datetime.fromtimestamp(value / (1000 if milliseconds else 1), timezone.utc).isoformat()
    if isinstance(value, str) and value:
        date = datetime.fromisoformat(value)
        return date.astimezone(timezone.utc).isoformat() if date.utcoffset() is not None else None
    return None


def ptr(value):
    return value.replace('~', '~0').replace('/', '~1')


def normalized(provider, raw, *, event=None, source=None):
    if provider in ('chatgpt_official','chatgpt_incremental'):
        return {'user':'human','assistant':'assistant','tool':'tool','system':'system'}.get(raw,'unknown')
    if provider=='dsh':
        if event=='user/message' and source in HOST_KINDS:
            return 'system'
        if event=='user/message' and raw=='user' and source=='user':
            return 'human'
        if event=='assistant/message' and raw=='assistant' and source=='model':
            return 'assistant'
        if event=='tool/result':
            return 'tool'
    if provider=='antigravity':
        return {('USER_INPUT','USER_EXPLICIT'):'human',('PLANNER_RESPONSE','MODEL'):'assistant',
                ('GENERIC','MODEL'):'tool',('SYSTEM_MESSAGE','SYSTEM'):'system'}.get((event,source),'unknown')
    # Dot's exported `role` does not identify a sender. Manual fragments are also unverified.
    return 'unknown'


def parts(blocks):
    if isinstance(blocks, str):
        return blocks
    return '\n'.join(v['text'] for v in (blocks or []) if isinstance(v, dict)
                     and v.get('type') == 'text' and isinstance(v.get('text'), str))


def chat_sessions(path):
    if path.suffix.lower() == '.zip':
        with ZipFile(path) as archive:
            for info in archive.infolist():
                if SHARD.fullmatch(PurePosixPath(info.filename).name):
                    with archive.open(info) as file:
                        values = json.load(file)
                    for index, conv in enumerate(values):
                        yield conv, {'kind': 'zip_json', 'member': info.filename, 'pointer': f'/{index}'}
    else:
        data = json.loads(path.read_bytes())
        convs = data if isinstance(data, list) else data.get('conversations', [data])
        prefix = '/conversations' if data is not convs and not isinstance(data, list) and 'conversations' in data else ''
        for index, conv in enumerate(convs):
            yield conv, {'kind': 'json', 'pointer': f'{prefix}/{index}' if isinstance(data, list) or prefix else ''}


def chat_messages(conv, ref):
    mapping = conv['mapping']
    current = conv.get('current_node')
    chain = []
    seen = set()
    while current is not None and current in mapping and current not in seen:
        seen.add(current)
        chain.append(current)
        current = mapping[current].get('parent')
    position = {key: i for i, key in enumerate(reversed(chain), 1)}
    for seq, (key, node) in enumerate(mapping.items(), 1):
        m = node.get('message') or {}
        c = m.get('content') or {}
        role = (m.get('author') or {}).get('role')
        kind = c.get('content_type')
        text = None
        if kind in ('text', 'multimodal_text') and role in ('user', 'assistant', 'tool') and not (m.get('metadata') or {}).get('is_visually_hidden_from_conversation'):
            text = '\n'.join(x for x in c.get('parts', []) if isinstance(x, str)) or None
        parent = node.get('parent')
        parent_id = ((mapping.get(parent) or {}).get('message') or {}).get('id')
        location = {**ref, 'pointer': ref['pointer'] + '/mapping/' + ptr(key), 'raw_role': role}
        yield dict(key=key, message_id=m.get('id'), parent_key=parent, parent_message_id=parent_id, seq=seq,
                   main_seq=position.get(key), role=normalized('chatgpt_official',role), timestamp=stamp(m.get('create_time')),
                   changed=stamp(m.get('update_time')), content=text, kind=kind, ref=location)


def dsh_events(path):
    opener = zstd.open if path.suffix == '.zstd' else open
    with opener(path, 'rb') as file:
        for i, line in enumerate(file, 1):
            if not line.endswith(b'\n'):
                break
            yield i, json.loads(line)


def dsh_records(events):
    call_owners = {}
    for line, evt in events:
        et = evt.get('type')
        data = evt.get('data') or {}
        loc = dict(kind='dsh_jsonl', line=line, event_seq=evt.get('seq'))
        if et in ('user/message', 'assistant/message', 'tool/result'):
            msg = data if et=='user/message' else data.get('message') or {}
            raw_role=msg.get('role')
            if et=='assistant/message' and raw_role not in ('assistant',None):
                continue
            source=msg.get('source') or {}
            source_kind=source.get('kind') if isinstance(source,dict) else None
            role=normalized('dsh',raw_role,event=et,source=source_kind)
            loc.update(raw_role=raw_role, source_kind=source_kind, host_injected=role=='system')
            contents = msg.get('content')
            key = f"event:{evt['seq']}" if isinstance(evt.get('seq'), int) else f'line:{line}'
            if role == 'assistant' and isinstance(contents, list):
                for block in contents:
                    if isinstance(block, dict) and block.get('type') == 'tool-call' and block.get('id'):
                        call_owners[block['id']] = (key, msg.get('id'), block.get('name'))
            parent, parent_id, tool = call_owners.get(msg.get('toolCallId'), (None, None, None)) if role == 'tool' else (None, None, None)
            yield dict(key=key, message_id=msg.get('id'), parent_key=parent, parent_message_id=parent_id,
                       seq=line, main_seq=line, role=role, timestamp=stamp(evt.get('time'), milliseconds=True), changed=None,
                       content=parts(contents) or None, kind=tool if isinstance(tool, str) else et, ref=loc)


USER_REQUEST = re.compile(r'<USER_REQUEST>\r?\n?(.*?)\r?\n?</USER_REQUEST>', re.S)


def agi_records(events):
    tool_queue = []
    parent = None
    for line, evt in events:
        et = evt.get('type')
        if et not in ('USER_INPUT','PLANNER_RESPONSE','GENERIC','SYSTEM_MESSAGE'):
            continue
        role=normalized('antigravity',None,event=et,source=evt.get('source'))
        value = evt.get('content')
        # A desktop transcript can repeat step_index for different recorded lines.
        key = f'line:{line}'
        parent_key = None
        kind = et
        if role == 'human':
            if not isinstance(value, str):
                continue
            m = USER_REQUEST.search(value)
            value = m[1] if m else value
            tool_queue.clear()
        elif role == 'assistant':
            tool_queue = [c.get('name') for c in evt.get('tool_calls') or [] if isinstance(c, dict)]
            parent = key
        elif tool_queue:
            kind = tool_queue.pop(0) or kind
            parent_key = parent
        if role == 'tool' and not value and isinstance(evt.get('error'), str):
            value = evt['error']
        yield dict(key=key, message_id=None, parent_key=parent_key, parent_message_id=None, seq=line, main_seq=line,
                   role=role, timestamp=stamp(evt.get('created_at')), changed=None, content=value if isinstance(value, str) else None,
                   kind=kind, ref={'kind': 'antigravity_jsonl', 'line': line, 'step_index': evt.get('step_index'),
                                   'raw_role': evt.get('source'), 'source_event': et,
                                   'truncated_fields': evt.get('truncated_fields') or []})


MD_HEADER = re.compile(r'^## (user|assistant|tool) \| (\S+)(?: \| (\S+))?$', re.M)


def dot_records(path, cid):
    if path.suffix.lower() == '.json':
        data = json.loads(path.read_bytes())
        if data.get('conversation_id') != cid:
            raise ValueError('Dot JSON 会话标识与授权不同')
        rows = [(row['role'], row.get('timestamp'), row.get('message_id'), row.get('parent_message_id'), row['content'],
                 {'kind': 'json', 'pointer': f'/messages/{i}'}) for i, row in enumerate(data['messages'])]
        title = data.get('title')
    else:
        text = path.read_text(encoding='utf-8-sig')
        if not text.startswith('# '):
            raise ValueError('Dot Markdown 首行应为标题')
        title = text.splitlines()[0][2:]
        headers = list(MD_HEADER.finditer(text))
        rows = []
        for i, header in enumerate(headers):
            end = headers[i+1].start() if i+1 < len(headers) else len(text)
            body = text[header.end():end].strip('\n')
            rows.append((header[1], header[2], header[3], None, body,
                         {'kind': 'dot_md', 'line': text.count('\n', 0, header.start()) + 1,
                          'last_line': text.count('\n', 0, end) + bool(end and text[end - 1] != '\n')}))
    records = []
    for i, (role, when, mid, parent, body, ref) in enumerate(rows, 1):
        if role not in ('user', 'assistant', 'tool') or not isinstance(body, str):
            raise ValueError('Dot 消息角色或正文无效')
        when = stamp(when)
        key = mid if isinstance(mid, str) and mid else 'content:' + digest(encode([role, when, body]))
        records.append(dict(key=key, message_id=mid, parent_key=parent, parent_message_id=parent, seq=i, main_seq=i,
                            role='unknown', timestamp=when, changed=None, content=body, kind='manual',
                            ref={**ref,'raw_role':role,'role_evidence':'quoted_manual_fragment'}))
    if not records:
        raise ValueError('没有 Dot 消息')
    return title, records


def dot_zip(path, cid):
    with ZipFile(path) as archive, archive.open('group_chats.json') as file:
        groups = json.load(file)['chats']
    index = int(cid.removeprefix('official-dot-room-'))
    group=groups[index]
    located = list(enumerate(group['messages']))
    located.sort(key=lambda pair: (stamp(pair[1].get('created_at')) or '', pair[0]))
    records = []
    for seq, (i, raw) in enumerate(located, 1):
        role = raw.get('role')
        ref = dict(kind='zip_json', member='group_chats.json', pointer=f'/chats/{index}/messages/{i}',
                   raw_role=role,role_evidence='no_sender_discriminator')
        records.append(dict(key=f'dot-message:{i}', message_id=None,
                            parent_key=None, parent_message_id=None, seq=seq, main_seq=seq,
                            role='unknown', timestamp=stamp(raw.get('created_at')),
                            changed=stamp(raw.get('updated_at')), content=raw.get('text') if isinstance(raw.get('text'),str) else None,
                            kind='dot_group_message', ref=ref))
    return group.get('name'), records


def read_groups(rule):
    path = Path(rule['path'])
    provider = rule['provider']
    if provider.startswith('chatgpt_'):
        for conv, ref in chat_sessions(path):
            cid = conv.get('conversation_id') or conv.get('id')
            if isinstance(cid, str) and cid and (rule.get('conversation_id') in (None, cid)):
                yield cid, conv.get('title'), conv.get('project_id'), chat_messages(conv, ref)
    elif provider == 'dot':
        cid = rule['conversation_id']
        title, rows = dot_zip(path,cid) if path.suffix.lower()=='.zip' else dot_records(path,cid)
        yield cid, title, None, rows
    elif provider == 'dsh':
        events = dsh_events(path)
        _, header = next(events)
        cid = rule['conversation_id']
        if header.get('version') != 4 or header.get('id') != cid:
            raise ValueError('DSH 头部会话或版本不匹配')
        yield cid, rule.get('description'), None, dsh_records(events)
    else:
        yield rule['conversation_id'], rule.get('description'), None, agi_records(dsh_events(path))
