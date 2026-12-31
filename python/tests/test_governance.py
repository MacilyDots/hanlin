import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing

from hanlin_service.service import Service
from hanlin_service.vault import SCHEMA_VERSION, ServiceError


PROJECT_ROOT=Path(__file__).resolve().parents[1]


def dot(path,cid='room',body='事后核查内容'):
    path.write_text(json.dumps({'conversation_id':cid,'title':cid,'messages':[
        {'role':'user','timestamp':'2026-12-19T00:00:00Z','message_id':'m1','content':body}]},ensure_ascii=False),encoding='utf-8')


class Governance(unittest.TestCase):
    def setUp(self):
        tmp=PROJECT_ROOT/'_tmp'
        tmp.mkdir(exist_ok=True)
        self.tmp=tempfile.TemporaryDirectory(dir=tmp,prefix='governance-')
        self.addCleanup(self.tmp.cleanup)
        self.base=Path(self.tmp.name).resolve()
        self.root=self.base/'db'
        self.config=self.base/'config.json'
        self.src=self.base/'dot.json'
        dot(self.src)
        self.rule=dict(provider='dot',source_id='one',path=str(self.src),conversation_id='room',project_id='alpha',permission_scope='local')
        self.write_config(self.rule)
        self.s=Service(self.root,self.config)
        self.s.call('init',{})

    def write_config(self,*rules):
        self.config.write_text(json.dumps({'sources':rules},ensure_ascii=False),encoding='utf-8')

    def messages(self, service=None, source='one', **extras):
        return (service or self.s).call('get_messages',dict(provider='dot',source_id=source,conversation_id='room',**extras))['items']

    def assert_code(self,code,fn):
        with self.assertRaises(ServiceError) as e:
            fn()
        self.assertEqual(e.exception.code,code)

    def test_version_search_drift_and_rebuild_missing_index(self):
        self.assertEqual(self.s.call('scan',{})['items'][0]['inserted'],1)
        first=self.messages()[0]
        self.assertEqual(first['role'],'unknown')
        self.assertFalse(first['extraction_eligible'])
        self.assertEqual(self.s.call('scan',{})['items'][0]['updated'],0)
        dot(self.src,body='事故恢复中文短语')
        self.assertEqual(self.s.call('scan',{})['items'][0]['updated'],1)
        later=self.messages()[0]
        self.assertEqual(later['revision'],2)
        self.assertEqual(first['message_uid'],later['message_uid'])
        self.assertEqual(self.messages(revision=1)[0]['content'],first['content'])
        self.assert_code('EVIDENCE_CHANGED',lambda:self.s.call('trace_evidence',dict(provider='dot',conversation_id='room',node_key='m1',revision=1)))
        self.assertEqual(self.s.call('search_messages',{'query':'事故恢复'})['total'],1)
        # Move only the test index away, then reconstruct it from normalized heads.
        archive,index=self.s.vault.paths()
        index.rename(index.with_suffix('.damaged'))
        recovered=self.s.call('rebuild_index',{})
        self.assertEqual(recovered['indexed_rows'],1)
        self.assertEqual(self.s.call('search_messages',{'query':'事故恢复'})['total'],1)
        self.assertEqual(self.messages(revision=1)[0]['content'],first['content'])

    def test_project_isolation_id_collision_and_revoke(self):
        other=self.base/'other.json'
        dot(other,body='乙项目独有正文')
        self.write_config(self.rule,dict(self.rule,source_id='two',path=str(other),project_id='beta'))
        self.s.call('scan',{})
        a=Service(self.root,self.config,'alpha')
        b=Service(self.root,self.config,'beta')
        self.assert_code('AMBIGUOUS',lambda:self.s.call('get_conversation',dict(provider='dot',conversation_id='room')))
        self.assert_code('ACCESS_DENIED',lambda:self.messages(a,'two'))
        self.assertEqual(a.call('search_messages',{'query':'乙项目独有'})['total'],0)
        a.call('revoke',dict(provider='dot',conversation_id='room'))
        self.assert_code('ACCESS_DENIED',lambda:self.messages(a))
        self.assertEqual(b.call('get_conversation',dict(provider='dot',conversation_id='room'))['source_id'],'two')
        self.assertEqual(a.call('search_messages',{'query':'事后核查'})['total'],0)

    def test_corrupt_or_missing_policy_denies_all_query_routes(self):
        self.s.call('scan',{})
        ledger=self.root/'revocations.json'
        good=ledger.read_bytes()
        for broken in (b'{}',good.replace(b'"denials":[]',b'"denials":[{}]'),None):
            if broken is None:
                ledger.unlink()
            else:
                ledger.write_bytes(broken)
            for name,args in [('get_messages',dict(provider='dot',conversation_id='room')),
                              ('list_sources',{}),('search_messages',dict(query='后核查')),('get_service_health',{})]:
                self.assert_code('STATE_INVALID',lambda:self.s.call(name,args))
        ledger.write_bytes(good)
        self.assertEqual(len(self.messages()),1)

    def test_backup_corruption_restore_and_revocation_monotonicity(self):
        self.s.call('scan',{})
        wanted=self.messages()
        backup=self.base/'snapshot.zip'
        self.s.call('backup',{'path':str(backup)})
        self.assert_code('UNSAFE_PATH',lambda:self.s.call('backup',{'path':str(backup)}))
        dot(self.src,body='后续新增内容')
        self.s.call('scan',{})
        self.s.vault.paths()[0].write_bytes(b'damaged')
        self.assert_code('DATABASE_ERROR',lambda:self.messages())
        self.assertTrue(self.s.call('restore',{'path':str(backup)})['restored'])
        self.assertEqual(self.messages(),wanted)
        self.s.call('revoke',dict(provider='dot',source_id='one'))
        self.assertEqual(self.s.call('restore',{'path':str(backup)})['retained_denials'],1)
        self.assert_code('ACCESS_DENIED',lambda:self.messages())
        self.assertIn('后续新增内容',self.src.read_text(encoding='utf-8'))

    def test_pinned_source_failure_circuit_leaves_original_visible(self):
        self.s.call('scan',{})
        original=self.messages()
        hidden=self.src.with_suffix('.unavailable')
        self.src.rename(hidden)
        try:
            result=self.s.call('scan',{})
            self.assertTrue(result['circuit_open'])
            self.assertEqual(result['items'][0]['attempts'],2)
            self.assertEqual(self.s.call('get_scan_status',{})['items'][0]['last_scan']['status'],'failed')
            self.assert_code('SOURCE_UNAVAILABLE',lambda:self.s.call('trace_evidence',dict(provider='dot',conversation_id='room',node_key='m1')))
            self.assertEqual(self.messages(),original)
        finally:
            hidden.rename(self.src)
        self.assertTrue(self.s.call('scan',{})['items'][0]['reused'])

    def test_forced_transaction_exit_and_checkpoint_reentry(self):
        script='''
import sys
from pathlib import Path
from hanlin_service.service import Service
from hanlin_service.access import Access, load_grants
s=Service(Path(sys.argv[1]),Path(sys.argv[2]))
with s.vault.lock():
    s._scan(Access(load_grants(s.config),s.vault.policy(),None),{},crash_after=1)
'''
        env={k:v for k,v in os.environ.items() if not k.upper().startswith(('DSH','ANTIGRAVITY'))}
        child=subprocess.run([sys.executable,'-B','-c',script,str(self.root),str(self.config)],cwd=PROJECT_ROOT,env=env,
                             capture_output=True,timeout=15)
        self.assertEqual(child.returncode,73,child.stderr.decode('utf-8','replace'))
        with self.s.vault.open(readonly=False) as db:
            for table in ('conversations','revisions','idx.text_search','checkpoints'):
                self.assertEqual(db.execute(f'SELECT count(*) FROM {table}').fetchone()[0],0)
        self.assertEqual(self.s.call('scan',{})['items'][0]['inserted'],1)
        self.assertTrue(self.s.call('scan',{})['items'][0]['reused'])

    def test_migration_v1_to_v2_preserves_checkpoint(self):
        normal,index=self.s.vault.paths()
        with closing(self.s.vault.connect()) as db:
            db.executescript('''DROP TABLE checkpoint_states; PRAGMA main.user_version=1; PRAGMA idx.user_version=1;
                              INSERT INTO bindings VALUES('ab','dot','one','alpha');
                              INSERT INTO checkpoints VALUES('ab','old-hash','2026-01-01','{}');''')
        self.assert_code('SCHEMA_UNSUPPORTED',lambda:self.s.call('get_service_health',{}))
        self.s.call('scan',{})
        with self.s.vault.open() as db:
            self.assertEqual(self.s.vault.versions(db),(SCHEMA_VERSION,SCHEMA_VERSION))
            self.assertEqual(db.execute("SELECT sha256 FROM checkpoint_states WHERE binding='ab'").fetchone()[0],'old-hash')
        self.assertTrue(normal.is_file() and index.is_file())

    def test_antigravity_drift_preserves_anchored_text_and_truncation(self):
        live=self.base/'agi-room'/'.system_generated'/'logs'/'transcript_full.jsonl'
        live.parent.mkdir(parents=True)
        first=dict(type='USER_INPUT',source='USER_EXPLICIT',content='转录可逐字回查',
                   created_at='2026-12-19T00:00:00Z',truncated_fields=['attachments'])
        live.write_text(json.dumps(first,ensure_ascii=False)+'\n',encoding='utf-8')
        rule=dict(self.rule,provider='antigravity',source_id='live',path=str(live),conversation_id='agi-room')
        self.write_config(rule)
        self.s.call('scan',{})
        follow=dict(type='PLANNER_RESPONSE',source='MODEL',content='后续消息',created_at='2026-12-19T00:01:00Z')
        with live.open('a',encoding='utf-8') as stream:
            stream.write(json.dumps(follow,ensure_ascii=False)+'\n')
        args=dict(provider='antigravity',conversation_id='agi-room',node_key='line:1')
        residue=self.s.call('trace_evidence',args)
        self.assertTrue(residue['original_text_verified'])
        self.assertFalse(residue['whole_source_digest_matches'])
        self.assertEqual(residue['current_locator']['truncated_fields'],['attachments'])
        self.assertEqual(self.s.call('scan',{})['items'][0]['inserted'],1)


if __name__=='__main__':
    unittest.main()
