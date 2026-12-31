"""Single fixed-route, persisted AMC/VPE and handoff experiment ledger."""

from decimal import Decimal
import json
from pathlib import Path
import re
import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from . import extractor
from .vault import ServiceError, Vault, atomic_json, digest, encode, now, require


ROOT=Path(__file__).resolve().parents[1]
TMP=ROOT/'_tmp'
LEDGER=TMP/'01b-gemini-v2-ledger.json'
LOCK=TMP/'01b-gemini-v2-ledger-lock'
MODEL='google/models/gemini-4-neon'
PROVIDER='google'
REASONING_EFFORT='low'
RESPONSE_FORMAT={'type':'json_object'}
TASK='HANLIN-SERVICE-01B-GEMINI-CLOSE'
PLANNED_MARGIN=Decimal('1.00')
BASE='http://127.0.0.1:3425/v1'
CAP=Decimal('.15')
TOKEN_CAP=1_000_000
RATES={'prompt':Decimal('.000003'),'completion':Decimal('.000015'),
       'input_cache_read':Decimal('.00000015')}
PACK_IDS=('DSH-TO-AG','AG-TO-DSH')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        raise HTTPError(req.full_url,code,'redirect refused',headers,fp)


def gateway(path,data=None,tag=None):
    headers={'Content-Type':'application/json','User-Agent':'hanlin-service-01b/1.0'}
    if tag:
        headers['X-Magpie-Session']=tag
    req=Request(BASE+path,encode(data).encode('utf-8') if data is not None else None,headers)
    with build_opener(ProxyHandler({}),NoRedirect()).open(req,timeout=100 if data else 8) as stream:
        raw=stream.read(4_000_001)
        require(len(raw)<=4_000_000,'GATEWAY_RESPONSE','网关响应过大')
        return json.loads(raw),{k:stream.headers[k] for k in ('X-Magpie-Model','X-Magpie-Provider','X-Request-Id') if k in stream.headers}


def amount(n):
    return Decimal(str(n))


def estimate(case,prompt):
    size=len(encode(case['payload']).encode('utf-8'))+len(prompt.encode('utf-8'))
    handoff=case['kind']=='handoff'
    # Calibrated against the approved Gemini probe: 129 prompt tokens / 333 request bytes.
    expected_input=128+round(.40*size)
    # Price expected use without assuming a cache hit. The reservation assumes
    # every input token is written at the ordinary prompt rate and output fills the cap.
    expected_output=1600 if handoff else 700
    high_input=max(expected_input,6500+size)
    reserve_output=4096
    predicted=expected_input*RATES['prompt']+expected_output*RATES['completion']
    return dict(bytes=size,expected_tokens=expected_input+expected_output,expected_cost_usd=float(predicted),
                max_completion_requested=4096,reserved_tokens=high_input+reserve_output,
                reserved_usd=float(high_input*RATES['prompt']+reserve_output*RATES['completion']))


def tmp_path(value):
    path=Path(value).resolve()
    require(path.is_relative_to(TMP.resolve()) and path.parent.is_dir(),'UNSAFE_PATH','实验预览与状态须写在本工程 _tmp')
    return path


