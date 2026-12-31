"""Build a source-linked handoff from a validated response; never calls a model."""
import json

MODEL='codex/gpt-6.2-sol'


def _external(evidence):
    a=evidence['anchor']
    return dict(quote=evidence['quote'],role=a['role'],timestamp=a['timestamp'],source_sha256=a['source_sha256'],
                source=a['source'],lookup=['python','-B','lookup.py','trace',a['provider'],a['conversation_id'],a['node_key']])


def build(project,result,event,payload_sha256):
    if (event.get('transport')!='done' or event.get('model_returned')!=MODEL
            or event.get('headers',{}).get('X-Magpie-Model')!=MODEL
            or not (event.get('raw_response') or {}).get('id') or not isinstance(event.get('billedTokens'),int)):
        raise ValueError('交接缺少固定远程模型的真实响应与用量回执')
    end=result['terminal']['anchor']
    fields={}
    for k,v in result['fields'].items():
        fields[k]=[dict(claim=i['claim'],status=i['status'],evidence=[_external(e) for e in i['evidence']]) for i in v] if v else None
    return dict(schema_version=2,project=project,conversation_id=end['conversation_id'],as_of=end['timestamp'],
                terminal_verification=_external(result['terminal']),fields=fields,
                read_scope=dict(provider=end['provider'],conversation_id=end['conversation_id'],allow=('read','trace'),exposure='local_review'),
                generation=dict(mode='remote_semantic',model=MODEL,response_id=event['raw_response'].get('id'),
                                payload_sha256=payload_sha256),independent_blind_review='待反重力接续')
