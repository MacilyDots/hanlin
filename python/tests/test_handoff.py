import copy
import json
import subprocess
import unittest
from unittest.mock import patch

from hanlin_service.extractor import build_case
from hanlin_service.handoff import HANDOFF_FIELDS, MODEL, assemble, markdown, show, verify
from hanlin_service.service import Service, ServiceError
from hanlin_service.vault import digest, encode, state_read
from hanlin_service import daily_handoff
from service_harness import Harness, temporary_run, write_json


class HandoffTest(unittest.TestCase):
    def setUp(self):
        temp = temporary_run()
        self.addCleanup(temp.cleanup)
        self.harness = Harness(temp.name)
        self.scope = dict(provider='dsh', source_id='example', conversation_id='handoff-example')
        source_dir = self.harness.root / self.scope['conversation_id']
        source_dir.mkdir()
        self.source = source_dir / 'session.v4.jsonl'
        write_json(self.harness.config, {'sources': [dict(self.scope, path=str(self.source), project_id='demo',
                                                            permission_scope='local_audit')]})
        self.source.write_text(encode(dict(id=self.scope['conversation_id'], version=4)) + '\n', encoding='utf-8')
        self.append(1, 'human', '继续完成本地证据复核。只允许在本项目本机回读。禁止公开外发本会话内容。')
        self.append(2, 'assistant', '已发布。第三方报告验收通过。')
        self.append(3, 'human', '当前仍待验证，不能认定验收通过。另有一项我确认 WP07 验收通过。\n我确认 WP07 验收通过。')
        self.append(4, 'assistant', '终态仍有一条证据待复核。')
        self.append(5, 'system', '该宿主提示没有进入证据窗口。')
        self.service = Service(self.harness.data, self.harness.config, 'demo')
        self.harness.cli('init')
        self.harness.cli('scan', project='demo')
        self.case = build_case(self.service, dict(self.scope, kind='handoff', id='test', topic='demo'))
        self.event = dict(model=MODEL, response_id='recorded-test', billed_tokens=230)
        self.answer = dict.fromkeys(HANDOFF_FIELDS)
        self.answer['terminal_check'] = dict(tag='m4', quote='终态仍有一条证据待复核。')

    def append(self, number, role, text):
        human = role != 'assistant'
        message = dict(role='user' if human else 'assistant', content=text,
                       source={'kind': {'human': 'user', 'assistant': 'model', 'system': 'time-context'}[role]})
        event = dict(type='user/message' if human else 'assistant/message', seq=number,
                     time=1780000000000 + number * 1000, data=message if human else {'message': message})
        with self.source.open('a', encoding='utf-8') as stream:
            stream.write(encode(event) + '\n')

    @staticmethod
    def entry(claim, status, tag, quote=None):
        return dict(claim=claim, status=status, evidence=[dict(tag=tag, quote=claim if quote is None else quote)])

    def test_exports_verified_fields_and_runs_live_cli_trace(self):
        self.answer.update(current_goal=[self.entry('复核本地证据', 'current', 'm1', '继续完成本地证据复核。')],
                           accepted=[self.entry('我确认 WP07 验收通过。', 'verified', 'm3')],
                           authorization=[self.entry('只允许在本项目本机回读。', 'scoped', 'm1')])
        case_before = copy.deepcopy(self.case)
        pack, summary = assemble(self.service, self.case, self.event, self.answer)
        self.assertEqual(self.case, case_before)
        self.assertEqual((summary['fields_with_evidence'], summary['verified_quotes'], summary['invalid']), (3, 4, []))
        self.assertEqual(pack['generation']['response_id'], self.event['response_id'])
        self.assertEqual(pack['generation']['billed_tokens'], 230)
        self.assertEqual(pack['read_scope'], dict(self.scope, allow=['read', 'trace'], exposure='local_review'))
        self.assertNotIn('answer_key', encode(pack))
        self.assertNotIn(str(self.source), encode(pack))
        self.assertIn('继续完成本地证据复核。', markdown(pack))
        self.assertNotIn('宿主提示', markdown(pack))
        result = show(self.service, json.loads(encode(pack)))
        self.assertEqual(result['authorization']['project_id'], 'demo')
        self.assertEqual(result['authorization']['permission_scope'], 'local_audit')
        self.assertEqual(result['authorization']['allow'], ['read', 'trace'])
        self.assertEqual(result['verification'], dict(verified=True, **summary))
        reply = subprocess.run(result['trace_commands']['m4'], cwd=result['trace_cwd'], env=self.harness.env,
                               capture_output=True, encoding='utf-8', timeout=30, check=True)
        self.assertTrue(json.loads(reply.stdout)['original_text_verified'])

    def test_daily_budget_reserves_before_transport_and_deduplicates(self):
        output = self.harness.root / 'daily'
        output.mkdir()
        ledger = output / 'HANDOFF-02B-BUDGET.json'
        def gateway(route, request, tag):
            self.assertEqual(route, '/chat/completions')
            self.assertEqual((request['model'], request['reasoning_effort'], request['max_tokens']), (MODEL, 'low', 4096))
            self.assertEqual(request['response_format'], {'type':'json_object'})
            event = state_read(ledger,'test')['attempts']['DSH-TO-AG'][0]
            self.assertEqual(event['status'],'in_flight')
            self.assertLess(event['reserved_usd'],.10)
            return dict(id='recorded-test',model=MODEL,choices=[dict(finish_reason='stop',message=dict(content=encode(self.answer)))]),{
                'X-Magpie-Model':MODEL,'X-Magpie-Provider':'google'}
        def settle(raw,event):
            event.update(cost_usd=.009,billed_tokens=230)
        with patch.object(daily_handoff, 'OUTPUT_ROOT', self.harness.root), \
                patch.object(daily_handoff,'pricing'), patch.object(daily_handoff.experiment,'gateway',side_effect=gateway) as request, \
                patch.object(daily_handoff.experiment,'metered',side_effect=settle):
            first = daily_handoff.run(self.service,output,'DSH-TO-AG',start=1,**self.scope)
            second = daily_handoff.run(self.service,output,'DSH-TO-AG',start=1,**self.scope)
            self.assertTrue(first['verification']['verified'])
            self.assertEqual((first['new_model_calls'],second['new_model_calls'],request.call_count),(1,0,1))
            self.assertEqual(first['handoff_sha256'],second['handoff_sha256'])

    def test_daily_request_with_unknown_usage_stays_reserved_and_refuses_retry(self):
        output = self.harness.root / 'daily'
        output.mkdir()
        with patch.object(daily_handoff, 'OUTPUT_ROOT', self.harness.root), patch.object(daily_handoff, 'pricing'), \
                patch.object(daily_handoff.experiment,'gateway',side_effect=TimeoutError) as send:
            with self.assertRaises(TimeoutError):
                daily_handoff.run(self.service,output,'DSH-TO-AG',start=1,**self.scope)
            with self.assertRaises(ServiceError) as failure:
                daily_handoff.run(self.service,output,'DSH-TO-AG',start=1,**self.scope)
            self.assertEqual(failure.exception.code,'BREAKER_OPEN')
            self.assertEqual(send.call_count,1)
            state = state_read(output/'HANDOFF-02B-BUDGET.json', 'test')
            self.assertEqual(len(daily_handoff.experiment.budget({'limits':daily_handoff.LIMITS},state)['unknownCostEntries']),1)

    def test_rejects_false_acceptance_and_expanded_authorization(self):
        self.answer.update(accepted=[self.entry('已验收', 'verified', 'm2', '第三方报告验收通过。'),
                                     self.entry('验收通过', 'verified', 'm3'),
                                     self.entry('工作全部通过', 'verified', 'm3', '我确认 WP07 验收通过。'),
                                     self.entry('工作已验收', 'verified', 'm2', '已发布。')],
                           authorization=[self.entry('允许公开整个库', 'scoped', 'm1', '只允许在本项目本机回读。')],
                           unfinished=[self.entry('终态仍待复核', 'verified', 'm4')])
        pack, summary = assemble(self.service, self.case, self.event, self.answer)
        self.assertEqual(summary['fields_with_evidence'], 0)
        self.assertEqual(summary['verified_quotes'], 1)
        self.assertCountEqual([failure['field'] for failure in summary['invalid']],
                              ['accepted'] * 4 + ['authorization', 'unfinished'])
        self.assertTrue(all(value is None for value in pack['fields'].values()))
        self.assertTrue(verify(self.service, pack)['verified'])

    def test_admits_supported_negative_and_prohibited_fields(self):
        self.answer.update(failed=[self.entry('待验证，未验收', 'blocked', 'm3', '当前仍待验证，不能认定验收通过。')],
                           authorization=[self.entry('禁止公开外发本会话内容。', 'prohibited', 'm1')],
                           historical_goals=[self.entry('早期方向是复核本地证据', 'superseded', 'm1', '继续完成本地证据复核。')])
        pack, summary = assemble(self.service, self.case, self.event, self.answer)
        self.assertEqual((summary['fields_with_evidence'], summary['verified_quotes'], summary['invalid']), (3, 4, []))
        self.assertEqual(pack['fields']['failed'][0]['status'], 'blocked')
        self.assertEqual(pack['fields']['authorization'][0]['status'], 'prohibited')
        self.assertIsNone(pack['fields']['accepted'])
        self.assertTrue(verify(self.service, pack)['verified'])

    def test_refuses_wrong_receipt_stale_terminal_and_revocation(self):
        with self.assertRaisesRegex(ValueError, '回执'):
            assemble(self.service, self.case, dict(self.event, billed_tokens=True), self.answer)
        with self.assertRaisesRegex(ValueError, '回执'):
            assemble(self.service, self.case, dict(self.event, model='codex/other'), self.answer)
        changed = copy.deepcopy(self.case)
        changed['payload']['messages'][0]['content'] += '其他正文'
        with self.assertRaisesRegex(ValueError, '哈希'):
            assemble(self.service, changed, self.event, self.answer)
        pack, _ = assemble(self.service, self.case, self.event, self.answer)
        self.append(6, 'human', '新终态消息。')
        with self.assertRaisesRegex(ValueError, '终态原档已变化'):
            verify(self.service, pack)
        self.harness.cli('scan', project='demo')
        with self.assertRaisesRegex(ValueError, '最后一条人机文本'):
            verify(self.service, pack)
        self.service.call('revoke', self.scope)
        with self.assertRaises(ServiceError) as outcome:
            verify(self.service, pack)
        self.assertEqual(outcome.exception.code, 'ACCESS_DENIED')
        with self.assertRaises(ServiceError) as outcome:
            show(self.service, pack)
        self.assertEqual(outcome.exception.code, 'ACCESS_DENIED')

    def test_refuses_inverted_window_and_tampered_pack(self):
        inverted = copy.deepcopy(self.case)
        for target, field in ((inverted['payload']['messages'], 'time'), (inverted['source_anchors'], 'timestamp')):
            target[0][field], target[1][field] = target[1][field], target[0][field]
        inverted['payload_sha256'] = digest(encode(inverted['payload']))
        with self.assertRaisesRegex(ValueError, '时间倒挂'):
            assemble(self.service, inverted, self.event, self.answer)
        pack, _ = assemble(self.service, self.case, self.event, self.answer)
        tampered = copy.deepcopy(pack)
        tampered['read_scope']['allow'].append('write')
        with self.assertRaisesRegex(ValueError, '作用域'):
            verify(self.service, tampered)
        tampered = copy.deepcopy(pack)
        tampered['terminal_verification']['content_sha256'] = '0' * 64
        with self.assertRaisesRegex(ValueError, '摘要'):
            verify(self.service, tampered)
        self.answer['accepted'] = [self.entry('我确认 WP07 验收通过。', 'verified', 'm3')]
        accepted, _ = assemble(self.service, self.case, self.event, self.answer)
        strengthened = copy.deepcopy(accepted)
        strengthened['fields']['accepted'][0]['claim'] = '已验收'
        with self.assertRaisesRegex(ValueError, '未通过客观校验'):
            verify(self.service, strengthened)
        self.assertTrue(verify(self.service, accepted)['verified'])
        self.assertTrue(verify(self.service, pack)['verified'])

    def test_superseded_terminal_revision_is_not_revived_by_archived_trace(self):
        pack, _ = assemble(self.service, self.case, self.event, self.answer)
        lines = self.source.read_text(encoding='utf-8').splitlines(keepends=True)
        event = json.loads(lines[-2])
        event['data']['message']['content'] = '原终态已被改写。'
        lines[-2] = encode(event) + '\n'
        self.source.write_text(''.join(lines), encoding='utf-8')
        self.harness.cli('scan', project='demo')
        with self.assertRaises(ServiceError) as outcome:
            verify(self.service, pack)
        self.assertEqual(outcome.exception.code, 'EVIDENCE_CHANGED')
        replayed = copy.deepcopy(pack)
        replayed['terminal_verification'].update(quote='原终态已被改写。',
                                                  content_sha256=digest('原终态已被改写。'))
        with self.assertRaises((ValueError, ServiceError)):
            verify(self.service, replayed)
