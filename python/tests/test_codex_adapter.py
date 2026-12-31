"""Tests for Codex CLI/Desktop rollout adapter, workspace discovery, and extract-sync."""

from __future__ import annotations

from compression import zstd
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from hanlin_service import discovery, extract_sync
from hanlin_service.service import Service


def _catalog():
    rows = []
    for spec, display, prompt, completion in [
        (extract_sync.ROUTES['simple'], 'DeepSeek V4.1 Flash', '0.00000015', '0.0000006'),
        (extract_sync.ROUTES['complex'], 'DeepSeek V4 Pro', '0.00000066', '0.00000198'),
    ]:
        rows.append(dict(
            id=spec['id'], display_name=display,
            pricing=dict(prompt=prompt, completion=completion),
            reasoning_levels=[spec['settings']['reasoning_effort']],
            supported_reasoning_levels=[dict(effort=spec['settings']['reasoning_effort'])],
        ))
    return dict(data=rows)


def _write_codex_rollout(path: Path, cid: str, cwd: str, *, source='vscode', compressed=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    events = [
        dict(timestamp='2026-12-23T12:00:00.000Z', type='session_meta',
             payload=dict(id=cid, cwd=cwd, source=source, originator='codex_work_desktop')),
        dict(timestamp='2026-12-23T12:00:01.000Z', type='response_item',
             payload=dict(type='message', role='developer',
                          content=[dict(type='input_text', text='<app-context>SYSTEM PROMPT</app-context>')])),
        dict(timestamp='2026-12-23T12:00:02.000Z', type='response_item',
             payload=dict(type='message', role='user',
                          content=[dict(type='input_text', text='<environment_context>\n<cwd>C:\\workspace\\hanlin</cwd>\n</environment_context>')])),
        dict(timestamp='2026-12-23T12:00:03.000Z', type='response_item',
             payload=dict(type='message', role='user',
                          content=[dict(type='input_text', text='项目名称：project-hanlin；长期规则：Codex 必须通过只读 MCP 回查原始对话。')])),
        dict(timestamp='2026-12-23T12:00:04.000Z', type='response_item',
             payload=dict(type='custom_tool_call', call_id='call-1', name='search_messages', input='{}')),
        dict(timestamp='2026-12-23T12:00:05.000Z', type='response_item',
             payload=dict(type='custom_tool_call_output', call_id='call-1', output='tool-result-payload')),
        dict(timestamp='2026-12-23T12:00:06.000Z', type='response_item',
             payload=dict(type='message', role='assistant', phase='final_answer',
                          content=[dict(type='output_text', text='已确认该长期规则，后续所有 Codex 检索均走只读 MCP。')])),
    ]
    raw = ('\n'.join(json.dumps(e, ensure_ascii=False) for e in events) + '\n').encode('utf-8')
    if compressed:
        path.write_bytes(zstd.compress(raw))
    else:
        path.write_bytes(raw)


class CodexAdapterTests(unittest.TestCase):
    def test_discovery_filters_workspace_and_subagent_and_caches(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / 'data'
            sessions = root / 'codex-sessions'
            cid_ok = '11111111-1111-4111-8111-111111111111'
            cid_zst = '22222222-2222-4222-8222-222222222222'
            cid_sub = '33333333-3333-4333-8333-333333333333'
            cid_out = '44444444-4444-4444-8444-444444444444'
            _write_codex_rollout(sessions / '2026' / '12' / '23' / f'rollout-2026-12-23T12-00-00-{cid_ok}.jsonl',
                                 cid_ok, r'\\?\C:\workspace\hanlin\Agent', source='vscode', compressed=False)
            _write_codex_rollout(sessions / '2026' / '12' / '23' / f'rollout-2026-12-23T12-01-00-{cid_zst}.jsonl.zst',
                                 cid_zst, r'C:\workspace\research', source='exec', compressed=True)
            _write_codex_rollout(sessions / '2026' / '12' / '23' / f'rollout-2026-12-23T12-02-00-{cid_sub}.jsonl',
                                 cid_sub, r'\\?\C:\workspace\hanlin', source={'subagent': {'other': 'guardian'}}, compressed=False)
            _write_codex_rollout(sessions / '2026' / '12' / '23' / f'rollout-2026-12-23T12-03-00-{cid_out}.jsonl',
                                 cid_out, r'\\?\C:\Users\demo-user\Private', source='vscode', compressed=False)
            cfg_obj = dict(strict_scope=True, metrics=False, sources=[], discovery=[dict(
                provider='codex', source_id='codex-auto', project_id='hanlin-research',
                permission_scope='local_audit', workspaces=['C:\\workspace\\hanlin', 'C:\\workspace\\research'],
                sessions_root=str(sessions),
            )])
            cfg = root / 'config.json'
            cfg_bytes = json.dumps(cfg_obj, ensure_ascii=False).encode('utf-8')
            cfg.write_bytes(cfg_bytes)
            svc = Service(data, cfg)
            svc.call('init', {})
            sha = hashlib.sha256(cfg_bytes).hexdigest()

            rules, reports = discovery.expand(cfg_obj, cache_root=data, config_sha256=sha)
            self.assertEqual({r['conversation_id'] for r in rules}, {cid_ok, cid_zst})
            self.assertEqual(reports[0]['skipped'], {'outside_workspace': 1, 'subagent_session': 1})

            with patch.object(discovery, 'read_groups', wraps=discovery.read_groups) as reader:
                rules2, reports2 = discovery.expand(cfg_obj, cache_root=data, config_sha256=sha)
            self.assertEqual(reader.call_count, 0, '热缓存命中不应重复解析 Codex 会话')
            self.assertEqual({r['conversation_id'] for r in rules2}, {cid_ok, cid_zst})
            self.assertEqual(reports2[0]['cache_hits'], 4)

            # Full scan, role isolation (host-injected excluded from search/extraction), trace, preview.
            scan = svc.call('scan', {})
            self.assertEqual(scan['failed'], 0)
            msgs = svc.call('get_messages', dict(provider='codex', source_id='codex-auto', conversation_id=cid_ok))
            by_role = {m['role']: m for m in msgs['items']}
            self.assertEqual(set(by_role), {'human', 'assistant', 'tool', 'system'})
            self.assertFalse(by_role['system']['extraction_eligible'])
            self.assertTrue(by_role['human']['extraction_eligible'])
            self.assertEqual(by_role['tool']['parent_key'], 'line:5')

            # Host-injected <environment_context> must not appear in FTS search; real human text must.
            env_hits = svc.call('search_messages', dict(provider='codex', query='environment_context'))
            self.assertEqual(env_hits['total'], 0)
            real_hits = svc.call('search_messages', dict(provider='codex', query='只读 MCP'))
            self.assertGreaterEqual(real_hits['total'], 2)

            traced = svc.call('trace_evidence', dict(
                provider='codex', source_id='codex-auto', conversation_id=cid_zst,
                node_key=by_role['human']['node_key'],
            ))
            self.assertTrue(traced['original_text_verified'])

            preview = extract_sync.preview(svc, catalog=_catalog(), providers=['codex'])
            self.assertEqual(preview['model_calls'], 0)
            self.assertEqual(preview['windowization']['net_windows'], 2)
            self.assertEqual({w['provider'] for w in preview['windows']}, {'codex'})


if __name__ == '__main__':
    unittest.main()
