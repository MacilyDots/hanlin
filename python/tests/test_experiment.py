from copy import deepcopy
from decimal import Decimal
import unittest

from hanlin_service import experiment, extractor
from hanlin_service.vault import ServiceError


class ServiceStub:
    def __init__(self):
        self.contents={1:'项目名称：project-alpha',2:'在空副本先运行扫描，再复扫比对结果。',
                       3:'我已经实测通过，同源复扫为零。',4:'宿主消息不可用。'}

    def call(self,name,args):
        def row(i):
            return dict(provider='dsh',source_id='one',conversation_id='room',node_key=str(i),
                        timestamp=f'2026-12-19T00:00:0{i}Z',role='assistant' if i==2 else 'system' if i==4 else 'human',
                        seq=i,main_seq=i,revision=1,content_hash=str(i),content=self.contents[i],
                        extraction_eligible=i!=4,source_reference={'sha256':'a'*64})
        if name=='trace_evidence':
            return dict(original_text_verified=True,message=row(int(args['node_key'])))
        items=[row(i) for i in self.contents if args['start']<=i<=args['end']]
        return dict(items=items,total=len(items),last_eligible_main_seq=3)


class ExperimentTests(unittest.TestCase):
    def setUp(self):
        self.service=ServiceStub()
        self.spec=dict(id='E02',provider='dsh',source_id='one',conversation_id='room',kind='memory',topic='vpe',start=1,end=4)
        self.case=extractor.build_case(self.service,self.spec)
        self.candidate=dict(category='verified_procedure',summary='在空副本扫描并复扫比对结果。', sender='human',
            content_author='assistant',decision_maker='unknown',effective_time=None,current_status='verified',origin='direct',
            project_id='project-alpha',project_evidence=dict(tag='m1',quote=self.service.contents[1]),
            evidence=[dict(tag='m3',quote=self.service.contents[3]),dict(tag='m2',quote=self.service.contents[2])])

    def test_vpe_project_evidence_sop_and_host_gate(self):
        self.assertEqual(len(self.case['payload']['messages']),3)
        valid=extractor.evaluate(self.service,self.case,dict(candidates=[self.candidate]))
        self.assertTrue(valid['verified'][0]['eligible_pending'])
        no_sop=deepcopy(self.candidate)
        no_sop['evidence'].pop()
        self.assertFalse(extractor.evaluate(self.service,self.case,dict(candidates=[no_sop]))['verified'][0]['eligible_pending'])
        bad=deepcopy(self.candidate)
        bad['project_evidence']['quote']='project-alpha'
        self.assertTrue(extractor.evaluate(self.service,self.case,dict(candidates=[bad]))['invalid'])
        self.assertRaises(ServiceError,extractor.build_case,self.service,dict(self.spec,provider='dot'))

    def test_budget_reserves_unsettled_requests(self):
        plan=dict(limits=dict(usd=.25,billed_tokens=2_500_000))
        state=dict(attempts={'E01':[dict(phase='smoke',reserved_usd=.08,reserved_tokens=12_000)],
                            'E02':[dict(phase='smoke',cost_usd=.0128,billed_tokens=9100)]})
        budget=experiment.budget(plan,state)
        self.assertEqual(Decimal(str(budget['cost_or_reserved_usd'])),Decimal('.0928'))
        self.assertEqual(budget['tokens_or_reserved'],21100)
        self.assertEqual(len(budget['unknownCostEntries']),1)
        self.assertFalse(experiment.smoke_ready(dict(state,evaluations={})))

    def test_quota_rejection_is_settled_zero_while_unknown_stays_reserved(self):
        plan=dict(limits=dict(usd=.25,billed_tokens=2_500_000))
        state=dict(attempts={'E01':[dict(phase='smoke',status='rejected',reserved_usd=.08,reserved_tokens=12_000,
                                                  cost_usd=0.0,billed_tokens=0,error='HTTP_429')]})
        budget=experiment.budget(plan,state)
        self.assertEqual((budget['measured_cost_usd'],budget['unknownCostEntries']),(0.0,[]))
        self.assertEqual(budget['smoke_usd'],0)

    def test_fixed_route_uses_minimal_google_reasoning_and_json_object(self):
        self.assertEqual((experiment.MODEL,experiment.PROVIDER,experiment.REASONING_EFFORT),
                         ('google/models/gemini-4-neon','google','low'))
        self.assertEqual(experiment.RESPONSE_FORMAT,{'type':'json_object'})

    def test_no_positive_vpe_on_assistant_report_only(self):
        unsupported=deepcopy(self.candidate)
        unsupported['sender']='assistant'
        unsupported['evidence']=[dict(tag='m2',quote=self.service.contents[2])]
        row=extractor.evaluate(self.service,self.case,dict(candidates=[unsupported]))['verified'][0]
        self.assertFalse(row['eligible_pending'])

    def test_nonhuman_decision_or_constraint_cannot_borrow_later_human_quote(self):
        for category in ('decision','constraint'):
            with self.subTest(category=category):
                leaked=dict(category=category,summary='助手转贴的 DSH 自报规则。',sender='assistant',
                    content_author='assistant',decision_maker='assistant',effective_time=None,current_status='current',
                    origin='direct',project_id=None,project_evidence=None,
                    evidence=[dict(tag='m2',quote=self.service.contents[2]),dict(tag='m3',quote=self.service.contents[3])])
                row=extractor.evaluate(self.service,self.case,dict(candidates=[leaked]))['verified'][0]
                self.assertFalse(row['eligible_pending'])
                self.assertEqual(row['disposition'],'audit_only')
