"""Permanent zero-cost tests. No gateway request and no Hanlin write."""
from contextlib import closing
from copy import deepcopy
import json
import os
from pathlib import Path
import sqlite3
import unittest

from contracts import HANDOFF_FIELDS, context, handoff, memory
from sources import ROOT, ROLES, dsh_records, normalized, scrub
from vault import open_db


def make(messages):
    items, anchors=[],[]
    for i,(role,body) in enumerate(messages,1):
        ts=f'2026-12-20T02:{i:02d}:00+00:00'
        items.append(dict(tag=f'm{i}',role=role,time=ts,content=body))
        anchors.append(dict(tag=f'm{i}',role=role,timestamp=ts,ordinal=i,source={}))
    return dict(id='FIXTURE',topic='test',payload=dict(messages=items,terminal_tag=items[-1]['tag']),source_anchors=anchors)


def resolve(case):
    return lambda a: next(m['content'] for m in case['payload']['messages'] if m['tag']==a['tag'])


def empty_handoff(c):
    last=c['payload']['messages'][-1]
    return {**dict.fromkeys(HANDOFF_FIELDS), 'terminal_check':dict(tag=last['tag'],quote=last['content'])}


def claim(text,evidence,kind='decision',status='current'):
    value=dict(category=kind,summary=text,sender='human',content_author='human',decision_maker='human',effective_time=None,
                current_status=status,project_id=None,origin='direct',evidence=evidence)
    value['project_evidence']=None
    return value