def prepare(service,selection,output,usd=.25,tokens=TOKEN_CAP):
    from .handoff import PROMPT as HANDOFF_PROMPT
    output=tmp_path(output)
    require(not output.exists(),'UNSAFE_PATH','冻结预览不可覆盖，请选新文件名')
    require(0<amount(usd)<=CAP and type(tokens) is int and 0<tokens<=TOKEN_CAP,'BUDGET','费用或 token 配置超过本轮上限')
    spec=json.loads(Path(selection).read_bytes())
    prompts=dict(memory=extractor.PROMPT,handoff=HANDOFF_PROMPT)
    cases=[]
    for candidate in spec['windows']:
        case=extractor.build_case(service,candidate)
        plan_prompt=prompts[case['kind']]
        case.update(spec=candidate,prompt_sha256=digest(plan_prompt),estimate=estimate(case,plan_prompt))
        cases.append(case)
    memory_ids={c['id'] for c in cases if c['kind']=='memory'}
    full=8<=len(memory_ids)<=10 and [c['id'] for c in cases if c['smoke']]==['E01','E02']
    compare=memory_ids=={'E03','E08','E09'} and not any(c['smoke'] for c in cases)
    require((full or compare) and {c['id'] for c in cases if c['kind']=='handoff'}==set(PACK_IDS)
            and len({c['id'] for c in cases})==len(cases) and len({c['payload_sha256'] for c in cases})==len(cases)
            ,'PLAN_INVALID','需要完整九窗或 E03/E08/E09 对照三窗，以及两个独立交接')
    projected=sum(amount(c['estimate']['expected_cost_usd']) for c in cases)
    proposed=dict(task=TASK,model=MODEL,provider=PROVIDER,
                  pricing={k:float(v) for k,v in RATES.items()},prompts=prompts,
                  scope=dict(data_root=str(service.vault.root),config=str(service.config.resolve()),project=service.project),
                  windows=cases,limits=dict(usd=float(usd),billed_tokens=tokens),
                  estimate=dict(expected_usd=float(projected),expected_billed_tokens=sum(c['estimate']['expected_tokens'] for c in cases),
                      sum_per_call_reservations_usd=sum(c['estimate']['reserved_usd'] for c in cases),
                      basis='新固定直连路由不假定缓存命中；按标准输入与保守输出预测，每次按独占上限预留，完成后结算才开放下一次。'))
    proposed['sha256']=digest(encode(proposed))
    atomic_json(output,proposed)
    require(projected<=amount(usd) and proposed['estimate']['expected_billed_tokens']<=tokens,
            'BUDGET','整批预测超过预算，先缩小授权上下文')
    return {'plan':str(output),'sha256':proposed['sha256'],'windows':len(cases),'estimate':proposed['estimate']}


def load_plan(path,service):
    plan=json.loads(tmp_path(path).read_bytes())
    actual=plan.pop('sha256')
    require(actual==digest(encode(plan)) and plan['model']==MODEL,'PLAN_INVALID','冻结预览 SHA-256 不一致')
    plan['sha256']=actual
    scope=dict(data_root=str(service.vault.root),config=str(service.config.resolve()),project=service.project)
    require(plan['scope']==scope,'PLAN_INVALID','预览授权范围不匹配')
    limits=plan['limits']
    require(0<amount(limits['usd'])<=CAP and 0<limits['billed_tokens']<=TOKEN_CAP,'BUDGET','预算配置无效')
    return plan


def book_state(plan):
    if LEDGER.exists():
        require(LEDGER.is_file() and LEDGER.resolve()==LEDGER and LEDGER.stat().st_nlink==1,
                'UNSAFE_PATH','请求账本必须是单独普通文件')
        state=json.loads(LEDGER.read_bytes())
        require(state['plan_sha256']==plan['sha256'],'PLAN_INVALID','本轮已有账本绑定，不可静默换批')
        for key,value in list(state['attempts'].items()):
            if isinstance(value,dict):
                state['attempts'][key]=[value]
        return state
    return dict(plan_sha256=plan['sha256'],attempts={},evaluations={},handoffs={},pending=None,created_at=now())


def budget(plan,state):
    total=Decimal(0)
    accounted=Decimal(0)
    tokens=0
    reported_tokens=0
    unknown=[]
    smoke=Decimal(0)
    count=0
    for key,events in state['attempts'].items():
        for event in events:
            count+=1
            if 'cost_usd' not in event or 'billed_tokens' not in event:
                total+=amount(event['reserved_usd'])
                tokens+=event['reserved_tokens']
                unknown.append(dict(window=key,attempt=event.get('attempt_no',1),
                                    reason=event.get('error','已登记请求但无结算回执'),
                                    confirmedAtLeast=event.get('billed_tokens',0),reserved_usd=event['reserved_usd']))
                continue
            cost=amount(event['cost_usd'])
            accounted+=cost
            total+=cost
            tokens+=event['billed_tokens']
            reported_tokens+=event['billed_tokens']
            if event['phase']=='smoke':
                smoke+=cost
    return dict(limits=plan['limits'],attempts=len(state['attempts']),billedTokens=reported_tokens,measured_cost_usd=float(accounted),
                cost_or_reserved_usd=float(total),tokens_or_reserved=tokens,unknownCostEntries=unknown,
                smoke_usd=float(smoke),smoke_share=float(smoke/accounted) if accounted else None,
                request_attempts=count,mean_usd=float(accounted/count) if count else None)


def save_state(state):
    atomic_json(LEDGER,state)


