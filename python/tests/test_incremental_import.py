"""The official baseline and a derived delta share real node identities."""

from copy import deepcopy
import json
import os
from pathlib import Path
import unittest

from service_fixtures import LEGACY, real_sources, to_zip
from service_harness import Harness, TMP, temporary_run, write_json


@unittest.skipUnless((LEGACY/'authorization.json').exists(),'需同机只读历史授权')
class IncrementalImport(unittest.TestCase):
    def test_incremental_provider_dedup_update_and_historical_read(self):
        with temporary_run() as temp:
            h=Harness(temp)
            fx=real_sources(h)
            base={**fx['sources'][0],'project_id':'real-derived'}
            cid=base['conversation_id']
            full=fx['full']
            terminal=full['current_node']
            prior_text=full['mapping'][terminal]['parent']
            while prior_text is not None:
                node=full['mapping'][prior_text]
                msg=node.get('message') or {}
                content=msg.get('content') or {}
                if (content.get('content_type')=='text' and (msg.get('author') or {}).get('role') in ('user','assistant')
                        and content.get('parts') and not (msg.get('metadata') or {}).get('is_visually_hidden_from_conversation')):
                    break
                prior_text=node.get('parent')
            self.assertIsNotNone(prior_text)
            delta=deepcopy(full)
            # An intentional edit in the fixture exercises the update path; terminal text stays original.
            delta['mapping'][prior_text]['message']['content']['parts'].append('固定衍生夹具版本甲')
            file=Path(temp)/'delta.zip'
            to_zip(file,fx['member'],delta)
            source=dict(base,provider='chatgpt_incremental',source_id='derived-delta',path=str(file))
            write_json(h.config,dict(sources=[base,source]))
            h.cli('init')
            baseline=h.cli('scan','--provider','chatgpt_official')['items'][0]
            scan=h.cli('scan','--provider','chatgpt_incremental')['items'][0]
            self.assertEqual((baseline['inserted'],scan['inserted'],scan['updated'],scan['unchanged']),(466,1,1,465))
            repeat=h.cli('scan','--provider','chatgpt_incremental')['items'][0]
            self.assertEqual((repeat['reused'],repeat['inserted'],repeat['updated']),(True,0,0))
            delta_flags=['--provider','chatgpt_incremental','--source-id','derived-delta','--conversation-id',cid]
            original=h.cli('trace-evidence',*delta_flags,'--node-key',terminal)
            self.assertTrue(original['original_text_verified'])
            self.assertTrue(fx['targets'][0][2] in original['message']['content'])
            first=h.cli('trace-evidence',*delta_flags,'--node-key',prior_text)['message']
            delta['mapping'][prior_text]['message']['content']['parts'][-1]='固定衍生夹具版本乙'
            to_zip(file,fx['member'],delta)
            update=h.cli('scan','--provider','chatgpt_incremental')['items'][0]
            self.assertEqual((update['inserted'],update['updated']),(0,1))
            current=h.cli('trace-evidence',*delta_flags,'--node-key',prior_text)['message']
            self.assertEqual(current['message_uid'],first['message_uid'])
            self.assertEqual(current['revision'],first['revision']+1)
            history=h.cli('get-messages',*delta_flags,'--revision',first['revision'])
            prior=next(row for row in history['items'] if row['node_key']==prior_text)
            self.assertEqual(prior['content'],first['content'])
            if os.environ.get('HANLIN_TEST_EVIDENCE')=='1':
                write_json(TMP/'incremental-verification.json',dict(fixture='真实官方会话衍生，父节点修改仅为夹具',
                    cutoff_package_coverage='BLOCKED',official_prefix_nodes=baseline['inserted'],
                    initial_delta={k:scan[k] for k in ('inserted','updated','unchanged')},
                    repeated_delta={k:repeat[k] for k in ('reused','inserted','updated')},
                    subsequent_delta={k:update[k] for k in ('inserted','updated','unchanged')},
                    evidence_verified=original['original_text_verified'],stable_message_uid=True,
                    source_revision_versions=[first['revision'],current['revision']],historical_version_read=True))
