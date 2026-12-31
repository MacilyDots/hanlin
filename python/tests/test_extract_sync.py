from copy import deepcopy
from decimal import Decimal
import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

from hanlin_service import discovery, extract_sync, extractor
from hanlin_service.service import Service
from hanlin_service.vault import ServiceError

ROOT = Path(__file__).resolve().parents[1]
PROJECT = 'hanlin-research'
SIMPLE = '11111111-1111-4111-8111-111111111111'
COMPLEX = 'session-22222222-2222-4222-8222-222222222222'
AGVALID = '33333333-3333-4333-8333-333333333333'


def varint(value):
    out = bytearray()
    while value >= 128:
        out.append((value & 127) | 128); value >>= 7
    out.append(value)
    return bytes(out)


def field(number, value):
    return varint(number * 8 + 2) + varint(len(value)) + value


def metadata(*paths):
    blob = b''
    for text in paths:
        uri = b'file:///' + text.replace('\\', '/').lower().encode()
        blob += field(1, field(1, uri) + field(2, b'') + field(3, b''))
    return blob


def route_catalog(*, missing=None, missing_pricing=None, include_hardest=True):
    rows = []
    entries = [
        (extract_sync.ROUTES['simple'], 'DeepSeek V4.1 Flash', '0.00000015', '0.0000006'),
        (extract_sync.ROUTES['complex'], 'DeepSeek V4 Pro', '0.00000066', '0.00000198'),
    ]
    if include_hardest:
        entries.append((extract_sync.ROUTES['hardest'], 'Gemini 4 Neon', '0.000003', '0.000015'))
    missing_set = {missing} if isinstance(missing, str) else set(missing or ())
    missing_price_set = {missing_pricing} if isinstance(missing_pricing, str) else set(missing_pricing or ())
    for spec, display, prompt, completion in entries:
        if spec['id'] in missing_set:
            continue
        pricing = None if spec['id'] in missing_price_set else dict(prompt=prompt, completion=completion)
        rows.append(dict(id=spec['id'], display_name=display, pricing=pricing,
                         reasoning_levels=[spec['settings']['reasoning_effort']],
                         supported_reasoning_levels=[dict(effort=spec['settings']['reasoning_effort'])]))
    return dict(data=rows)


def event(cid, seq, role, text, *, source=None, host=False):
    if host:
        return dict(type='user/message', seq=seq, time=1700000000000 + seq,
                    data=dict(role='user', source=dict(kind='runtime-context'), content=[dict(type='text', text=text)]))
    if role == 'user':
        return dict(type='user/message', seq=seq, time=1700000000000 + seq,
                    data=dict(role='user', source=source or dict(kind='user'), content=[dict(type='text', text=text)]))
    return dict(type='assistant/message', seq=seq, time=1700000000000 + seq,
                data=dict(message=dict(id=f'a-{seq}', role='assistant', source=dict(kind='model'), content=[dict(type='text', text=text)])))


def add_dsh(root, cid, messages):
    folder = root / cid
    folder.mkdir(parents=True, exist_ok=True)
    lines = [dict(version=4, id=cid)] + [event(cid, i, role, text, host=host)
                                        for i, (role, text, host) in enumerate(((m + (False,))[:3] for m in messages), 1)]
    (folder / 'session.v4.jsonl').write_text(''.join(json.dumps(x, ensure_ascii=False) + '\n' for x in lines), encoding='utf-8')


def add_ag(root, cid, workspace, messages, *, metadata_ok=True):
    brain = root / 'brain' / cid / '.system_generated' / 'logs'
    brain.mkdir(parents=True, exist_ok=True)
    lines = []
    for i, (role, text) in enumerate(messages):
        if role == 'human':
            lines.append(dict(type='USER_INPUT', source='USER_EXPLICIT', content='<USER_REQUEST>\n' + text + '\n</USER_REQUEST>', created_at=1700000000 + i, step_index=i * 2))
        else:
            lines.append(dict(type='PLANNER_RESPONSE', source='MODEL', content=text, created_at=1700000000 + i, step_index=i * 2 + 1))
    (brain / 'transcript.jsonl').write_text(''.join(json.dumps(x, ensure_ascii=False) + '\n' for x in lines), encoding='utf-8')
    conv = root / 'conversations'
    conv.mkdir(exist_ok=True)
    db = sqlite3.connect(conv / (cid + '.db'))
    db.execute('CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB)')
    if metadata_ok:
        db.execute('INSERT INTO trajectory_metadata_blob VALUES (?,?)', ('main', metadata(workspace)))
    db.commit(); db.close()


def valid_model_answer(request, *, usage=True, raw_text=None):
    payload = json.loads(request['messages'][1]['content'])
    messages = {item['tag']: item for item in payload['messages']}
    candidate = dict(category='decision', summary='隔离测试报告附带时间', sender='human', content_author='human',
                     decision_maker='human', effective_time=None, current_status='current', origin='direct',
                     project_id=None, project_evidence=None,
                     evidence=[dict(tag='m1', quote=messages['m1']['content']),
                               dict(tag='m2', quote=messages['m2']['content'])])
    content = raw_text if raw_text is not None else json.dumps(dict(candidates=[candidate]), ensure_ascii=False)
    raw = dict(choices=[dict(finish_reason='stop', message=dict(content=content))])
    if usage is not False:
        raw['usage'] = dict(prompt_tokens=100, completion_tokens=40)
    return raw


