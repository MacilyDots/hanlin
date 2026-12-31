"""Deterministic admissibility checks for recorded remote output."""
from datetime import datetime
import re

from .adapters import ROLES

HANDOFF_FIELDS={
    'current_goal':{'current'},'historical_goals':{'historical','superseded'},'frozen_decisions':{'frozen'},
    'accepted':{'verified'},'failed':{'failed','blocked'},'unfinished':{'pending','blocked'},
    'next_actions':{'planned'},'acceptance_criteria':{'criterion'},'authorization':{'scoped','prohibited'},
}
CATEGORIES={'decision','suggestion','claim','failure_lesson','verified_procedure','constraint'}
STATUS={'current','superseded','historical','unconfirmed','rejected','blocked','expired','verified'}
ORIGIN={'direct','quoted','third_party','unknown'}
PROJECT_FIELDS={'project_id','project_evidence'}
NEGATIVE=re.compile(r'非已验证|尚未(?:通过|验收|验证)|未(?:验证|验收|通过)|未执行|不(?:代表|等于)(?:已经)?(?:验收|验证|通过)|不能(?:证明|认定)|待(?:验证|验收)|not\s+(?:verified|covered|accepted)|\bno\s+pass',re.I)
AFFIRMATIVE=re.compile(r'签收|已验收|已验证|通过|\bPASS\b|\bverified\b|\baccepted\b',re.I)


def timestamp(value):
    if value is None:
        return None
    if not isinstance(value,str):
        raise ValueError('时间字段须为 ISO 字符串或 null')
    dt=datetime.fromisoformat(value)
    if dt.utcoffset() is None:
        raise ValueError('时间缺少时区')
    return dt


def context(case):
    msgs=case['payload']['messages']
    anchors=case['source_anchors']
    if len(msgs)!=len(anchors) or len({m['tag'] for m in msgs})!=len(msgs):
        raise ValueError('上下文与来源映射不完整')
    tx=[]
    for m,a in zip(msgs,anchors,strict=True):
        if m['tag']!=a['tag'] or m['role']!=a['role'] or m['role'] not in ('human','assistant'):
            raise ValueError('角色混标或未知/宿主消息进入输入')
        if m['time']!=a['timestamp'] or a['source'].get('host_injected'):
            raise ValueError('时间或宿主归属与源记录不一致')
        tx.append(timestamp(m['time']))
    ordinals=[a['ordinal'] for a in anchors]
    if any(type(i) is not int for i in ordinals) or any(a>=b for a,b in zip(ordinals,ordinals[1:])):
        raise ValueError('上下文原始位置须严格递增')
    timed=[(i,t) for i,t in zip(ordinals,tx) if t is not None]
    inversions=[(a,b) for (a,t),(b,u) in zip(timed,timed[1:]) if t>u]
    if inversions:
        if not (case.get('allow_antigravity_line_order') is True and case['kind']=='memory'
                and case.get('provider')=='antigravity' and all(
                    a.get('provider')=='antigravity' and a['source'].get('kind')=='antigravity_jsonl'
                    and a['source'].get('line')==a['ordinal']==a['seq'] for a in anchors)):
            raise ValueError('上下文发生时间倒挂')
        case['timestamp_inversions']=inversions
    return dict(zip((m['tag'] for m in msgs),zip(msgs,anchors,strict=True),strict=True))


def verify_citations(values, mapping, resolve):
    if not isinstance(values,list) or not values:
        raise ValueError('缺少证据')
    response=[]
    for e in values:
        if not isinstance(e,dict) or e.get('tag') not in mapping or not isinstance(e.get('quote'),str) or not e['quote'].strip():
            raise ValueError('无效逐字锚点')
        m,a=mapping[e['tag']]
        q=e['quote']
        raw=resolve(a)
        if q not in m['content'] or not isinstance(raw,str) or q not in raw or '[已脱敏/' in q or '[中段略去]' in q:
            raise ValueError('逐字引文未在脱敏窗口和原文同时命中')
        response.append(dict(tag=e['tag'],quote=q,quote_chars=len(q),window_exact=True,source_exact=True,anchor=a))
    response.sort(key=lambda e:(e['anchor']['ordinal'],e['tag']))
    return response


