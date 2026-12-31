"""Local review commands backed by the Monorepo desktop writer."""

import json
from pathlib import Path
import re
import subprocess

from .adapters import scrub
from . import extractor
from .vault import ServiceError, encode, plain_file, require


DRILLS = Path(__file__).resolve().parents[2] / '_tmp'
STATES = {'pending': 'Pending', 'approved': 'Approved', 'rejected': 'Rejected'}
MUTATIONS = {'approve', 'reject', 'withdraw'}


def core(library, action, **args):
    try:
        process = subprocess.run(['node', str(Path(__file__).with_name('review_core.mjs'))],
                                 input=encode(dict(library=str(library), action=action, **args)),
                                 capture_output=True, text=True, encoding='utf-8', timeout=45)
        output = json.loads(process.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise ServiceError('REVIEW_CORE_FAILED', '治理核心不可用或未确认结果，请检查历史后再操作') from exc
    require(process.returncode == 0 and 'error' not in output, output.get('error', 'REVIEW_CORE_FAILED'), '治理核心拒绝操作')
    return output


def verify_evidence(call, payload):
    scope = extractor.selector(payload['source'])
    sha = payload['source']['sha256']
    require(re.fullmatch(r'[0-9a-f]{64}', sha) and payload['evidence'], 'EVIDENCE_INVALID', '候选缺少来源哈希或证据')

    def trace(node_key, ordinal, role, quote):
        result = call('trace_evidence', dict(scope, node_key=node_key))
        row = result['message']
        require(result['original_text_verified'] and extractor.eligible(row) and row['main_seq'] == ordinal
                and row['role'] == role and row['source_reference']['sha256'] == sha
                and isinstance(quote, str) and bool(quote.strip()) and quote in row['content'],
                'EVIDENCE_CHANGED', '候选引文与当前授权原文不一致')
        return dict(quote=quote, context=row['content'], message=row, locator=result['current_locator'])

    evidence = [trace(**{k: item[k] for k in ('node_key', 'ordinal', 'role', 'quote')}) for item in payload['evidence']]
    project = payload.get('project_evidence')
    project_trace = None
    if project is not None:
        quote = project['quote']
        cutoff = min(item['ordinal'] for item in payload['evidence'])
        hits = call('search_messages', dict(scope, query=quote, limit=500))
        matches = [r for r in hits['items'] if r['role'] == 'human' and r['main_seq'] is not None and r['main_seq'] <= cutoff]
        require(hits['total'] <= 500 and len(matches) == 1 and payload.get('project_id') and payload['project_id'] in quote,
                'PROJECT_EVIDENCE_INVALID', '独立项目引文缺失、超序或存在多个可疑锚点')
        match = matches[0]
        project_trace = trace(match['node_key'], match['main_seq'], match['role'], quote)
    else:
        require(payload.get('project_id') is None, 'PROJECT_EVIDENCE_INVALID', '明确项目须有独立引文')
    return dict(verified=True, evidence=evidence, project_evidence=project_trace)


def dispatch(service, library, review_action, id=None, status='pending', provenance=None,
             reviewer=None, reason=None, confirm=False):
    require(library.resolve()==library and library != DRILLS and library.is_relative_to(DRILLS),
            'UNSAFE_LIBRARY_PATH', '审阅只能使用仓库 _tmp 下的隔离副本')
    if review_action in MUTATIONS:
        require(confirm or review_action == 'reject', 'CONFIRMATION_REQUIRED', '必须显式确认人工操作')
        require(reviewer and reviewer == reviewer.strip() and len(reviewer) <= 60,
                'INVALID_ARGUMENT', '必须提供审核人')
        require(review_action == 'approve' or isinstance(reason,str) and bool(reason.strip()),
                'INVALID_ARGUMENT', '拒绝与撤销必须填写原因')
        reason = reason or '人工确认批准'
        note = encode(dict(reviewer=reviewer, reason=reason))
        require(len(note.encode('utf-16-le')) <= 400 and scrub(reviewer)==reviewer and scrub(reason)==reason,
                'INVALID_ARGUMENT', '审核说明过长或含敏感字段')
    snapshot = core(library, 'read', id=id)
    if review_action == 'history':
        return {'items':[r for r in snapshot['audit'] if id is None or r.get('entryId') == id]}
    if review_action == 'list':
        return {'items':[{k:r.get(k) for k in ('id','title','status','approval','projectId','createdAt')}
                         for r in snapshot['entries'] if status=='all' or
                         (r['approval']==STATES[status] if status in STATES else r['status']==status)]}
    entry = next((r for r in snapshot['entries'] if r['id']==id), None)
    require(entry is not None, 'NOT_FOUND', '候选不存在')
    payload = json.loads(entry['content'])
    if review_action == 'show':
        extras = json.loads(plain_file(provenance).read_bytes()) if provenance else {}
        return dict(entry=entry, candidate=payload, conflict_ids=snapshot['conflicts'],
                    generation=extras.get(id, dict(model=None, generated_at=None, candidate_created_at=entry.get('createdAt'))))
    if review_action == 'evidence':
        return verify_evidence(service.call, payload)
    if review_action == 'approve':
        # Serialize against the archive's explicit revocation command until the core commits.
        with service.vault.lock():
            access, _ = service._access()
            verify_evidence(lambda name,args: service._locked(name,args,access), payload)
            return core(library, review_action, id=id, note=note, confirm=True, sha256=snapshot['sha256'])
    return core(library, review_action, id=id, note=note, confirm=True, sha256=snapshot['sha256'])
