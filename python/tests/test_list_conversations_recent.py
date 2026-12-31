"""Tests for list_conversations(sort='recent') ordering, activity stats, and safety bounds."""

from __future__ import annotations

import io
import json
from pathlib import Path
import tempfile
import unittest

from hanlin_service import cli, mcp
from hanlin_service.service import Service
from hanlin_service.vault import ServiceError


PROJECT = 'hanlin-research'
CID_NEWEST_LOW_ID = 'session-07cf11d4-3018-4ffa-886a-43fc322cf362'
CID_MID = 'session-88888888-8888-4888-8888-888888888888'
CID_OLDEST_HIGH_ID = 'session-ff999999-9999-4999-8999-999999999999'


def _dsh_event(seq: int, ts_ms: int, role: str, text: str, *, host: bool = False) -> dict:
    if host:
        return dict(
            type='user/message', seq=seq, time=ts_ms,
            data=dict(role='user', source=dict(kind='runtime-context'), content=[dict(type='text', text=text)]),
        )
    if role == 'user':
        return dict(
            type='user/message', seq=seq, time=ts_ms,
            data=dict(role='user', source=dict(kind='user'), content=[dict(type='text', text=text)]),
        )
    return dict(
        type='assistant/message', seq=seq, time=ts_ms,
        data=dict(message=dict(id=f'a-{seq}', role='assistant', source=dict(kind='model'),
                               content=[dict(type='text', text=text)])),
    )


def _write_dsh_session(root: Path, cid: str, rows: list[tuple[int, str, str, bool]]) -> None:
    folder = root / cid
    folder.mkdir(parents=True, exist_ok=True)
    lines = [dict(version=4, id=cid)] + [
        _dsh_event(seq, ts_ms, role, text, host=host)
        for seq, (ts_ms, role, text, host) in enumerate(rows, 1)
    ]
    (folder / 'session.v4.jsonl').write_text(
        ''.join(json.dumps(item, ensure_ascii=False) + '\n' for item in lines),
        encoding='utf-8',
    )


class ListConversationsRecentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix='hanlin-list-recent-')
        self.root = Path(self.tmp.name)
        self.dsh = self.root / 'sessions' / '--C-workspace-hanlin--'
        self.dsh.mkdir(parents=True)
        self.data = self.root / 'data'
        self.config = self.root / 'config.json'

        # UUIDv4 字典序最小，但时间戳最新（2026-12-27 05:11:00Z = 1798348260000），末条为宿主消息以测试 latest_seq > latest_main_seq
        _write_dsh_session(self.dsh, CID_NEWEST_LOW_ID, [
            (1798348200000, 'user', '最新会话第 1 条用户消息', False),
            (1798348230000, 'assistant', '最新会话第 2 条助手回复', False),
            (1798348260000, 'user', '宿主注入尾巴消息', True),
        ])
        # 中等时间（2026-12-22）
        _write_dsh_session(self.dsh, CID_MID, [
            (1797916800000, 'user', '中间会话用户消息', False),
            (1797916810000, 'assistant', '中间会话助手回复', False),
        ])
        # UUIDv4 字典序最大，但时间戳最旧（2026-12-17）
        _write_dsh_session(self.dsh, CID_OLDEST_HIGH_ID, [
            (1797484800000, 'user', '最旧会话用户消息', False),
            (1797484810000, 'assistant', '最旧会话助手回复', False),
            (1797484820000, 'user', '最旧会话追问', False),
            (1797484830000, 'assistant', '最旧会话答复', False),
        ])

        cfg = dict(
            strict_scope=True,
            metrics=False,
            sources=[],
            discovery=[dict(
                provider='dsh',
                source_id='dsh-auto',
                project_id=PROJECT,
                permission_scope='local_audit',
                workspace='C:\\workspace\\hanlin',
                session_root=str(self.dsh),
            )],
        )
        self.config.write_text(json.dumps(cfg, ensure_ascii=False), encoding='utf-8')
        self.admin = Service(self.data, self.config)
        self.admin.call('init', {})
        scan = self.admin.call('scan', {})
        self.assertEqual(scan['failed'], 0, scan)
        self.service = Service(self.data, self.config, PROJECT, require_strict=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_sort_recent_orders_by_last_active_at_desc_and_returns_activity_stats(self) -> None:
        # 默认与 sort='id' 保持既有字典序升序行为，100% 向后兼容
        default_res = self.service.call('list_conversations', {'provider': 'dsh'})
        self.assertEqual(
            [x['conversation_id'] for x in default_res['items']],
            [CID_NEWEST_LOW_ID, CID_MID, CID_OLDEST_HIGH_ID],
        )
        self.assertNotIn('last_active_at', default_res['items'][0])

        id_res = self.service.call('list_conversations', {'provider': 'dsh', 'sort': 'id'})
        self.assertEqual(id_res['items'], default_res['items'])

        # 改写最新会话为字典序靠前并新增更旧的 01... 会话，进一步区分字典序与时间序
        cid_very_old_lowest = 'session-00000001-0000-4000-8000-000000000001'
        _write_dsh_session(self.dsh, cid_very_old_lowest, [
            (1790000000000, 'user', '很旧但字典序最小的会话', False),
            (1790000005000, 'assistant', '很旧答复', False),
        ])
        self.assertEqual(self.admin.call('scan', {})['failed'], 0)

        # sort='id' 下 cid_very_old_lowest 排第 1；sort='recent' 下必须由 CID_NEWEST_LOW_ID 排第 1，cid_very_old_lowest 排最后
        by_id = self.service.call('list_conversations', {'provider': 'dsh', 'sort': 'id'})
        self.assertEqual(by_id['items'][0]['conversation_id'], cid_very_old_lowest)

        recent = self.service.call('list_conversations', {'provider': 'dsh', 'sort': 'recent'})
        self.assertEqual(
            [x['conversation_id'] for x in recent['items']],
            [CID_NEWEST_LOW_ID, CID_MID, CID_OLDEST_HIGH_ID, cid_very_old_lowest],
        )
        top = recent['items'][0]
        self.assertIsInstance(top['last_active_at'], str)
        self.assertTrue(top['last_active_at'].startswith('2026-12-27T'))
        # DSH v4 第 1 行为会话头，3 条消息对应 line=2..4；因此 total_messages=3, latest_seq=4, latest_main_seq=4
        self.assertEqual(top['total_messages'], 3)
        self.assertEqual(top['latest_seq'], 4)
        self.assertEqual(top['latest_main_seq'], 4)

        # 用 latest_main_seq 精确定位末尾窗口，验证与 get_messages 契约闭环
        tail = self.service.call('get_messages', {
            'provider': 'dsh',
            'source_id': 'dsh-auto',
            'conversation_id': CID_NEWEST_LOW_ID,
            'track': 'main',
            'start': max(1, top['latest_main_seq'] - 2),
            'end': top['latest_main_seq'],
        })
        self.assertTrue(any(m['content'] == '最新会话第 2 条助手回复' for m in tail['items']))

        oldest_high = recent['items'][2]
        self.assertEqual(oldest_high['total_messages'], 4)
        self.assertEqual(oldest_high['latest_seq'], 5)
        self.assertEqual(oldest_high['latest_main_seq'], 5)

        # 分页校验
        paged = self.service.call('list_conversations', {'provider': 'dsh', 'sort': 'recent', 'offset': 1, 'limit': 2})
        self.assertEqual(paged['total'], 4)
        self.assertEqual([x['conversation_id'] for x in paged['items']], [CID_MID, CID_OLDEST_HIGH_ID])

    def test_sort_recent_respects_revocation_and_rejects_invalid_sort(self) -> None:
        self.admin.call('revoke', {'provider': 'dsh', 'source_id': 'dsh-auto', 'conversation_id': CID_NEWEST_LOW_ID})
        recent = self.service.call('list_conversations', {'provider': 'dsh', 'sort': 'recent'})
        self.assertEqual([x['conversation_id'] for x in recent['items']], [CID_MID, CID_OLDEST_HIGH_ID])

        for bad in ('desc', 'timestamp', '', 123):
            with self.assertRaises(ServiceError) as caught:
                self.service.call('list_conversations', {'provider': 'dsh', 'sort': bad})
            self.assertEqual(caught.exception.code, 'INVALID_ARGUMENT')

    def test_mcp_and_cli_expose_sort_and_validate_whitelist(self) -> None:
        session = mcp._Session(self.service, allow_refresh=False, read_only=True)
        session.dispatch({
            'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
            'params': {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 't', 'version': '1'}},
        })
        session.dispatch({'jsonrpc': '2.0', 'method': 'notifications/initialized', 'params': {}})
        tools = {t['name']: t for t in session.dispatch({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list', 'params': {}})['result']['tools']}
        self.assertEqual(tools['list_conversations']['inputSchema']['properties']['sort'], {'type': 'string', 'enum': ['id', 'recent']})

        ok_resp = session.dispatch({
            'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call',
            'params': {'name': 'list_conversations', 'arguments': {'provider': 'dsh', 'sort': 'recent', 'limit': 1}},
        })
        payload = json.loads(ok_resp['result']['content'][0]['text'])
        self.assertEqual(payload['items'][0]['conversation_id'], CID_NEWEST_LOW_ID)
        self.assertEqual(payload['items'][0]['latest_main_seq'], 4)

        bad_resp = session.dispatch({
            'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call',
            'params': {'name': 'list_conversations', 'arguments': {'provider': 'dsh', 'sort': 'invalid'}},
        })
        self.assertEqual(bad_resp['error']['code'], -32602)

        # CLI list-conversations --sort recent / invalid
        buf_out, buf_err = io.StringIO(), io.StringIO()
        import contextlib
        with contextlib.redirect_stdout(buf_out), contextlib.redirect_stderr(buf_err):
            rc = cli.main([
                '--data-root', str(self.data),
                '--config', str(self.config),
                '--project', PROJECT,
                'list-conversations', '--provider', 'dsh', '--sort', 'recent', '--limit', '2',
            ])
        self.assertEqual(rc, 0, buf_err.getvalue())
        cli_data = json.loads(buf_out.getvalue())
        self.assertEqual([x['conversation_id'] for x in cli_data['items']], [CID_NEWEST_LOW_ID, CID_MID])

        buf_out2, buf_err2 = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(buf_out2), contextlib.redirect_stderr(buf_err2):
            rc_bad = cli.main([
                '--data-root', str(self.data),
                '--config', str(self.config),
                '--project', PROJECT,
                'list-conversations', '--provider', 'dsh', '--sort', 'bad',
            ])
        self.assertEqual(rc_bad, 2)


if __name__ == '__main__':
    unittest.main()