class LocalRegression(unittest.TestCase):
    def test_dot_export_role_is_not_verified_sender(self):
        self.assertEqual(normalized('dot','user'),'unknown')
        self.assertEqual(normalized('dot','assistant'),'unknown')

    def test_dsh_host_source_kind(self):
        items=[]
        for i,kind in enumerate(('user','runtime-context','file-mount','future-kind','tool-jobs','agent-message','goal'),1):
            items.append((i,dict(type='user/message',seq=i,time=1797800000000,
                     data=dict(role='user',source=dict(kind=kind),content=[{'type':'text','text':'无敏感的样本文本'}]))))
        rows=list(dsh_records(items))
        self.assertEqual([r['role'] for r in rows],['human','system','system','unknown','system','system','system'])
        self.assertEqual([r['ref']['raw_role'] for r in rows],['user']*7)
        self.assertTrue(rows[3]['ref'].get('host_injected') is False)
        self.assertTrue(rows[4]['ref'].get('host_injected'))

    def test_quoted_system_block_is_removed(self):
        value=scrub('用户正在引用 <system-reminder>旧宿主注入正文</system-reminder>，这是一段历史材料。')
        self.assertNotIn('旧宿主',value)
        self.assertNotIn('<system-reminder>',value)

    def test_unknown_never_enqueued(self):
        c=make([('unknown','原始文本')])
        with self.assertRaisesRegex(ValueError,'角色混标'):
            context(c)

    def test_sender_local_enum_and_mismatch(self):
        c=make([('human','这里是可以逐字回读的文本。')])
        e=[dict(tag='m1',quote='可以逐字回读')]
        for role in ('助手','assistant','user','unknown'):
            with self.subTest(role=role):
                row=claim('待审核',e)
                row['sender']=role
                out=memory(dict(candidates=[row]),c,resolve(c))
                self.assertEqual(len(out['invalid']),1)
                self.assertFalse(out['verified'])

    def test_empty_and_multiple_candidates(self):
        c=make([('human','此处有两个独立约束。维持读取授权。另一个约束是禁止公开。')])
        empty=memory(dict(candidates=[]),c,resolve(c))
        self.assertEqual(empty['model_returned'],0)
        items=[claim(q,[dict(tag='m1',quote=q)]) for q in ('维持读取授权','禁止公开')]
        result=memory(dict(candidates=items),c,resolve(c))
        self.assertEqual(len(result['verified']),2)

    def test_temporal_inversion(self):
        c=make([('human','先提出要求'),('assistant','第二条终态')])
        c['payload']['messages'][1]['time']='2025-12-20T02:02:00+00:00'
        c['source_anchors'][1]['timestamp']=c['payload']['messages'][1]['time']
        with self.assertRaisesRegex(ValueError,'时间倒挂'):
            handoff(empty_handoff(c),c,resolve(c))

    def test_handoff_requires_terminal_remote_and_local_evidence(self):
        c=make([('human','原目标要完成回读。'),('assistant','终态仍有待办。')])
        output=empty_handoff(c)
        output['current_goal']=[dict(claim='读取',status='current',evidence=[])]
        result=handoff(output,c,resolve(c))
        self.assertIsNone(result['fields']['current_goal'])
        bad=deepcopy(output)
        bad['terminal_check']=dict(tag='m1',quote='原目标')
        with self.assertRaisesRegex(ValueError,'终态'):
            handoff(bad,c,resolve(c))
        from package import build
        with self.assertRaisesRegex(ValueError,'真实响应'):
            build('test',result,dict(transport='done',model_returned='codex/gpt-6.2-sol',raw_response={'id':'fake'}),'test-hash')

    def test_negative_and_third_party_golden_guards(self):
        p=json.loads((ROOT/'GOLDEN-COUNTEREXAMPLES.json').read_bytes())
        self.assertEqual(len(p['cases']),4)
        for g in p['cases']:
            c=make([(m['role'],m['text']) for m in g['messages']])
            example=empty_handoff(c)
            if g['id'] in ('negative-verification','third-party-review'):
                i=1 if g['id']=='negative-verification' else 2
                evidence=dict(tag=f'm{i}',quote=g['messages'][i-1]['text'])
                example['accepted']=[dict(claim='已验收',status='verified',evidence=[evidence])]
                self.assertIsNone(handoff(example,c,resolve(c))['fields']['accepted'])
            elif g['id']=='title-not-goal':
                example['current_goal']=[dict(claim='自动协作实验',status='current',evidence=[dict(tag='m1',quote='全自动组织协作实验')])]
                self.assertIsNone(handoff(example,c,resolve(c))['fields']['current_goal'])
            else:
                result=memory(dict(candidates=[claim('旧方案',[dict(tag='m1',quote=g['messages'][0]['text'])],status='superseded')]),c,resolve(c))
                self.assertFalse(result['verified'][0]['eligible_pending'])

    def test_blocked_one_off_never_pending_decision(self):
        c=make([('human','只允许执行一次。'),('assistant','本次操作被拦截。')])
        c['topic']='blocked_one_off'
        result=memory(dict(candidates=[claim('执行一次',[dict(tag='m1',quote='只允许执行一次')])]),c,resolve(c))
        self.assertEqual(result['verified'][0]['disposition'],'audit_only')

    def test_fix_index_boundaries(self):
        data_root=Path(os.environ.get('HANLIN_FREEZE_DATA_ROOT',str(ROOT)))
        if not (data_root/'normalized/archive.sqlite3').exists():
            self.skipTest('先导入返修归档可运行实机断言')
        with closing(open_db(data_root)) as db:
            self.assertEqual({row[0] for row in db.execute('SELECT DISTINCT role FROM revisions')},ROLES)
            values=dict(db.execute("SELECT role,count(*) FROM revisions WHERE provider='dot' AND source_id='official-group-chat' GROUP BY role"))
            self.assertEqual(values,{'unknown':3516})
            self.assertEqual(db.execute("SELECT count(*) FROM revisions WHERE provider='dot' AND source_id='official-group-chat' AND message_id IS NOT NULL").fetchone()[0],0)
            host=db.execute("SELECT count(*) FROM revisions WHERE provider='dsh' AND role='system' AND json_extract(source_reference,'$.host_injected')=1").fetchone()[0]
            self.assertGreater(host,0)
            leak=db.execute("SELECT count(*) FROM revisions r JOIN idx.text_search t ON t.rowid=r.id WHERE r.role='system'").fetchone()[0]
            self.assertEqual(leak,0)
            for part in ('main','idx'):
                with self.assertRaisesRegex(sqlite3.OperationalError,'readonly'):
                    db.execute(f'CREATE TABLE {part}.forbidden(x)')

    def test_project_evidence_legal_and_cross_project_rejected(self):
        c=make([('human','项目名称：project-alpha。'),('human','本项目只做脱敏测试，保持只读。')])
        row=claim('只做脱敏测试',[{'tag':'m2','quote':'只做脱敏测试，保持只读'}],kind='constraint',status='current')
        row.update(project_id='project-alpha',project_evidence={'tag':'m1','quote':'项目名称：project-alpha'})
        legal=memory(dict(candidates=[row]),c,resolve(c))
        self.assertEqual(len(legal['invalid']),0)
        self.assertEqual(legal['verified'][0]['candidate']['project_evidence']['quote'],'项目名称：project-alpha')
        self.assertTrue(legal['verified'][0]['eligible_pending'])
        self.assertEqual(legal['verified'][0]['disposition'],'pending')

        cross=make([('assistant','上下文还提到了 project-alpha，但本项目是 project-other。另做脱敏测试。')])
        bad=claim('只做脱敏测试',[{'tag':'m1','quote':'另做脱敏测试'}],kind='suggestion',status='current')
        bad.update(sender='assistant',content_author='assistant',decision_maker='unknown',
                   project_id='project-alpha',project_evidence={'tag':'m1','quote':'上下文还提到了 project-alpha'})
        out=memory(dict(candidates=[bad]),cross,resolve(cross))
        self.assertEqual(len(out['verified']),0)
        self.assertEqual(len(out['invalid']),1)
        # Even the earlier explicit project claim cannot be overridden by a later bare mention.
        bad['project_evidence']={'tag':'m1','quote':'但本项目是 project-other'}
        self.assertEqual(len(memory(dict(candidates=[bad]),cross,resolve(cross))['invalid']),1)

    def test_project_evidence_missing_or_unpaired_rejected(self):
        c=make([('human','项目名称：project-alpha。保持只读。')])
        row=claim('保持只读',[dict(tag='m1',quote='保持只读')],kind='suggestion',status='current')
        row.update(project_id='project-alpha')
        self.assertEqual(len(memory(dict(candidates=[row]),c,resolve(c))['invalid']),1)
        row.update(project_evidence=None)
        self.assertEqual(len(memory(dict(candidates=[row]),c,resolve(c))['invalid']),1)
        row.update(project_id=None,project_evidence=dict(tag='m1',quote='项目名称：project-alpha'))
        self.assertEqual(len(memory(dict(candidates=[row]),c,resolve(c))['invalid']),1)

    def test_project_evidence_must_not_be_claimed_after_candidate(self):
        c=make([('assistant','这里只做脱敏测试。'),('human','本项目是 project-alpha。')])
        row=claim('只做脱敏测试',[{'tag':'m1','quote':'这里只做脱敏测试'}],kind='suggestion',status='current')
        row.update(sender='assistant',content_author='assistant',decision_maker='unknown',
                   project_id='project-alpha',project_evidence={'tag':'m2','quote':'本项目是 project-alpha'})
        result=memory(dict(candidates=[row]),c,resolve(c))
        self.assertEqual(len(result['verified']),0)
        self.assertEqual(len(result['invalid']),1)


if __name__=='__main__':
    unittest.main(verbosity=2)
