import unittest

from hanlin_service.review import verify_evidence
from hanlin_service.vault import ServiceError


class ReviewEvidence(unittest.TestCase):
    def setUp(self):
        self.scope = dict(provider='dsh',source_id='sample',conversation_id='room')
        self.sha = 'a'*64
        self.quote = '项目名称：alpha'
        self.payload = dict(source=dict(self.scope,sha256=self.sha),project_id='alpha',
                            project_evidence={'quote':self.quote},evidence=[
                                dict(node_key='body',ordinal=3,role='assistant',quote='允许回读审计材料')])
        self.rows = {key:dict(self.scope,node_key=key,main_seq=seq,role=role,content=body,extraction_eligible=True,
                              source_reference={'sha256':self.sha}) for key,seq,role,body in [
                                  ('project',1,'human',self.quote),('body',3,'assistant','允许回读审计材料。')]}

    def call(self, name, args):
        self.assertTrue(all(args[k]==v for k,v in self.scope.items()))
        if name=='search_messages':
            return dict(total=1,items=[self.rows['project']])
        return dict(original_text_verified=True,message=self.rows[args['node_key']],current_locator={'line':1})

    def test_independent_project_quote_must_precede_body(self):
        result=verify_evidence(self.call,self.payload)
        self.assertTrue(result['verified'])
        self.assertEqual(result['project_evidence']['quote'],self.quote)
        self.rows['project']['main_seq']=4
        with self.assertRaises(ServiceError) as failure:
            verify_evidence(self.call,self.payload)
        self.assertEqual(failure.exception.code,'PROJECT_EVIDENCE_INVALID')

    def test_modified_quote_and_authorization_failure_are_not_admitted(self):
        self.rows['body']['content']='不同证据'
        with self.assertRaises(ServiceError) as failure:
            verify_evidence(self.call,self.payload)
        self.assertEqual(failure.exception.code,'EVIDENCE_CHANGED')
        def deny(*_):
            raise ServiceError('ACCESS_DENIED','已撤权')
        with self.assertRaises(ServiceError) as failure:
            verify_evidence(deny,self.payload)
        self.assertEqual(failure.exception.code,'ACCESS_DENIED')