def memory(obj,case,resolve,with_project_evidence=True):
    values=obj.get('candidates') if isinstance(obj,dict) else None
    if not isinstance(values,list):
        raise ValueError('candidates 须为数组')
    mapping=context(case)
    output=[]
    rejected=[]
    for i,item in enumerate(values):
        try:
            required=('category','summary','sender','content_author','decision_maker','effective_time','current_status','project_id','origin','evidence')
            if with_project_evidence:
                if isinstance(item,dict) and 'project_evidence' not in item:
                    raise ValueError('缺少独立 project_evidence 字段')
                required=(*required,'project_evidence')
            if not isinstance(item,dict) or not all(k in item for k in required):
                raise ValueError('候选字段缺失')
            cat,is_current,origin=item['category'],item['current_status'],item['origin']
            if cat not in CATEGORIES or is_current not in STATUS or origin not in ORIGIN or any(item[k] not in ROLES for k in ('sender','content_author','decision_maker')):
                raise ValueError('混用枚举或归属值域越界')
            if not isinstance(item['summary'],str) or not 1<=len(item['summary'])<=400:
                raise ValueError('摘要格式无效')
            raw_first=item['evidence'][0] if isinstance(item['evidence'],list) and item['evidence'] else None
            evidence=verify_citations(item['evidence'],mapping,resolve)
            if item['sender']!=mapping[raw_first['tag']][0]['role'] or item['sender'] in ('system','unknown'):
                raise ValueError('首证据角色与 sender 不一致')
            joined='\n'.join(e['quote'] for e in evidence)
            time=timestamp(item['effective_time'])
            if time is not None and item['effective_time'] not in joined:
                raise ValueError('生效时间缺少明确的原文与时区')
            pid=item['project_id']
            if pid is not None and (not isinstance(pid,str) or not pid.strip() or len(pid)>100):
                raise ValueError('项目 ID 格式无效')
            if not with_project_evidence and pid is not None and pid not in joined:
                raise ValueError('项目归属缺少逐字证据')
            project_quote=None
            if with_project_evidence:
                project_quote=project_evidence(item['project_evidence'],mapping,resolve)
                if (pid is None)!=(project_quote is None):
                    raise ValueError('项目 ID 与独立项目证据必须同为明确归属或同为 null')
                if project_quote is not None:
                    if not explicit_project(project_quote['quote'],pid):
                        raise ValueError('独立项目证据须明确声明项目归属，不能只是项目名出现')
                    if project_quote['anchor']['ordinal']>min(e['anchor']['ordinal'] for e in evidence):
                        raise ValueError('独立项目证据不得晚于候选证据')
            human=any(e['anchor']['role']=='human' for e in evidence)
            eligible=(is_current in ('current','verified') and origin=='direct' and human)
            if cat in ('decision','constraint') and item['sender']!='human':
                eligible=False
            if cat=='decision':
                eligible=eligible and is_current=='current' and item['decision_maker']=='human'
            if cat=='verified_procedure':
                eligible=eligible and is_current=='verified' and bool(AFFIRMATIVE.search(joined)) and not NEGATIVE.search(joined)
            if case['topic'] in ('blocked_one_off','blocked_one_off_retest','ordinary_expect_empty') and cat in ('decision','constraint'):
                eligible=False
            visible=('category','summary','sender','content_author','decision_maker','effective_time','current_status','project_id','origin')
            candidate={k:item[k] for k in visible}
            # 4 个纯人类展示字段：宽松接收原始输出，由 extractor.evaluate 做清洗/白名单归一/回退，
            # 不因展示字段缺失或非法而拒绝记忆候选，也不增加模型调用次数。
            # 注意：category 已被 AMC 契约占用（decision/constraint/...），
            # 语义分类在提炼 JSON 中叫 semanticCategory，写入记忆条目顶层时才落为 category。
            for field in ('displayTitle','brief','semanticCategory','displayCategory','tags'):
                if field in item:
                    candidate[field]=item[field]
            if with_project_evidence and project_quote is not None:
                candidate['project_evidence']=item['project_evidence']
            output.append(dict(candidate=candidate,evidence=evidence,
                               eligible_pending=eligible,disposition='pending' if eligible else 'audit_only'))
        except (TypeError,ValueError,KeyError) as err:
            rejected.append(dict(output_index=i,error=str(err)))
    return dict(schema_valid=True,model_returned=len(values),verified=output,invalid=rejected)