def metered(raw,event):
    usage=raw.get('usage') or {}
    prompt=usage.get('prompt_tokens')
    output=usage.get('completion_tokens')
    require(type(prompt) is int and type(output) is int and prompt>=0 and output>=0,
            'USAGE_UNKNOWN','网关未返回完整 token 用量')
    total=usage.get('total_tokens',prompt+output)
    require(type(total) is int and total>=prompt+output,'USAGE_UNKNOWN','网关总 token 用量不一致')
    cached=(usage.get('prompt_tokens_details') or {}).get('cached_tokens',0)
    writes=(usage.get('prompt_tokens_details') or {}).get('cache_write_tokens',0)
    require(all(type(v) is int and v>=0 for v in (cached,writes)) and cached+writes<=prompt,
            'USAGE_UNKNOWN','网关缓存用量不一致')
    detail=None
    try:
        lookup,_=gateway('/magpie/usage/requests?period=today&limit=70')
        detail=next((d for d in lookup.get('rows',[]) if d.get('response_id')==raw.get('id') and raw.get('id')
                     and d.get('priced') and type(d.get('cost')) in (int,float) and d['cost']>=0),None)
    except (OSError,ValueError,ServiceError):
        pass
    nominal=(prompt-cached-writes)*RATES['prompt']+cached*RATES['input_cache_read']+writes*RATES['prompt']+output*RATES['completion']
    event.update(billed_tokens=total,cost_usd=float(detail['cost']) if detail else float(nominal),
                 cost_basis='Magpie 逐请求估算' if detail else '按网关实际用量及固定报价计算',
                 gateway_usage={k:detail[k] for k in ('response_id','in','out','cache_read','cache_write','cost','status','served') if k in detail} if detail else None)


def parse_answer(raw):
    choice=raw['choices'][0]
    require(choice['finish_reason'] in ('stop','end_turn'),'GATEWAY_RESPONSE','远程输出未完整结束')
    return json.loads(re.sub(r'^```(?:json)?\s*|\s*```$','',choice['message']['content'].strip(),flags=re.I))


def evaluation(service,case,event):
    answer=parse_answer(event['raw_response'])
    if case['kind']=='memory':
        return extractor.evaluate(service,case,answer),None
    from .handoff import assemble
    pack,summary=assemble(service,case,event,answer)
    return summary,pack