class ExtractSyncTests(unittest.TestCase):
    def setUp(self):
        (ROOT / '_tmp').mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(prefix='extract-sync-test-', dir=ROOT / '_tmp')
        self.root = Path(self.tmp.name)
        self.dsh = self.root / 'sessions' / '--C-workspace-hanlin--'
        self.ag = self.root / 'ag'
        self.dsh.mkdir(parents=True)
        self.data = self.root / 'data'
        self.config = self.root / 'config.json'
        simple = [('user', '项目名称：project-alpha', False),
                  ('assistant', '在空副本先运行扫描，再复扫比对结果。', False),
                  ('user', '我已经实测通过，同源复扫为零。', False),
                  ('assistant', '已记录这次验收。', False),
                  ('user', '宿主运行上下文', True)]
        add_dsh(self.dsh, SIMPLE, simple)
        add_ag(self.ag, AGVALID, 'C:/workspace/hanlin', [('human', '项目名称：project-alpha 和 project-beta'), ('assistant', '先保存。')])
        complex_messages = []
        for i in range(9):
            role = 'user' if i % 2 == 0 else 'assistant'
            text = ('项目名称：' + ('project-alpha 与 project-beta' if i == 0 else f'第{i}轮长讨论内容 ' + 'x' * 1500))
            complex_messages.append((role, text, False))
        add_dsh(self.dsh, COMPLEX, complex_messages)
        add_ag(self.ag, '66666666-6666-4666-8666-666666666666', 'C:/Private', [('human', '私人内容不得读取'), ('assistant', '不应入库')])
        add_ag(self.ag, '77777777-7777-4777-8777-777777777777', 'C:/Private', [('human', '无法证实')], metadata_ok=False)
        add_dsh(self.dsh, '88888888-8888-4888-8888-888888888888', [('user', '仅宿主注入，无普通对话', True)])
        cfg = dict(sources=[], discovery=[
            dict(provider='dsh', source_id='dsh-workspace', project_id=PROJECT, permission_scope='local_audit', workspace='C:\\workspace\\hanlin', session_root=str(self.dsh)),
            dict(provider='antigravity', source_id='ag-workspaces', project_id=PROJECT, permission_scope='local_audit', workspaces=['C:\\workspace\\hanlin', 'C:\\workspace\\research'], brain_root=str(self.ag / 'brain'), conversations_root=str(self.ag / 'conversations')),
        ])
        self.config.write_text(json.dumps(cfg), encoding='utf-8')
        self.service = Service(self.data, self.config)
        self.assertEqual(self.service.call('init', {})['schema_version'], 2)
        self.scan = self.service.call('scan', {})
        self.assertEqual(self.scan['failed'], 0, self.scan)
        self.catalog = route_catalog()

    def tearDown(self):
        self.tmp.cleanup()

    def preview(self, memory=None, route_mode='two_tier'):
        return extract_sync.preview(self.service, catalog=self.catalog, memory_paths=memory or [],
                                    gateway_checked_at='2026-12-22T00:00:00Z', route_mode=route_mode)

    def test_discovery_filters_foreign_and_unprovable_transcript(self):
        rows = self.service.call('list_conversations', {})['items']
        self.assertEqual({x['conversation_id'] for x in rows}, {SIMPLE, COMPLEX, AGVALID})
        self.assertTrue(all(x['provider'] in ('dsh', 'antigravity') for x in rows))
        from hanlin_service import discovery
        _, reports = discovery.expand(json.loads(self.config.read_bytes()))
        dsh, ag = reports
        self.assertEqual(dsh['discovered'], 2)
        self.assertEqual(dsh['candidates'], 3)
        self.assertEqual(dsh['skipped'], {'invalid_unreadable_or_no_importable_rows': 1})
        self.assertEqual(ag['discovered'], 1)
        self.assertEqual(ag['skipped'].get('outside_or_mixed_workspace'), 1)
        self.assertEqual(ag['skipped'].get('unprovable_workspace'), 1)
        self.assertEqual(self.scan['failed'], 0)

    def test_route_evidence_exact_ids_and_missing_route_blocks(self):
        evidence = extract_sync.resolve_routes(self.catalog)
        self.assertEqual(evidence['routes']['simple']['id'], 'deepseek/deepseek-flash')
        self.assertEqual(evidence['routes']['complex']['id'], 'deepseek/deepseek-v4-pro')
        self.assertFalse(evidence['hardest_status']['enabled'])
        self.assertTrue(evidence['routes']['missing_unqualified_variant']['blocked'])
        with self.assertRaises(ServiceError) as caught:
            extract_sync.resolve_routes(route_catalog(missing='deepseek/deepseek-flash'))
        self.assertEqual(caught.exception.code, 'MODEL_UNAVAILABLE')
        with self.assertRaises(ServiceError) as caught_complex:
            extract_sync.resolve_routes(route_catalog(missing='deepseek/deepseek-v4-pro'))
        self.assertEqual(caught_complex.exception.code, 'MODEL_UNAVAILABLE')
        with self.assertRaises(ServiceError) as caught_price:
            extract_sync.resolve_routes(route_catalog(missing_pricing='deepseek/deepseek-v4-pro'))
        self.assertEqual(caught_price.exception.code, 'MODEL_UNAVAILABLE')

    def test_two_tier_default_succeeds_without_gemini_and_records_hardest_status(self):
        self.catalog = route_catalog(include_hardest=False)
        evidence = extract_sync.resolve_routes(self.catalog, route_mode='two_tier')
        self.assertEqual(evidence['routes']['complex']['id'], 'deepseek/deepseek-v4-pro')
        self.assertFalse(evidence['hardest_status']['enabled'])
        self.assertFalse(evidence['hardest_status']['registered_in_gateway'])
        self.assertEqual(evidence['hardest_status']['id'], 'google/models/gemini-4-neon')
        plan = self.preview(route_mode='two_tier')
        self.assertEqual(plan['model_calls'], 0)
        self.assertEqual(plan['cost_usd'], 0)
        self.assertEqual(plan['routing']['tiers']['hardest']['windows'], 0)
        complex_one = next(x for x in plan['windows'] if x['conversation_id'] == COMPLEX)
        self.assertEqual((complex_one['tier'], complex_one['model_id']), ('complex', 'deepseek/deepseek-v4-pro'))

    def test_three_tier_requires_hardest_and_routes_only_extreme_windows_to_gemini(self):
        # 缺 hardest 精确模型或缺少公开价格时，three_tier 依然 fail-closed 阻断
        with self.assertRaises(ServiceError) as caught_missing:
            extract_sync.resolve_routes(route_catalog(include_hardest=False), route_mode='three_tier')
        self.assertEqual(caught_missing.exception.code, 'MODEL_UNAVAILABLE')
        with self.assertRaises(ServiceError) as caught_price:
            extract_sync.resolve_routes(route_catalog(missing_pricing='google/models/gemini-4-neon'), route_mode='three_tier')
        self.assertEqual(caught_price.exception.code, 'MODEL_UNAVAILABLE')

        # 极端困难窗（>=24000 字且 >=20 条消息）才分流 hardest；一般复杂窗仍优先走 deepseek/deepseek-v4-pro
        hardest_cid = 'session-99999999-9999-4999-8999-999999999999'
        hardest_msgs = [
            ('user' if i % 2 == 0 else 'assistant', f'project-alpha 与 project-beta 第{i}轮极端复杂复核 ' + 'h' * 1250, False)
            for i in range(20)
        ]
        add_dsh(self.dsh, hardest_cid, hardest_msgs)
        self.assertEqual(self.service.call('scan', {})['failed'], 0)
        plan = self.preview(route_mode='three_tier')
        self.assertEqual(plan['route_mode'], 'three_tier')
        self.assertTrue(plan['routing']['evidence']['hardest_status']['enabled'])
        by_cid = {w['conversation_id']: w for w in plan['windows']}
        self.assertEqual((by_cid[SIMPLE]['tier'], by_cid[SIMPLE]['model_id']), ('simple', 'deepseek/deepseek-flash'))
        self.assertEqual((by_cid[COMPLEX]['tier'], by_cid[COMPLEX]['model_id']), ('complex', 'deepseek/deepseek-v4-pro'))
        self.assertEqual((by_cid[AGVALID]['tier'], by_cid[AGVALID]['model_id']), ('complex', 'deepseek/deepseek-v4-pro'))
        self.assertEqual((by_cid[hardest_cid]['tier'], by_cid[hardest_cid]['model_id']), ('hardest', 'google/models/gemini-4-neon'))
        self.assertEqual(plan['routing']['tiers']['hardest']['windows'], 1)
        self.assertEqual(plan['routing']['tiers']['complex']['windows'], 2)

    def test_config_extract_routes_override_enforces_gateway_and_schema_gates(self):
        cfg = json.loads(self.config.read_bytes())
        cfg['extract_routes'] = dict(complex=dict(id='opencode-go/gpt-6-luna', reasoning_effort='low'))
        self.config.write_text(json.dumps(cfg), encoding='utf-8')
        # 网关中未注册覆盖模型时必须 fail-closed
        with self.assertRaises(ServiceError) as caught:
            self.preview(route_mode='two_tier')
        self.assertEqual(caught.exception.code, 'MODEL_UNAVAILABLE')
        # 网关已注册精确覆盖模型且具备公开价格与 low 推理级别时放行
        catalog = deepcopy(self.catalog)
        catalog['data'].append(dict(
            id='opencode-go/gpt-6-luna', display_name='GPT-6 Luna',
            pricing=dict(prompt='0.0000001', completion='0.0000005'),
            reasoning_levels=['low'], supported_reasoning_levels=[dict(effort='low')],
        ))
        self.catalog = catalog
        plan = self.preview(route_mode='two_tier')
        complex_one = next(x for x in plan['windows'] if x['conversation_id'] == COMPLEX)
        self.assertEqual(complex_one['model_id'], 'opencode-go/gpt-6-luna')
        # 未知档位必须被配置门禁拦截
        cfg['extract_routes'] = dict(unknown_tier=dict(id='deepseek/deepseek-v4-pro'))
        self.config.write_text(json.dumps(cfg), encoding='utf-8')
        with self.assertRaises(ServiceError) as caught_cfg:
            self.preview(route_mode='two_tier')
        self.assertEqual(caught_cfg.exception.code, 'CONFIG_INVALID')

    def test_config_route_mode_is_validated_and_exposed_to_cli_default(self):
        from hanlin_service import access
        cfg = json.loads(self.config.read_bytes())
        cfg['extract_routes'] = {
            'mode': 'three_tier',
            'complex': dict(id='deepseek/deepseek-v4-pro', reasoning_effort='low'),
        }
        self.config.write_text(json.dumps(cfg), encoding='utf-8')
        self.assertEqual(extract_sync.configured_route_mode_for_service(self.service), 'three_tier')
        self.assertEqual(extract_sync._config_routes(self.service)['complex']['id'], 'deepseek/deepseek-v4-pro')
        access._authorization_config(self.config)
        cfg['extract_routes']['mode'] = 'always'
        self.config.write_text(json.dumps(cfg), encoding='utf-8')
        with self.assertRaises(ServiceError) as caught:
            extract_sync.configured_route_mode_for_service(self.service)
        self.assertEqual(caught.exception.code, 'CONFIG_INVALID')
        with self.assertRaises(ServiceError) as caught_access:
            access._authorization_config(self.config)
        self.assertEqual(caught_access.exception.code, 'CONFIG_INVALID')

    def test_preview_is_zero_call_and_routes_two_tiers(self):
        plan = self.preview()
        self.assertEqual(plan['model_calls'], 0)
        self.assertEqual(plan['cost_usd'], 0)
        self.assertEqual(plan['estimate']['windows'], 3)
        simple = next(x for x in plan['windows'] if x['conversation_id'] == SIMPLE)
        complex_one = next(x for x in plan['windows'] if x['conversation_id'] == COMPLEX)
        self.assertEqual((simple['tier'], simple['model_id'], simple['request_settings']['reasoning_effort']), ('simple', 'deepseek/deepseek-flash', 'high'))
        self.assertEqual((complex_one['tier'], complex_one['model_id'], complex_one['request_settings']['reasoning_effort']), ('complex', 'deepseek/deepseek-v4-pro', 'low'))
        self.assertEqual(complex_one['request_settings']['response_format'], {'type': 'json_object'})
        self.assertNotIn('content', simple)
        self.assertEqual(simple['origin'], 'history_baseline')
        self.assertGreater(plan['estimate']['estimated_usd'], 0)
        selected = extract_sync.preview(self.service, catalog=self.catalog, memory_paths=[], providers=['antigravity'])
        self.assertEqual({w['provider'] for w in selected['windows']}, {'antigravity'})
        self.assertEqual(selected['discovery']['authorized_provider_counts'], {'antigravity': 1})

    def test_schedule_tick_uses_discovered_rules_without_duplicates(self):
        from hanlin_service.periodic import control
        self.assertFalse(control(self.service, 'resume')['paused'])
        tick = control(self.service, 'tick')
        self.assertEqual(tick['outcome'], 'ok')
        self.assertEqual(tick['scan']['failed'], 0)
        self.assertEqual(len(tick['scan']['items']), 3)
        self.assertTrue(all(item.get('stat_only') and item.get('inserted') == 0 for item in tick['scan']['items']))
        self.assertEqual(self.service.call('list_conversations', {})['total'], 3)

    def test_access_discovery_is_cached_between_reads_and_refreshed_at_scan(self):
        self.service = Service(self.data, self.config, cache_scan_grants=True)
        self.service._access()
        cached_rules = self.service._access_cache[1]
        self.assertEqual(self.service.call('list_conversations', {})['total'], 3)
        self.assertIs(self.service._access_cache[1], cached_rules)
        self.assertEqual(self.service.call('scan', {})['failed'], 0)
        refreshed_rules = self.service._access_cache[1]
        self.assertIsNot(refreshed_rules, cached_rules)
        self.service.call('list_conversations', {})
        self.assertIs(self.service._access_cache[1], refreshed_rules)

    def test_dedupe_anchor_hash_text_and_readonly(self):
        memory = self.root / 'existing.json'
        payload = dict(entries=[
            dict(id='mem-anchor', source=dict(sessionId=COMPLEX, seq=2, ref=f'sha256:{"a"*64}/dsh/2-2'), content='不同的历史摘要，但与窗口来源锚点重叠。'),
            dict(id='mem-anchor-ag', source=dict(sessionId=AGVALID, seq=2), content='另一个已有摘要，仅由来源锚点覆盖。'),
            dict(id='mem-text', content='在空副本先运行扫描，再复扫比对结果。'),
        ])
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode('utf-8')
        memory.write_bytes(raw)
        before = hashlib.sha256(memory.read_bytes()).hexdigest()
        plan = self.preview([memory])
        self.assertEqual(plan['windowization']['dedupe_skipped_windows'], 3)
        self.assertEqual(plan['estimate']['windows'], 0)
        self.assertEqual({x['reason'] for x in plan['dedupe']['skipped']}, {'source_anchor', 'normalized_text_exact'})
        self.assertEqual(hashlib.sha256(memory.read_bytes()).hexdigest(), before)
        self.assertEqual(plan['dedupe']['memory'][0]['entries'], 3)

    def test_confirmation_failure_no_advance_retry_pending_and_zero_new(self):
        plan = self.preview()
        plan_id = plan['plan_id']
        calls = []
        def forbidden(request):
            calls.append(request)
            raise ServiceError('OFFLINE_STUB_FAILURE', 'offline stub failure')
        with self.assertRaises(ServiceError) as caught:
            extract_sync.run(self.service, plan_id=plan_id, confirm=False, transport=forbidden)
        self.assertEqual(caught.exception.code, 'CONFIRMATION_REQUIRED')
        self.assertEqual(calls, [])
        (self.root / 'target').mkdir()
        failed = extract_sync.run(self.service, plan_id=plan_id, confirm=True, transport=forbidden, library_root=str(self.root / 'target'))
        self.assertEqual(failed['status'], 'failed')
        self.assertTrue(all('watermark' not in x for x in failed['windows'] if x['status'] == 'failed'))
        wm_path = self.data / 'extract-watermarks.json'
        before = json.loads(wm_path.read_bytes())['payload']['entries']
        self.assertEqual(before, {})
        simple_window = next(w for w in plan['windows'] if w['conversation_id'] == SIMPLE)
        def answer(request):
            calls.append(request)
            payload = json.loads(request['messages'][1]['content'])
            msgs = {m['tag']: m for m in payload['messages']}
            candidate = dict(category='decision', summary='隔离测试报告附带时间', sender='human', content_author='human',
                             decision_maker='human', effective_time=None, current_status='current', origin='direct', project_id=None,
                             project_evidence=None,
                             evidence=[dict(tag='m1', quote=msgs['m1']['content']), dict(tag='m2', quote=msgs['m2']['content'])])
            return dict(choices=[dict(finish_reason='stop', message=dict(content=json.dumps(dict(candidates=[candidate]), ensure_ascii=False)))], usage=dict(prompt_tokens=100, completion_tokens=40))
        # Retry accepts the same frozen plan; the previously failed window is not watermarked. This stub only answers the simple window.
        done = extract_sync.run(self.service, plan_id=plan_id, confirm=True, transport=answer, library_root=str(self.root / 'target'))
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['summary']['processed'], 3)
        self.assertEqual(done['summary']['pending_inserted'], 2)
        self.assertGreaterEqual(done['summary']['gate_blocked'], 1)
        self.assertEqual(done['summary']['actual_model_calls'], 3)
        self.assertEqual(done['actual_cost_usd'], 0.000329)
        target = json.loads((self.root / 'target' / 'hanlin-data' / 'memory.json').read_bytes())
        self.assertEqual(len(target['entries']), 2)
        added = target['entries'][0]
        self.assertEqual((added['status'], added['approval'], added['lifecycle'], added['verification'], added['locked']),
                         ('candidate', 'Pending', 'Draft', 'Unverified', False))
        self.assertEqual(added['projectId'], 'hanlin-service')
        self.assertEqual([r['model'] for r in calls[3:]], ['deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-pro'])
        self.assertEqual(failed['summary']['actual_model_calls'], 3)
        self.assertFalse(failed['cost_complete'])
        self.assertEqual(len(failed['unknown_cost']), 3)
        self.assertEqual(failed['known_actual_cost_usd'], 0)
        request = calls[3]
        self.assertEqual(request['model'], 'deepseek/deepseek-flash')
        self.assertEqual(request['reasoning_effort'], 'high')
        self.assertEqual(request['max_tokens'], 16384)
        again = extract_sync.run(self.service, plan_id=plan_id, confirm=True, transport=answer, library_root=str(self.root / 'target'))
        self.assertEqual(again['summary']['already_processed'], 3)
        self.assertEqual(again['summary']['actual_model_calls'], 0)
        self.assertEqual(len(calls), 6)  # three failed attempts in run1 + three successful retry calls; replay adds none
        second = self.preview()
        self.assertEqual(second['windowization']['net_windows'], 0)

    def test_budget_reserved_before_model_calls_and_limit_skips_without_advance(self):
        plan = self.preview()
        minimum = min(Decimal(str(w['estimate']['cost_usd'])) for w in plan['windows'])
        calls = []
        result = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True,
                                  max_usd=float(minimum * Decimal('0.99')),
                                  transport=lambda request: calls.append(request))
        self.assertEqual(calls, [])
        self.assertEqual(result['summary']['processed'], 0)
        self.assertEqual(result['summary']['actual_model_calls'], 0)
        self.assertEqual(result['summary']['windows_over_limit'], len(plan['windows']))
        self.assertEqual(json.loads((self.data / 'extract-watermarks.json').read_bytes())['payload']['entries'], {})

    def test_two_tier_thresholds_ignore_turn_count_and_require_only_tight_triggers(self):
        short_many = [dict(content=f'project-alpha 第{i}条短讨论') for i in range(30)]
        self.assertEqual(extract_sync._complexity(short_many), ('simple', ['short_single_project']))
        wide = [dict(content='x' * 4001) for _ in range(3)]
        tier, flags = extract_sync._complexity(wide)
        self.assertEqual((tier, flags), ('complex', ['more_than_12000_chars']))
        self.assertEqual(extract_sync._complexity([dict(content='x' * 6000)])[0], 'simple')
        report = [dict(content='原始报告\n' + 'r' * 6000)]
        self.assertEqual(extract_sync._complexity(report)[0], 'complex')
        mixed = [dict(content='project-alpha 和 project-beta 的交叉讨论')]
        self.assertIn('multiple_projects', extract_sync._complexity(mixed)[1])
        with self.assertRaises(ServiceError) as caught:
            self.preview(route_mode='unsupported')
        self.assertEqual(caught.exception.code, 'INVALID_ARGUMENT')

    def test_all_simple_preview_and_real_transport_contract_stay_on_flash(self):
        self.catalog = route_catalog(missing='deepseek/deepseek-v4-pro', include_hardest=False)
        plan = self.preview(route_mode='all_simple')
        self.assertEqual((plan['route_mode'], plan['routing']['mode']), ('all_simple', 'all_simple'))
        self.assertEqual(len(plan['windows']), 3)
        self.assertTrue(all(w['tier'] == 'simple' and w['model_id'] == 'deepseek/deepseek-flash'
                             and w['request_settings'] == dict(reasoning_effort='high', max_tokens=16384,
                                                              response_format={'type': 'json_object'})
                            for w in plan['windows']))
        self.assertEqual(plan['routing']['tiers']['complex']['windows'], 0)
        self.assertEqual(plan['estimate']['estimated_usd'],
                         round(sum(w['estimate']['cost_usd'] for w in plan['windows']), 6))
        (self.root / 'target').mkdir()
        calls = []
        def transport(request):
            calls.append(request)
            return valid_model_answer(request)
        done = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True, transport=transport,
                                library_root=str(self.root / 'target'), max_consecutive_failures=2)
        self.assertEqual(done['status'], 'completed')
        self.assertEqual(done['route_mode'], 'all_simple')
        self.assertEqual(done['summary']['processed'], 3)
        self.assertEqual(done['summary']['actual_model_calls'], 3)
        self.assertEqual(done['actual_cost_usd'], 0.000117)
        self.assertTrue(all(r['model'] == 'deepseek/deepseek-flash' and r['reasoning_effort'] == 'high'
                             and r['max_tokens'] == 16384 and r['response_format'] == {'type': 'json_object'}
                            for r in calls))
        self.assertFalse(any('gemini' in r['model'] for r in calls))
        target = json.loads((self.root / 'target' / 'hanlin-data' / 'memory.json').read_bytes())
        self.assertTrue(target['entries'])
        self.assertTrue(all(e['status'] == 'candidate' and e['approval'] == 'Pending' and e['lifecycle'] == 'Draft'
                            for e in target['entries']))
        self.assertEqual(len(json.loads((self.data / 'extract-watermarks.json').read_bytes())['payload']['entries']), 3)
        self.assertEqual(self.preview(route_mode='all_simple')['windowization']['net_windows'], 0)

    def test_failed_window_blocks_later_windows_in_same_session_across_batches(self):
        with patch.object(extract_sync, 'MAX_MESSAGES', 2):
            plan = self.preview(route_mode='all_simple')
        first, following = plan['windows'][:2]
        self.assertEqual(first['conversation_id'], following['conversation_id'])
        outcomes = iter(['invalid JSON'] + ['{"candidates":[]}'] * len(plan['windows']))
        run = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True,
                               transport=lambda request: valid_model_answer(request, raw_text=next(outcomes)))
        statuses = {row['window_id']: row['status'] for row in run['windows']}
        self.assertEqual(statuses[first['id']], 'failed')
        self.assertEqual(statuses[following['id']], 'blocked_by_previous_window')
        self.assertGreater(run['summary']['processed'], 0)
        again = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True, skip_windows=[first['id']],
                                 transport=lambda _: self.fail('已有回执或被失败窗阻塞'))
        self.assertEqual(again['summary']['actual_model_calls'], 0)

    def test_recovery_splits_only_unfinished_positions_and_preserves_source_order(self):
        original = self.preview(route_mode='all_simple')
        window = next(x for x in original['windows'] if x['conversation_id'] == COMPLEX)
        recovered = extract_sync.preview(self.service, catalog=self.catalog, route_mode='all_simple',
            recovery_plan=original['plan_id'], split_windows=[window['id']])
        parts = [x for x in recovered['windows'] if x['recovery_parent'] == window['id']]
        self.assertGreater(len(parts), 1)
        self.assertEqual([p for x in parts for p in x['positions']], window['positions'])
        self.assertTrue(all(x['model_id']=='deepseek/deepseek-flash' for x in recovered['windows']))

    def test_recovery_keeps_antigravity_time_and_rejects_duplicate_source_positions(self):
        from hanlin_service.extractor_contract import context
        transcript = self.ag / 'brain' / AGVALID / '.system_generated' / 'logs' / 'transcript.jsonl'
        events = [json.loads(line) for line in transcript.read_bytes().splitlines()]
        events[0]['created_at'], events[1]['created_at'] = events[1]['created_at'], events[0]['created_at']
        transcript.write_text(''.join(json.dumps(x)+'\n' for x in events), encoding='utf-8')
        original = self.preview(route_mode='all_simple')
        w = next(x for x in original['windows'] if x['conversation_id'] == AGVALID)
        spec = dict(id=w['id'], provider=w['provider'], source_id=w['source_id'], conversation_id=AGVALID,
                    kind='memory', start=w['start_seq'], end=w['end_seq'], positions=w['positions'], clip_chars=2400)
        with self.assertRaises(ValueError):
            extractor.build_case(self.service, spec)
        case = extractor.build_case(self.service, dict(spec, allow_antigravity_line_order=True))
        self.assertEqual(case['timestamp_inversions'], [(1,2)])
        self.assertGreater(case['payload']['messages'][0]['time'], case['payload']['messages'][1]['time'])
        self.assertEqual(case['payload_sha256'], w['payload_sha256'])
        case['source_anchors'][1]['ordinal'] = 1
        with self.assertRaises(ValueError):
            context(case)

    def test_recovery_can_replace_truncated_antigravity_content_without_changing_timestamps(self):
        original = self.preview(route_mode='all_simple')
        window = next(x for x in original['windows'] if x['conversation_id'] == AGVALID)
        transcript = self.ag / 'brain' / AGVALID / '.system_generated' / 'logs' / 'transcript.jsonl'
        events = [json.loads(line) for line in transcript.read_bytes().splitlines()]
        line = window['positions'][-1]
        events[line-1]['content'] += '（完整原文）'
        transcript.write_text(''.join(json.dumps(x)+'\n' for x in events), encoding='utf-8')
        recovered = extract_sync.preview(self.service, catalog=self.catalog, route_mode='all_simple',
                                         recovery_plan=original['plan_id'])
        part = next(x for x in recovered['windows'] if x['conversation_id'] == AGVALID)
        self.assertEqual(part['recovery_full_content_positions'], [line])

    def test_sync_pending_writer_preserves_project_with_independent_evidence(self):
        plan = extract_sync.preview(self.service, catalog=self.catalog, providers=['dsh'], route_mode='all_simple')
        (self.root / 'target').mkdir()
        def answer(request):
            first = json.loads(request['messages'][1]['content'])['messages'][0]
            quote = '项目名称：project-alpha'
            self.assertIn(quote, first['content'])
            proof = dict(tag=first['tag'], quote=quote)
            candidate = dict(category='decision', summary='隔离项目证据测试', sender='human', content_author='human',
                             decision_maker='human', effective_time=None, current_status='current', origin='direct',
                             project_id='project-alpha', project_evidence=proof, evidence=[proof])
            return valid_model_answer(request, raw_text=json.dumps(dict(candidates=[candidate])))
        result = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True, transport=answer,
                                  max_windows=1, library_root=self.root / 'target')
        self.assertEqual(result['summary']['pending_inserted'], 1)
        target = json.loads((self.root / 'target' / 'hanlin-data' / 'memory.json').read_bytes())
        self.assertEqual((target['entries'][0]['projectId'], target['entries'][0]['approval']), ('project-alpha', 'Pending'))

    def test_history_scan_failure_excludes_only_the_unavailable_source(self):
        plan = self.preview(route_mode='all_simple')
        scan = self.service.call('scan', {})
        failed = next(i for i in scan['items'] if i['conversation_id'] == SIMPLE)
        failed.update(status='failed', error='SOURCE_CHANGED')
        scan['failed'] = 1
        with patch.object(self.service, 'scan_for_history_cleanup', return_value=scan):
            result = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True,
                                      transport=lambda _: dict(choices=[dict(finish_reason='stop', message=dict(content='{"candidates":[]}'))],
                                                               usage=dict(prompt_tokens=1, completion_tokens=1)))
        self.assertEqual(result['summary']['actual_model_calls'], 2)
        self.assertEqual(result['failures'][0]['code'], 'STALE_PLAN')
        self.assertNotIn(f'dsh:{SIMPLE}', json.loads((self.data / 'extract-watermarks.json').read_bytes())['payload']['entries'])

    def test_live_path_rejects_mismatched_gateway_route_before_pending(self):
        plan = self.preview(route_mode='all_simple')
        with patch.object(extract_sync, 'gateway', side_effect=lambda _, request, tag:
                          ({**valid_model_answer(request), 'model': 'unexpected'},
                           {'X-Magpie-Model': 'unexpected', 'X-Magpie-Provider': 'unexpected'})) as fake:
            result = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True, max_usd=0.05)
        self.assertEqual(fake.call_count, 1)
        self.assertEqual(result['stopped_reason'], 'unexpected_response_route')
        self.assertEqual(result['summary']['pending_inserted'], 0)
        self.assertEqual(result['failures'][0]['code'], 'MODEL_MISMATCH')
        self.assertEqual(json.loads((self.data / 'extract-watermarks.json').read_bytes())['payload']['entries'], {})

    def test_failures_continue_independent_windows_and_breaker_preserves_progress(self):
        plan = self.preview(route_mode='all_simple')
        # 第一窗模型返回畸形 JSON，但 usage 已知：记录费用、失败不推进，继续处理后两窗。
        calls = []
        def first_bad(request):
            calls.append(request)
            if len(calls) == 1:
                return valid_model_answer(request, raw_text='{not-json')
            return valid_model_answer(request)
        (self.root / 'target').mkdir()
        partial = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True, transport=first_bad,
                                   library_root=str(self.root / 'target'), max_consecutive_failures=2)
        self.assertEqual(partial['status'], 'partial')
        self.assertEqual(partial['summary']['processed'], 2)
        self.assertEqual(partial['summary']['actual_model_calls'], 3)
        self.assertEqual(len(partial['failures']), 1)
        self.assertEqual(partial['failures'][0]['code'], 'MODEL_RESPONSE_INVALID')
        self.assertEqual(partial['failures'][0]['usage']['prompt_tokens'], 100)
        self.assertEqual(partial['failures'][0]['model_id'], 'deepseek/deepseek-flash')
        self.assertEqual(partial['actual_cost_usd'], 0.000117)
        self.assertEqual(len(partial['unknown_cost']), 0)
        entries = json.loads((self.data / 'extract-watermarks.json').read_bytes())['payload']['entries']
        self.assertEqual(len(entries), 2)
        first = plan['windows'][0]
        self.assertNotIn(f"{first['provider']}:{first['conversation_id']}", entries)

    def test_consecutive_failure_breaker_stops_at_threshold_without_watermarks(self):
        plan = self.preview(route_mode='all_simple')
        calls = []
        def always_bad(request):
            calls.append(request)
            return valid_model_answer(request, raw_text='not a JSON object')
        result = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True, transport=always_bad,
                                  max_usd=0.05, max_windows=5, max_consecutive_failures=2)
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(result['stopped_reason'], 'consecutive_failures')
        self.assertEqual(result['summary']['actual_model_calls'], 2)
        self.assertEqual(len(result['failures']), 2)
        self.assertEqual(result['actual_cost_usd'], 0.000078)
        self.assertEqual(json.loads((self.data / 'extract-watermarks.json').read_bytes())['payload']['entries'], {})

    def test_missing_usage_is_recorded_unknown_and_does_not_fake_actual_cost(self):
        plan = self.preview(route_mode='all_simple')
        (self.root / 'target').mkdir()
        result = extract_sync.run(self.service, plan_id=plan['plan_id'], confirm=True, max_windows=1,
                                  transport=lambda request: valid_model_answer(request, usage=False),
                                  library_root=str(self.root / 'target'), max_consecutive_failures=2)
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['summary']['processed'], 1)
        self.assertIsNone(result['actual_cost_usd'])
        self.assertFalse(result['cost_complete'])
        self.assertEqual(result['known_actual_cost_usd'], 0)
        self.assertEqual(len(result['unknown_cost']), 1)
        self.assertEqual(result['unknown_cost'][0]['reason'], 'USAGE_MISSING')
        self.assertGreater(result['unknown_cost'][0]['reserved_estimate_usd'], 0)
        self.assertGreater(result['reserved_cost_usd'], 0)

    def test_pre_high_frozen_plan_requires_fresh_preview(self):
        plan_id = self.preview()['plan_id']
        path = self.data / 'extract-plans' / (plan_id + '.json')
        plan = extract_sync.state_read(path, '测试计划')
        plan['routing']['evidence']['routes']['simple']['settings']['reasoning_effort'] = 'none'
        del plan['sha256']
        plan['sha256'] = extract_sync.digest(extract_sync.encode(plan))
        extract_sync.state_write(path, plan)
        transport = unittest.mock.Mock()
        with self.assertRaises(ServiceError) as caught:
            extract_sync.run(self.service, plan_id=plan_id, confirm=True, transport=transport)
        self.assertEqual(caught.exception.code, 'STALE_PLAN')
        transport.assert_not_called()

    def test_gateway_total_accounts_for_reasoning_omitted_from_completion(self):
        prices = extract_sync._prices(extract_sync.resolve_routes(route_catalog()))
        raw = dict(usage=dict(prompt_tokens=100, completion_tokens=5, total_tokens=125))
        usage = extract_sync._usage(raw, 'complex', prices)
        self.assertEqual(usage['completion_tokens'], 5)
        self.assertEqual(usage['billed_completion_tokens'], 25)
        self.assertEqual(usage['actual_cost_usd'], 0.0001155)
        raw['usage']['total_tokens'] = 104
        self.assertIsNone(extract_sync._usage(raw, 'complex', prices))

    def test_new_conversation_and_incremental_activity_after_watermark(self):
        first = self.preview()
        # Simulate only the successful watermark advancement for one conversation.
        state_path = self.data / 'extract-watermarks.json'
        state = json.loads(state_path.read_bytes())
        payload = state['payload']
        payload['entries'][f'dsh:{SIMPLE}'] = dict(last_extracted_seq=5, source_sha256='a'*64, updated_at='2026-12-22T00:00:00Z', provider='dsh', conversation_id=SIMPLE)
        state['sha256'] = extract_sync.digest(extract_sync.encode(payload))
        state_path.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
        add_dsh(self.dsh, '55555555-5555-4555-8555-555555555555', [('user', '项目名称：project-gamma'), ('assistant', '新会话回应。')])
        self.assertEqual(self.service.call('scan', {})['failed'], 0)
        with (self.dsh / SIMPLE / 'session.v4.jsonl').open('a', encoding='utf-8') as out:
            out.write(json.dumps(event(SIMPLE, 6, 'user', '项目名称：project-alpha 的续写问题。'), ensure_ascii=False) + '\n')
            out.write(json.dumps(event(SIMPLE, 7, 'assistant', '续写回答。'), ensure_ascii=False) + '\n')
        self.assertEqual(self.service.call('scan', {})['failed'], 0)
        second = self.preview()
        by_conv = {}
        for w in second['windows']:
            by_conv.setdefault(w['conversation_id'], []).append(w)
        self.assertEqual(json.loads(state_path.read_bytes())['payload']['entries'][f'dsh:{SIMPLE}']['last_extracted_seq'], 5)
        self.assertIn(SIMPLE, by_conv)
        self.assertEqual(by_conv[SIMPLE][0]['origin'], 'incremental_activity')
        self.assertTrue(all(w['start_seq'] > 5 for w in by_conv[SIMPLE]))
        self.assertEqual(by_conv['55555555-5555-4555-8555-555555555555'][0]['origin'], 'new_conversation')
        self.assertIn(COMPLEX, by_conv)

    def test_discovery_cache_hot_hits_skip_parsers_and_signed_cache_invalidates(self):
        cache_path = self.data / 'discovery-cache.json'
        payload = json.loads(cache_path.read_bytes())['payload']
        assert payload['version'] == discovery.CACHE_VERSION and len(payload['config_sha256']) == 64
        assert any(r['status'] == 'rule' for r in payload['records'].values())
        assert any(r['status'] == 'skip' and r['skip_reason'] for r in payload['records'].values())
        for record in payload['records'].values():
            assert type(record['size']) is int and record['size'] >= 0
            assert type(record['mtime_ns']) is int and record['mtime_ns'] > 0
            assert Path(record['path']).is_absolute()
        raw = self.config.read_bytes()
        def expand():
            return discovery.expand(json.loads(raw), cache_root=self.data, config_sha256=hashlib.sha256(raw).hexdigest())
        with (
            patch.object(discovery, 'inspect_source', side_effect=AssertionError('cache hit must not probe transcript')),
            patch.object(discovery, 'read_groups', side_effect=AssertionError('cache hit must not read JSONL')),
            patch.object(discovery, '_ro_db', side_effect=AssertionError('cache hit must not open SQLite')),
        ):
            rules, reports = expand()
        self.assertEqual(len(rules), 3)
        self.assertGreaterEqual(sum(report['cache_hits'] for report in reports), 3)
        # 签名损坏：不得使用其规则，自动重建签名的可用缓存。
        cache_path.write_text('{not-json', encoding='utf-8')
        self.assertEqual(len(expand()[0]), 3)
        self.assertEqual(json.loads(cache_path.read_bytes())['payload']['version'], discovery.CACHE_VERSION)
        # 过期缓存自动重建，而不是继续信任旧规则。
        envelope = json.loads(cache_path.read_bytes())
        envelope['payload']['created_at'] = int(time.time()) - discovery.CACHE_TTL_SECONDS - 1
        key = (self.data / '.discovery-cache.key').read_bytes()
        envelope['hmac_sha256'] = hmac.digest(key, extract_sync.encode(envelope['payload']).encode(), 'sha256').hex()
        cache_path.write_text(json.dumps(envelope), encoding='utf-8')
        self.assertEqual(len(expand()[0]), 3)
        self.assertGreater(json.loads(cache_path.read_bytes())['payload']['created_at'], envelope['payload']['created_at'])
        # 配置字节变化绑定失效：即使旧缓存仍签名有效也不沿用其规则。
        old_sha = hashlib.sha256(raw).hexdigest()
        changed = json.loads(raw)
        changed['metrics'] = True
        changed_raw = json.dumps(changed).encode()
        self.assertNotEqual(old_sha, hashlib.sha256(changed_raw).hexdigest())
        self.config.write_bytes(changed_raw)
        with patch.object(discovery, 'inspect_source', wraps=discovery.inspect_source) as probe:
            rules, _ = discovery.expand(changed, cache_root=self.data, config_sha256=hashlib.sha256(changed_raw).hexdigest())
        self.assertEqual(len(rules), 3)
        self.assertGreaterEqual(probe.call_count, 3, '配置变化必须重新验证来源')
        self.assertEqual(json.loads(cache_path.read_bytes())['payload']['config_sha256'], hashlib.sha256(changed_raw).hexdigest())

    def test_changed_dsh_source_is_revalidated_and_tampered_rule_is_not_authorized(self):
        raw = self.config.read_bytes()
        cache_path = self.data / 'discovery-cache.json'
        payload = json.loads(cache_path.read_bytes())['payload']
        foreign = '66666666-6666-4666-8666-666666666666'
        record = next(r for r in payload['records'].values() if r.get('skip_reason') == 'outside_or_mixed_workspace')
        config = json.loads(raw)
        template = {k: config['discovery'][1][k] for k in ('provider', 'source_id', 'project_id', 'permission_scope')}
        del record['skip_reason']
        record.update(status='rule', rule=discovery._rule(template, foreign, Path(record['path'])))
        forged = extract_sync.digest(extract_sync.encode(payload))
        cache_path.write_text(json.dumps(dict(payload=payload, hmac_sha256=forged)), encoding='utf-8')
        rules, _ = discovery.expand(config, cache_root=self.data, config_sha256=hashlib.sha256(raw).hexdigest())
        self.assertNotIn(foreign, {r['conversation_id'] for r in rules})
        self.assertEqual(len(rules), 3)
        with (self.dsh / SIMPLE / 'session.v4.jsonl').open('ab') as out:
            out.write(b'not-json-changed-source\n')
        stat = os.stat(self.dsh / SIMPLE / 'session.v4.jsonl')
        os.utime(self.dsh / SIMPLE / 'session.v4.jsonl', ns=(stat.st_atime_ns, stat.st_mtime_ns + 1000000000))
        with patch.object(discovery, 'read_groups', wraps=discovery.read_groups) as reader:
            rules, _ = discovery.expand(json.loads(raw), cache_root=self.data, config_sha256=hashlib.sha256(raw).hexdigest())
        self.assertGreater(reader.call_count, 0, 'changed source must run full validation')
        self.assertNotIn(SIMPLE, {rule['conversation_id'] for rule in rules})

    def test_prompt_excludes_one_off_ticket_orders(self):
        prompt = extract_sync.PROMPT
        self.assertIn('一次性执行令', prompt)
        self.assertIn('一律弃提', prompt)
        self.assertIn('跨任务长期复用价值', prompt)
        self.assertIn('project_evidence', prompt)
        self.assertIn('verified_procedure', prompt)


if __name__ == '__main__':
    unittest.main()
