import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from hanlin_service.periodic import control
from hanlin_service.service import Service
from hanlin_service.vault import state_read, state_write


class PeriodicTests(unittest.TestCase):
    def test_reentry_stat_skip_failed_runs_and_recovery(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp).resolve()
            path=base/'review'/'.system_generated'/'logs'/'transcript.jsonl'
            path.parent.mkdir(parents=True)
            marker='翰林周期中文校验'
            event=dict(type='USER_INPUT',source='USER_EXPLICIT',content=marker)
            path.write_text(json.dumps(event)+'\n',encoding='utf-8')
            config=base/'config.json'
            config.write_text(json.dumps(dict(strict_scope=True,metrics=True,sources=[dict(
                provider='antigravity',source_id='review',conversation_id='review',project_id='work',
                path=str(path),permission_scope='local_audit')])),encoding='utf-8')
            service=Service(base/'data',config)
            service.call('init',{})
            self.assertEqual(control(service,'tick')['outcome'],'paused')
            self.assertEqual(control(service,'once')['scan']['items'][0]['inserted'],1)
            control(service,'resume',1)
            with patch('hanlin_service.service.fingerprint',side_effect=AssertionError('unexpected file read')):
                self.assertTrue(control(service,'tick')['scan']['items'][0]['stat_only'])
            self.assertEqual(control(service,'tick')['outcome'],'not_due')
            with path.open('a',encoding='utf-8') as output:
                output.write(json.dumps(dict(event,content='后续新增中文测试'))+'\n')
            self.assertEqual(control(service,'once')['scan']['items'][0]['inserted'],1)
            self.assertEqual(service.call('search_messages',{'query':'后续新增'})['total'],1)
            good=path.read_bytes()
            path.unlink()
            self.assertEqual(control(service,'once')['consecutive_failures'],1)
            self.assertTrue(control(service,'once')['circuit_open'])
            path.write_bytes(good)
            self.assertEqual(control(service,'once')['outcome'],'circuit_open')
            control(service,'resume')
            state_path=service.vault.root/'schedule.json'
            state_write(state_path,dict(state_read(state_path,'test'),in_progress=True))
            interrupted=control(service,'status')
            self.assertEqual((interrupted['last_outcome'],interrupted['consecutive_failures']),('interrupted',1))
            self.assertEqual(control(service,'tick')['consecutive_failures'],0)
            metrics=(service.vault.root/'logs'/'metrics.jsonl').read_text(encoding='utf-8')
            self.assertNotIn(marker,metrics)
            self.assertTrue(any(json.loads(line).get('new_messages')==1 for line in metrics.splitlines()))