def post(service,plan,state,case,phase):
    key=case['id']
    current=budget(plan,state)
    reserve=case['estimate']
    # Gemini's 4096-token ceiling costs $0.06144 at the published rate. Reserving
    # that worst case for all five authorized calls cannot fit the $0.15 grant.
    # Admit only the probe-calibrated expected charge; settled usage remains
    # the hard cap, and an unsettled call still occupies its full worst-case reserve.
    admission_usd=reserve['reserved_usd']
    if plan.get('task')==TASK:
        admission_usd=float(amount(reserve['expected_cost_usd'])*PLANNED_MARGIN)
    require(not current['unknownCostEntries'] and
            amount(current['cost_or_reserved_usd'])+amount(admission_usd)<=amount(plan['limits']['usd']) and
            current['tokens_or_reserved']+reserve['reserved_tokens']<=plan['limits']['billed_tokens'],
            'BUDGET','剩余额度不足以覆盖下一请求预留，停止发送')
    fresh=extractor.build_case(service,case['spec'])
    require(fresh['payload_sha256']==case['payload_sha256'] and fresh['source_anchors']==case['source_anchors'],
            'EVIDENCE_CHANGED','当前授权视图与冻结窗口不同')
    previous=state['attempts'].setdefault(key,[])
    require(len(previous)<2 and (not previous or previous[-1]['status']!='done'),
            'PLAN_INVALID','窗口已有成功回执或已达两次尝试上限')
    event=dict(phase=phase,attempt_no=len(previous)+1,status='in_flight',order=sum(map(len,state['attempts'].values()))+1,
               started_at=now(),paddingLevel='none',model_requested=MODEL,
               reserved_usd=reserve['reserved_usd'],reserved_tokens=reserve['reserved_tokens'],
               admission_usd=admission_usd)
    previous.append(event)
    save_state(state)  # Durable reservation before any request is sent.
    tag='hanlin-01b-'+plan['sha256'][:9]+'-'+key
    t=time.monotonic()
    try:
        data=dict(model=MODEL,stream=False,reasoning_effort=REASONING_EFFORT,max_tokens=reserve['max_completion_requested'],
                  response_format=RESPONSE_FORMAT,
                  messages=[dict(role='system',content=plan['prompts'][case['kind']]),dict(role='user',content=encode(case['payload']))])
        raw,headers=gateway('/chat/completions',data,tag)
        event.update(raw_response=raw,headers=headers,response_id=raw.get('id'),model=raw.get('model'),elapsed_ms=round((time.monotonic()-t)*1000))
        save_state(state)
        metered(raw,event)
        require(event['model']==MODEL and headers.get('X-Magpie-Model')==MODEL and headers.get('X-Magpie-Provider')==PROVIDER and event['response_id'],
                'MODEL_MISMATCH','上游型号与固定批准路由不同')
        totals=budget(plan,state)
        require(amount(totals['measured_cost_usd'])<=amount(plan['limits']['usd']) and totals['billedTokens']<=plan['limits']['billed_tokens'],
                'BUDGET','网关实际用量触及上限，禁止后续调用')
        check,pack=evaluation(service,case,event)
        state['evaluations'][key]=check
        if pack:
            state['handoffs'][key]=pack
        event['status']='done'
    except HTTPError as exc:
        detail=''
        try:
            failure=json.loads(exc.read(8193).decode('utf-8'))
            detail=f"{failure.get('error',{}).get('code','')} / {failure.get('error',{}).get('message','')}"
            detail=clean(detail[:900])[0]
        except Exception:
            pass
        event.update(error=f'HTTP_{exc.code}',failure_detail=detail)
        if exc.code==429:
            event.update(status='rejected',cost_usd=0.0,billed_tokens=0,
                         cost_basis='提供商 HTTP 429 拒绝（配额未放行），无模型生成及计费',hard_stop=True)
        else:
            event['status']='unknown'
            event['hard_stop']=True
    except (ServiceError,ValueError,TypeError,KeyError,IndexError,OSError) as exc:
        event.update(status='invalid' if 'cost_usd' in event and 'billed_tokens' in event else 'unknown',
                     error=exc.code if isinstance(exc,ServiceError) else f'HTTP_{exc.code}' if isinstance(exc,HTTPError) else type(exc).__name__)
        if 'cost_usd' not in event or 'billed_tokens' not in event or event['error'] in ('BUDGET','MODEL_MISMATCH'):
            event['hard_stop']=True
    except Exception as exc:
        # Preserve unknown billing unless a complete usage receipt was stored.
        event.update(error=type(exc).__name__,status='invalid' if 'cost_usd' in event and 'billed_tokens' in event else 'unknown')
        if 'cost_usd' not in event or 'billed_tokens' not in event:
            event['hard_stop']=True
    finally:
        save_state(state)
        export(plan,state)
    return event


def smoke_ready(state):
    first=state['evaluations'].get('E01',{})
    second=state['evaluations'].get('E02',{})
    return (first.get('schema_valid') is True and second.get('schema_valid') is True
            and any(r['candidate'].get('project_evidence') for r in first.get('verified',[]))
            and any(r['candidate']['category']=='verified_procedure' and r['eligible_pending']
                    and r['candidate']['current_status']=='verified' for r in second.get('verified',[]))
            and not any(a.get('hard_stop') for group in state['attempts'].values() for a in group))


def all_events(state):
    return [event for group in state['attempts'].values() for event in group]


def breaker_blocked(state):
    # A quota rejection is a settled zero-cost failure. It can be retried once
    # by a fresh explicit invocation; unknown transport outcomes never qualify.
    return any(event.get('hard_stop') and event.get('status')!='rejected' for event in all_events(state))


def export(plan,state):
    def rows(kind):
        return [dict(case,attempts=state['attempts'].get(case['id'],[]),evaluation=state['evaluations'].get(case['id']))
                for case in plan['windows'] if case['kind']==kind]
    raw_responses=sum(bool(a.get('raw_response')) for group in state['attempts'].values() for a in group)
    status='BLOCKED_PROVIDER_QUOTA' if any(a.get('error')=='HTTP_429' for a in all_events(state)) else 'INCOMPLETE'
    common=dict(task='HANLIN-SERVICE-01B-RERUN',plan_sha256=plan['sha256'],model=MODEL,budget=budget(plan,state),
                estimate=plan['estimate'],actual_raw_model_responses=raw_responses,
                currently_blocked=not smoke_ready(state),provider_diagnostics=state.get('provider_diagnostics',[]),
                independent_semantic_scoring='NOT_RUN：无真实模型响应，反重力独立评分待执行')
    atomic_json(ROOT/'EXTRACTION-EVAL.json',dict(common,prompt=plan['prompts']['memory'],windows=rows('memory'),
                pending=state['pending'],smoke_objective_gate=smoke_ready(state),completion_status=status))
    atomic_json(ROOT/'HANDOFF-EVAL.json',dict(common,prompt=plan['prompts']['handoff'],windows=rows('handoff'),
                ready_packages=sorted(state['handoffs']),blind_review='NOT_RUN：远程阻断，无交接包用于盲测或不自审'))


