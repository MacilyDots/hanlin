"""Run with python -B -m hanlin_service.adapters._selfcheck."""

import json
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from . import (
    PROVIDERS, clean, digest, fingerprint, inspect_source, read_groups, register_adapter,
    registered_providers, scrub, source_path,
)


def _rows(path, provider, cid):
    rule = dict(path=str(path), provider=provider, conversation_id=cid, project_id='authorized')
    result = inspect_source(rule)
    assert result['path'] == str(path) and result['sha256'] == fingerprint(path) and result['status'] == 'ok'
    assert 'sha256' not in inspect_source(rule, with_hash=False)
    [(seen, _, project, rows)] = read_groups(rule)
    assert seen == cid and project == 'authorized'
    rows = list(rows)
    for row in rows:
        assert set(row) == {'key', 'message_id', 'parent_key', 'parent_message_id', 'seq', 'main_seq',
                            'role', 'timestamp', 'changed', 'content', 'kind', 'ref'}
    return rows


def main():
    with TemporaryDirectory() as dirname:
        root = Path(dirname).resolve()
        conv = dict(id='chat', project_id='from-export', current_node='u/~', mapping={
            'root': dict(message=None), 'u/~': dict(parent='root', message=dict(
                author={'role': 'user'}, content={'content_type': 'text', 'parts': ['original']})),
        })
        path = root / 'official.zip'
        with ZipFile(path, 'w') as archive:
            archive.writestr('folder/conversations-1.json', json.dumps([conv]))
        original = _rows(path, PROVIDERS[0], 'chat')
        assert original[0]['content'] is None and original[1]['main_seq'] == 2
        assert original[1]['ref']['pointer'] == '/0/mapping/u~1~0'
        path = root / 'incremental.json'
        path.write_text(json.dumps({'conversations': [conv]}), encoding='utf-8')
        assert _rows(path, PROVIDERS[1], 'chat')[1]['ref']['pointer'] == '/conversations/0/mapping/u~1~0'

        path = root / 'dot.md'
        path.write_text('# Dot\n## user | 2026-01-01T00:00:00Z\nquoted', encoding='utf-8-sig')
        dot = _rows(path, PROVIDERS[2], 'dot')[0]
        assert dot['role'] == 'unknown' and dot['ref']['raw_role'] == 'user' and dot['ref']['last_line'] == 3
        path = root / 'dot.json'
        path.write_text(json.dumps({'conversation_id': 'dot', 'messages': [
            {'role': 'assistant', 'content': 'quoted', 'message_id': 'dot-m'},
        ]}), encoding='utf-8')
        dot = _rows(path, PROVIDERS[2], 'dot')[0]
        assert dot['role'] == 'unknown' and dot['key'] == 'dot-m' and dot['ref']['pointer'] == '/messages/0'
        path = root / 'dot.zip'
        with ZipFile(path, 'w') as archive:
            archive.writestr('group_chats.json', json.dumps({'chats': [{'messages': [{'role': 'user', 'text': 'quoted'}]}]}))
        dot = _rows(path, PROVIDERS[2], 'official-dot-room-0')[0]
        assert dot['role'] == 'unknown' and dot['ref']['pointer'] == '/chats/0/messages/0'

        path = root / 'session-a' / 'session.v4.jsonl'
        path.parent.mkdir()
        events = [dict(version=4, id='session-a'),
                  dict(type='user/message', seq=1, data=dict(role='user', source={'kind': 'runtime-context'}, content='host')),
                  dict(type='assistant/message', seq=2, data={'message': dict(role='assistant', id='m',
                       source={'kind': 'model'}, content=[dict(type='tool-call', id='call', name='demo')])}),
                  dict(type='tool/result', seq=3, data={'message': dict(role='tool', toolCallId='call', content=None)})]
        contents = ''.join(json.dumps(event) + '\n' for event in events).encode() + b'{"partial":'
        path.write_bytes(contents)
        rows = _rows(path, PROVIDERS[3], 'session-a')
        host, model, tool = rows
        assert host['role'] == 'system' and host['ref']['host_injected'] and model['content'] is None
        assert (tool['role'], tool['kind'], tool['parent_key'], tool['parent_message_id'], tool['content']) == (
            'tool', 'demo', 'event:2', 'm', None)
        try:
            from compression import zstd
        except ImportError:
            pass
        else:
            compressed = path.with_suffix('.jsonl.zstd')
            compressed.write_bytes(zstd.compress(contents))
            assert _rows(compressed, PROVIDERS[3], 'session-a') == rows

        path = root / 'agi-a' / 'logs' / 'run' / 'transcript.jsonl'
        path.parent.mkdir(parents=True)
        events = [dict(type='USER_INPUT', source='USER_EXPLICIT', content='<USER_REQUEST>\nrequest\n</USER_REQUEST>'),
                  dict(type='PLANNER_RESPONSE', source='MODEL', step_index=9, truncated_fields=['content'],
                       tool_calls=[{'name': 'demo'}]),
                  dict(type='SYSTEM_MESSAGE', source='SYSTEM', step_index=9, content='host'),
                  dict(type='GENERIC', source='MODEL', step_index=9, error='tool error')]
        path.write_text(''.join(json.dumps(event) + '\n' for event in events), encoding='utf-8')
        user, model, system, tool = _rows(path, PROVIDERS[4], 'agi-a')
        assert user['content'] == 'request' and model['ref']['truncated_fields'] == ['content']
        assert system['role'] == 'system' and tool['parent_key'] == model['key'] and tool['content'] == 'tool error'

        hidden = root / 'Network' / 'source.json'
        hidden.parent.mkdir()
        hidden.write_text('[]', encoding='utf-8')
        try:
            source_path(dict(path=hidden, provider='chatgpt_incremental'))
        except ValueError:
            pass
        else:
            raise AssertionError('sensitive source accepted')
        local = root / 'local.json'
        local.write_text('[]', encoding='utf-8')
        link = root / 'link.json'
        with suppress(OSError):
            link.symlink_to(local)
        if link.is_symlink():
            try:
                source_path(dict(path=link, provider='chatgpt_incremental'))
            except ValueError:
                pass
            else:
                raise AssertionError('symbolic link accepted')
        assert registered_providers() == PROVIDERS
        register_adapter('example', formats={'.json': 'example_json'},
                         read=lambda path, rule: [('selfcheck', None, [])], probe=lambda path, rule: None)
        assert registered_providers() == (*PROVIDERS, 'example')
        assert inspect_source(dict(provider='example', path=local))['format'] == 'example_json'
    redacted, hits = clean('Cookie: sid=abcdef; other=anothersecret')
    assert 'anothersecret' not in redacted and hits == {'cookie_header': 1}
    assert scrub('prefix <system-reminder>private body') == 'prefix [已脱敏/转录中的宿主块]'
    assert digest(b'original') == digest('original')
    print('5 providers, 8 source variants: adapter self-check passed')


if __name__ == '__main__':
    main()