def project_evidence(value,mapping,resolve):
    if value is None:
        return None
    if not isinstance(value,dict) or set(value)!={'tag','quote'} or value.get('tag') not in mapping:
        raise ValueError('独立项目证据须为一个带 tag 和 quote 的对象，或为 null')
    quote=value['quote']
    if not isinstance(quote,str) or not quote.strip() or len(quote)>500:
        raise ValueError('独立项目证据引文长度或类型无效')
    anchor=mapping[value['tag']][1]
    return verify_citations([dict(tag=value['tag'],quote=quote)],mapping,resolve)[0]


def explicit_project(quote,pid):
    """A bare identifier is not an attribution. Require an explicit ownership/code declaration."""
    q=re.escape(pid)
    owner=r'(?:本|该|此|当前|这个|本项|本次|本工作包|归属|所属)'
    ref=r'(?:个项目|项目范围|任务|工作包|课题|工程)'
    patterns=(
        rf'{owner}{ref}[^\n。；;，,]{{0,18}}(?<![A-Za-z0-9_-]){q}(?![A-Za-z0-9_-])',
        rf'(?<![A-Za-z0-9_-]){q}(?![A-Za-z0-9_-])[^\n。；;，,]{{0,8}}(?:归属(?:于)?{owner}{ref}|{owner}{ref})',
        rf'(?:项目(?:名称|代号|ID|标识|编号|范围)?)\s*(?:是|为|[:：=])\s*{q}(?![A-Za-z0-9_-])',
    )
    return any(re.search(p,quote,re.I) for p in patterns)


def handoff(obj,case,resolve):
    mapping=context(case)
    if not isinstance(obj,dict) or set(obj)!={'terminal_check',*HANDOFF_FIELDS}:
        raise ValueError('交接缺字段或含额外答案字段')
    last=case['payload'].get('terminal_tag')
    terminal=obj.get('terminal_check')
    if not isinstance(terminal,dict) or terminal.get('tag')!=last or last!=list(mapping)[-1]:
        raise ValueError('无真实终态校验')
    check,=verify_citations([terminal],mapping,resolve)
    fields={}
    rejected=[]
    for key,states in HANDOFF_FIELDS.items():
        group=obj[key]
        if group is None:
            fields[key]=None
            continue
        if not isinstance(group,list):
            rejected.append(dict(field=key,error='应为数组或 null'))
            fields[key]=None
            continue
        accepted=[]
        for item in group:
            try:
                if not isinstance(item,dict) or set(item)!={'claim','status','evidence'} or item['status'] not in states or not isinstance(item['claim'],str) or not item['claim'].strip():
                    raise ValueError('字段语义状态不合法')
                evidence=verify_citations(item['evidence'],mapping,resolve)
                if any(e['anchor']['ordinal']>check['anchor']['ordinal'] for e in evidence):
                    raise ValueError('字段证据晚于终态')
                human=[e['quote'] for e in evidence if e['anchor']['role']=='human']
                refs='\n'.join(e['quote'] for e in evidence)
                if key in ('current_goal','frozen_decisions','authorization') and not human:
                    raise ValueError('缺乏人类原话支持目标、冻结或授权')
                if key=='accepted' and (not any(AFFIRMATIVE.search(q) and not NEGATIVE.search(q) for q in human)
                                        or NEGATIVE.search(refs) or NEGATIVE.search(item['claim'])):
                    raise ValueError('验收缺人类确认或含否定、待验证语义')
                accepted.append(dict(claim=item['claim'],status=item['status'],evidence=evidence))
            except (TypeError,ValueError,KeyError) as err:
                rejected.append(dict(field=key,error=str(err)))
        fields[key]=accepted or None
    return dict(terminal=check,fields=fields,invalid=rejected,schema_valid=True)