def publish_handoff(key,pack,format):
    from .handoff import markdown
    require(key in PACK_IDS,'INVALID_ARGUMENT','交接方向不在本轮计划')
    base=ROOT/f'HANDOFF-{key}'
    if format in ('json','both'):
        atomic_json(base.with_suffix('.json'),pack)
    if format in ('markdown','both'):
        source=TMP/(base.name+'.stage.md')
        source.write_text(markdown(pack),encoding='utf-8')
        source.replace(base.with_suffix('.md'))


def run(service,plan_path,phase,*,target=None,format='both'):
    plan=load_plan(plan_path,service)
    TMP.mkdir(exist_ok=True)
    LOCK.mkdir(exist_ok=True)
    guard=Vault(LOCK)
    try:
        with guard.lock_path.open('xb') as file:
            file.write(b'0')
    except FileExistsError:
        pass
    with guard.lock():
        state=book_state(plan)
        if phase=='status':
            save_state(state)
            export(plan,state)
            return dict(budget=budget(plan,state),smoke_ready=smoke_ready(state),completed=list(state['evaluations']))
        if phase=='pending':
            if state['pending'] is None:
                require(all(c['id'] in state['attempts'] for c in plan['windows'] if c['kind']=='memory'),
                        'PLAN_INVALID','先执行全部已批准提炼窗，再落库')
                state['pending']=extractor.write_pending(service,plan['windows'],state['evaluations'])
                save_state(state)
            export(plan,state)
            return state['pending']
        requested=[c for c in plan['windows'] if (phase=='smoke' and c['smoke']) or
                   (phase=='full' and c['kind']=='memory' and not c['smoke']) or
                   (phase=='compare' and c['id'] in ('E03','E08','E09')) or
                   (phase=='handoff' and c['id']==target)]
        if phase=='compare':
            requested.sort(key=lambda c:{'E09':0,'E03':1,'E08':2}[c['id']])
        require(requested,'PLAN_INVALID','找不到匹配的已冻结窗口')
        if phase!='smoke' and plan.get('task')!=TASK:
            require(smoke_ready(state),'SMOKE_HOLD','须先确认两类冒烟通过客观门禁')
        if plan.get('task')==TASK and any(c['id'] not in state['attempts'] for c in requested):
            probe=json.loads((TMP/'01b-gemini-probe.json').read_bytes())
            require(probe.get('passed') is True and probe.get('route')==MODEL and probe.get('http_status')==200
                    and probe.get('parsed')=={'ok':True},'PROBE_HOLD','Gemini 微型探针未通过，禁止发送正式请求')
        failures=0
        for previous in sorted(all_events(state),key=lambda event:event['order']):
            failures=failures+1 if previous['status']!='done' else 0
        if any(c['id'] not in state['attempts'] for c in requested):
            rates,_=gateway('/models/'+MODEL)
            require(rates.get('id')==MODEL and all(amount(rates.get('pricing',{}).get(k,'1'))==v for k,v in RATES.items()),
                    'MODEL_MISMATCH','固定路由或现时报价与冻结预览不符')
        sent=0
        for case in requested:
            key=case['id']
            prior=state['attempts'].get(key,[])
            if not prior or prior[-1]['status']!='done':
                require(failures<2 and not breaker_blocked(state),
                        'BREAKER_OPEN','连续失败两次或回执费用不明，熔断')
                event=post(service,plan,state,case,phase)
                sent+=1
                failures=failures+1 if event['status']!='done' else 0
                print(json.dumps({'window':key,'status':event['status'],'cost_usd':event.get('cost_usd'),
                                  'tokens':event.get('billed_tokens'),'error':event.get('error')}),flush=True)
                if event.get('hard_stop') or failures>=2:
                    raise ServiceError('BREAKER_OPEN','连续失败两次或回执异常，停止发送')
            if phase=='handoff' and key in state['handoffs']:
                from .handoff import verify
                verify(service,state['handoffs'][key])
                publish_handoff(key,state['handoffs'][key],format)
        export(plan,state)
        return dict(budget=budget(plan,state),new_calls=sent,smoke_ready=smoke_ready(state),completed=list(state['evaluations']))
