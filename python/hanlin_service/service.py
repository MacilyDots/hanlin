"""Service command boundary shared by the CLI and local MCP process."""

from collections import Counter
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import time
from zipfile import BadZipFile

from . import __version__, memory, project_handoff, query
from .access import Access, _authorization_config, load_archived_authorization, load_authorization, load_memory_store_config
from .adapters import ROLES, clean, fingerprint, inspect_source, read_groups, registered_providers, source_path
from .vault import (IDENTIFIER, SCHEMA_VERSION, Vault, ServiceError, atomic_json, digest, encode, now,
                    require, transaction)


FIELDS={
    'init':('', ''), 'doctor':('', ''), 'status':('', ''), 'get_service_health':('', ''),
    'scan':('','provider source_id'), 'rebuild_index':('',''),
    'backup':('path',''), 'restore':('path',''), 'revoke':('provider','source_id conversation_id'),
    'refresh_source':('provider source_id',''), 'list_sources':('','provider'),
    'get_scan_status':('','provider source_id'),
    'list_conversations':('','provider source_id offset limit sort'),
    'get_conversation':('provider conversation_id','source_id'),
    'get_messages':('provider conversation_id','source_id start end track revision offset limit content_offset content_limit max_response_chars'),
    'search_messages':('query','provider source_id conversation_id offset limit include_preview'),
    'trace_evidence':('provider conversation_id node_key','source_id revision content_offset content_limit'),
    'list_memories':('','project_id layer kind offset limit'),
    'search_memories':('query','project_id layer kind offset limit'),
    'get_memory':('memory_id','content_offset content_limit'),
    'propose_memory':('project_id layer kind title content','rationale source_provider source_id conversation_id node_key agent_name hanlinSeedRefs'),
    'get_project_handoff':('','project_id recent_limit include_markdown'),
}
READ_QUERIES={'list_conversations','get_conversation','get_messages','search_messages','trace_evidence'}
MEMORY_OPS={'list_memories','search_memories','get_memory','propose_memory'}
SOURCE_ERRORS=(OSError,ValueError,TypeError,KeyError,IndexError,AttributeError,StopIteration,BadZipFile,EOFError)
SOURCE_NAME_FIELDS={'provider','source_id','conversation_id','node_key','path','track','query',
                    'project_id','layer','kind','memory_id','title','content','source_provider','agent_name'}


def validate_call(name,args):
    require(name in FIELDS and isinstance(args,dict),'INVALID_ARGUMENT','未知命令或参数非对象')
    required,optional=(set(group.split()) for group in FIELDS[name])
    require(required<=set(args)<=required|optional,'INVALID_ARGUMENT','调用参数缺失或包含未支持字段')
    require(all(isinstance(v,str) and v and '\0' not in v and len(v)<=32768 for k,v in args.items() if k in SOURCE_NAME_FIELDS),
            'INVALID_ARGUMENT','字符串参数无效')
    if 'provider' in args:
        require(args['provider'] in registered_providers(),'INVALID_ARGUMENT','未知来源类型')
    if 'source_id' in args:
        require(IDENTIFIER.fullmatch(args['source_id']),'INVALID_ARGUMENT','来源标识无效')
    if 'include_preview' in args:
        require(type(args['include_preview']) is bool,'INVALID_ARGUMENT','include_preview 必须是布尔值')
    if 'sort' in args:
        require(args['sort'] in ('id','recent'),'INVALID_ARGUMENT','sort 仅支持 id 或 recent')
    if 'hanlinSeedRefs' in args:
        refs = args['hanlinSeedRefs']
        require(
            isinstance(refs, list) and len(refs) <= 64
            and all(isinstance(r, str) and 1 <= len(r.strip()) <= 128 and '\0' not in r for r in refs),
            'INVALID_ARGUMENT',
            'hanlinSeedRefs 必须为非空字符串数组',
        )


def store_message(db,rule,cid,row,sha,counts,access):
    require(isinstance(row['key'],str) and row['key'] and row['role'] in ROLES
            and (rule['provider']!='dot' or row['role']=='unknown'), 'SOURCE_FORMAT','消息标识或角色不符合适配契约')
    original=row['content']
    text,redactions=clean(original) if original is not None else (None,{})
    original_hash=digest(original) if original is not None else None
    meta=[row[k] for k in ('message_id','parent_key','parent_message_id','role','timestamp','changed','kind')]
    signature=digest(encode([*meta,original_hash]))
    identity=(rule['binding'],cid,row['key'])
    current=db.execute('SELECT * FROM revisions WHERE binding=? AND conversation_id=? AND node_key=? AND is_head=1',identity).fetchone()
    baseline=None
    if current is None and rule['provider']=='chatgpt_incremental':
        eligible=[r['binding'] for r in access.select('chatgpt_official',cid=cid) if r['project_id']==rule['project_id']]
        matches=db.execute(f'''SELECT r.* FROM revisions r WHERE {query.where_bindings(eligible,'r.binding')}
                           AND r.conversation_id=? AND r.node_key=? AND r.is_head=1''',(*eligible,cid,row['key'])).fetchall()
        require(len(matches)<=1,'AMBIGUOUS','增量来源关联到多个官方基线')
        baseline=matches[0] if matches else None
    prior=current or baseline
    if prior is not None and prior['signature']==signature:
        counts['unchanged']+=1
        if current is not None and (current['seq'],current['main_seq'])!=(row['seq'],row['main_seq']):
            db.execute('UPDATE revisions SET seq=?,main_seq=? WHERE id=?',(row['seq'],row['main_seq'],current['id']))
        return
    if current is not None:
        db.execute('UPDATE revisions SET is_head=0 WHERE id=?',(current['id'],))
        db.execute('DELETE FROM idx.text_search WHERE rowid=?',(current['id'],))
    rev=prior['revision']+1 if prior else 1
    ref=dict(row['ref'], provider=rule['provider'],source_id=rule['source_id'],sha256=sha,
             attribution=dict(sender=row['role'],content_author=None,decision_maker=None,effective_time=None))
    if rule['evidence_only']:
        ref['evidence_only']=True
    cur=db.execute('''INSERT INTO revisions(binding,conversation_id,node_key,message_id,parent_key,parent_message_id,
       role,timestamp,changed,kind,seq,main_seq,content,content_hash,source_reference,original_hash,signature,revision,is_head,redactions)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)''',
       (*identity,*meta,row['seq'],row['main_seq'],text,digest(text) if text is not None else None,
        encode(ref),original_hash,signature,rev,encode(redactions)))
    if text and row['role']!='system' and not rule['evidence_only']:
        db.execute('INSERT INTO idx.text_search(rowid,content) VALUES(?,?)',(cur.lastrowid,text))
    counts['updated' if prior else 'inserted']+=1
    counts.update({f'redaction_{k}':v for k,v in redactions.items()})


def source_stamp(path):
    file = path.stat()
    return [file.st_size, file.st_mtime_ns, file.st_ctime_ns, file.st_dev, file.st_ino]


def scan_source(db, rule, access, crash_after, *, periodic=False, reuse_unchanged=False):
    path=source_path(rule)
    stamp=source_stamp(path) if reuse_unchanged or rule['provider'] in ('dsh','antigravity','codex') else None
    if (reuse_unchanged or periodic) and stamp is not None:
        current=db.execute('''SELECT c.sha256,c.stats FROM checkpoint_states s JOIN checkpoints c
            ON c.binding=s.binding AND c.sha256=s.sha256 WHERE s.binding=?''',(rule['binding'],)).fetchone()
        if current and rule['sha256'] in (None,current['sha256']) and json.loads(current['stats']).get('source_stamp')==stamp:
            return dict(reused=True,stat_only=True,inserted=0,updated=0,new_conversations=0,sha256=current['sha256'])
    sha=fingerprint(path)
    require(rule['sha256'] in (None,sha),'SOURCE_CHANGED','来源 SHA-256 与固定授权不符')
    key=(rule['binding'],sha)
    with transaction(db):
        previous=db.execute('SELECT stats FROM checkpoints WHERE binding=? AND sha256=?',key).fetchone()
        if previous:
            if stamp is not None and source_stamp(path)==stamp:
                stats=json.loads(previous['stats'])
                if stats.get('source_stamp')!=stamp:
                    db.execute('UPDATE checkpoints SET stats=? WHERE binding=? AND sha256=?',
                               (encode(dict(stats,source_stamp=stamp)),*key))
            return {'reused':True,'inserted':0,'updated':0,'new_conversations':0,'sha256':sha}
        db.execute('INSERT OR IGNORE INTO bindings VALUES(?,?,?,?)', (rule['binding'],rule['provider'],rule['source_id'],rule['project_id']))
        counts=Counter(inserted=0,updated=0,unchanged=0,seen=0,conversations=0,new_conversations=0)
        for cid,title,_,rows in read_groups(rule):
            require(isinstance(cid,str) and 0<len(cid)<=512 and rule['conversation_id'] in (None,cid),
                    'SOURCE_FORMAT','会话标识不符合来源授权')
            if access.denied(rule,cid):
                continue
            title=clean(title)[0] if isinstance(title,str) else None
            counts['new_conversations']+=db.execute('INSERT OR IGNORE INTO conversations VALUES(?,?,?)',
                                                    (rule['binding'],cid,title)).rowcount
            db.execute('UPDATE conversations SET title=? WHERE binding=? AND conversation_id=? AND title IS NOT ?',
                       (title,rule['binding'],cid,title))
            counts['conversations']+=1
            seen_keys=set()
            for row in rows:
                require(row['key'] not in seen_keys,'SOURCE_FORMAT','同一快照中消息标识重复')
                seen_keys.add(row['key'])
                store_message(db,rule,cid,row,sha,counts,access)
                counts['seen']+=1
                if crash_after==counts['seen']:
                    os._exit(73)
        require(counts['seen']>0,'SOURCE_FORMAT','来源没有可导入的已授权消息')
        require(fingerprint(path)==sha and (stamp is None or source_stamp(path)==stamp),
                'SOURCE_CHANGED','扫描期间来源改变，已回滚')
        stats=dict(counts,source_stamp=stamp) if stamp is not None else counts
        db.execute('INSERT INTO checkpoints VALUES(?,?,?,?)',(*key,now(),encode(stats)))
        db.execute('''INSERT INTO checkpoint_states VALUES(?,?) ON CONFLICT(binding) DO UPDATE SET sha256=excluded.sha256''',key)
        return dict(counts,reused=False,sha256=sha)


class Service:
    def __init__(self,root:Path,config:Path,project:str|None=None,*,require_strict=False, cache_scan_grants=False):
        require(project is None or isinstance(project,str) and IDENTIFIER.fullmatch(project),
                'INVALID_ARGUMENT','项目作用域无效')
        self.vault=Vault(root)
        self.config=Path(config)
        self.project=project
        self.require_strict=require_strict
        # Authorization + workspace discovery is refreshed at each scan boundary.
        # Re-expanding every workspace once per evidence lookup makes a real
        # extraction window orders of magnitude slower without changing policy.
        self._access_cache=None
        self._access_reports=[]
        self._cache_scan_grants=cache_scan_grants
        require(not require_strict or project is not None,'ACCESS_DENIED','正式只读 MCP 需要固定项目范围')

    def call(self,name,args):
        validate_call(name,args)
        try:
            if name=='init':
                require(self.project is None,'ACCESS_DENIED','管理需要本地管理员入口')
                load_authorization(self.config)
                return self.vault.initialize()
            with self.vault.lock():
                start=time.perf_counter()
                if name in ('scan','refresh_source'):
                    self._access_cache=None
                if name in READ_QUERIES:
                    # Archive reads authorize against config + committed bindings. They never
                    # enumerate workspace transcripts just to read rows already in SQLite.
                    policy = self.vault.policy()
                    with self.vault.open() as db:
                        rules, metrics = load_archived_authorization(
                            self.config, db, require_strict=self.require_strict, cache_root=self.vault.root)
                    access = Access(rules, policy, self.project)
                elif name == 'get_service_health':
                    # Health probes verify config syntax + revocation ledger without enumerating
                    # all workspace discovery trees on every tool call.
                    _authorization_config(self.config, require_strict=self.require_strict)
                    access=Access([], self.vault.policy(), self.project)
                    metrics=False
                elif (name not in MEMORY_OPS and name != 'get_project_handoff'
                      or name == 'propose_memory' and any(k in args for k in ('source_provider', 'source_id', 'conversation_id'))):
                    access,metrics=self._access()
                else:
                    access=Access([], self.vault.policy(), self.project)
                    metrics=False
                try:
                    result=self._locked(name,args,access)
                except ServiceError as exc:
                    if metrics and (exc.code=='ACCESS_DENIED' or name in ('scan','search_messages')):
                        self._metric(name,start,denied=exc.code=='ACCESS_DENIED',failed=True)
                    raise
                if metrics and name in ('scan','refresh_source','search_messages'):
                    self._metric(name,start,scan=result if name!='search_messages' else None)
                return result
        except ServiceError:
            raise
        except BadZipFile as exc:
            raise ServiceError('BACKUP_INVALID','无法读取备份结构') from exc
        except sqlite3.Error as exc:
            raise ServiceError('DATABASE_ERROR','数据库操作失败，可运行 doctor 或对照备份') from exc
        except OSError as exc:
            raise ServiceError('IO_ERROR','本地文件不可读写或被占用') from exc
        except (ValueError,TypeError,KeyError,AttributeError) as exc:
            raise ServiceError('DATA_INVALID','服务状态或数据格式无效') from exc

    def _access(self):
        policy=self.vault.policy()
        if not self._cache_scan_grants:
            reports=[]
            rules,metrics=load_authorization(self.config,require_strict=self.require_strict,cache_root=self.vault.root,reports=reports)
            self._access_reports=reports
            return Access(rules,policy,self.project),metrics
        signature=digest(self.config.read_bytes())
        if self._access_cache is not None:
            cached,rules,metrics=self._access_cache
            if cached==signature:
                return Access(rules,policy,self.project),metrics
        reports=[]
        rules,metrics=load_authorization(self.config,require_strict=self.require_strict,cache_root=self.vault.root,reports=reports)
        self._access_reports=reports
        require(signature==digest(self.config.read_bytes()), 'CONFIG_INVALID', '授权配置在自动发现期间发生变动')
        self._access_cache=(signature,rules,metrics)
        return Access(rules,policy,self.project),metrics

    def _metric(self, name, start, *, scan=None, denied=False, failed=False):
        event={'at':now(),'event':'access_denied' if denied else name,
               'duration_ms':round((time.perf_counter()-start)*1000,3),
               'authorization_denials':int(denied),'failed':int(failed)}
        if scan is not None:
            event.update(new_conversations=sum(row.get('new_conversations',0) for row in scan['items']),
                         new_messages=sum(row.get('inserted',0) for row in scan['items']),
                         updated_messages=sum(row.get('updated',0) for row in scan['items']),
                         stat_only_sources=sum(bool(row.get('stat_only')) for row in scan['items']),
                         failed=scan['failed'])
        try:
            event['index_bytes']=self.vault.paths()[1].stat().st_size
            folder=self.vault.root/'logs'
            path=folder/'metrics.jsonl'
            require(folder.resolve()==folder and path.resolve()==path,'UNSAFE_PATH','统计路径重定向')
            folder.mkdir(exist_ok=True)
            if path.exists():
                from .vault import plain_file
                plain_file(path)
            with path.open('a',encoding='utf-8') as output:
                output.write(encode(event)+'\n')
        except (OSError,ServiceError):
            # Observability never changes authorization or the result of a committed scan.
            pass

    def _locked(self,name,args,access):
        if name in ('backup','restore','rebuild_index'):
            require(self.project is None,'ACCESS_DENIED','全库维护仅可在管理员入口执行')
        if name=='revoke':
            return self._revoke(access,self.vault.policy(),args)
        if name in ('scan','refresh_source'):
            summary=self._scan(access,args)
            if name=='refresh_source':
                require(summary['failed']==0,'SOURCE_UNAVAILABLE','增量刷新失败，原库保持一致，详情见 get_scan_status')
            return summary
        if name=='backup':
            return self.vault.backup(args['path'],self.vault.policy())
        if name=='restore':
            return self.vault.restore(args['path'],self.vault.policy())
        if name=='rebuild_index':
            return self.vault.rebuild_index()
        if name in ('doctor','get_service_health'):
            return self._health(access,name=='doctor')
        if name in MEMORY_OPS:
            memory_config = load_memory_store_config(self.config, require_strict=self.require_strict)
            if name == 'list_memories':
                return memory.list_memories(memory_config, access, args)
            if name == 'search_memories':
                return memory.search_memories(memory_config, access, args)
            if name == 'get_memory':
                return memory.get_memory(memory_config, access, args)
            return memory.propose_memory(self.vault.root, memory_config, access, args)
        with self.vault.open() as db:
            if name == 'get_project_handoff':
                memory_config = load_memory_store_config(self.config, require_strict=self.require_strict)
                return project_handoff.build_project_handoff(
                    config_path=self.config,
                    db=db,
                    access=access,
                    service_project=self.project,
                    memory_config=memory_config,
                    args=args,
                )
            if name in READ_QUERIES:
                return query.dispatch(name,db,access,args)
            if name=='list_sources':
                return {'items':[self._describe(r) for r in access.select(args.get('provider'))]}
            return self._status(db,access,args,include_health=name=='status')

    @staticmethod
    def _describe(rule):
        return {k:rule.get(k) for k in ('provider','source_id','project_id','conversation_id','permission_scope')}

    def _status(self,db,access,args,include_health=False):
        selection=query.projection(access,args)
        items=[]
        for binding,rule in selection.items():
            checkpoint=db.execute('''SELECT c.sha256,c.scanned_at,c.stats FROM checkpoint_states s
                  JOIN checkpoints c ON c.binding=s.binding AND c.sha256=s.sha256 WHERE s.binding=?''',(binding,)).fetchone()
            receipt=db.execute('SELECT status,stamped,attempts,error FROM scan_receipts WHERE binding=?',(binding,)).fetchone()
            partial=any(d['provider']==rule['provider'] and d['conversation_id'] is not None
                       and (d['source_id'] is None or d['source_id']==rule['source_id'])
                       and (d['project'] is None or d['project']==rule['project_id']) for d in access.denials)
            item=dict(self._describe(rule), checkpoint=dict(checkpoint) if checkpoint and not partial else None,
                      last_scan=dict(receipt) if receipt else None,partially_revoked=partial)
            if item['checkpoint']:
                item['checkpoint']['stats']=json.loads(item['checkpoint']['stats'])
                item['checkpoint']['stats'].pop('source_stamp',None)
            items.append(item)
        result=dict(items=items,schema_version=SCHEMA_VERSION)
        if include_health:
            disk={folder:path.stat().st_size for folder,path in zip(('normalized','index'),self.vault.paths())} if self.project is None else None
            result.update(disk_bytes=disk,
                          revocations_active=sum(d['project'] in (None,self.project) or self.project is None for d in access.denials),
                          health='degraded' if any((i['last_scan'] or {}).get('status')=='failed' for i in items) else 'ok')
        return result

    def _health(self,access,full):
        names=('normalized','index')
        checks={}
        with self.vault.open() as db:
            if full:
                self.vault.integrity(db)
                checks['integrity']='ok'
            db.execute('SELECT rowid FROM idx.text_search WHERE text_search MATCH ? LIMIT 1',('"环境体检"',)).fetchall()
            checks['fts5_trigram']='ok'
        result=dict(status='ok',version=__version__,schema_version=SCHEMA_VERSION,checks=checks,sqlite=sqlite3.sqlite_version,
                    configuration='ok',revocation_state='ok',
                    revocations_active=sum(d['project'] in (None,self.project) or self.project is None for d in access.denials),
                    revocation_revision=digest(encode(access.denials)),
                    transport='local_stdio_or_cli',
                    memory_store=memory.memory_health(load_memory_store_config(self.config)))
        if full:
            import sys
            result['python']=sys.version.split()[0]
            result['permissions']={name:os.access(self.vault.root/name,os.R_OK|os.W_OK) for name in (*names,'raw','hanlin-data')}
            result['sources']=[]
            for rule in access.select():
                try:
                    info=inspect_source(rule)
                    pin=rule['sha256']
                    row={k:info[k] for k in ('status','format','size','sha256') if k in info}
                    row['pin_matches']=info.get('sha256')==pin if pin else None
                except SOURCE_ERRORS:
                    row={'status':'unavailable'}
                result['sources'].append(dict(self._describe(rule),**row))
            if any(r['status']!='ok' or r.get('pin_matches') is False for r in result['sources']):
                result['status']='degraded'
        return result

    def _revoke(self,access,policy,args):
        provider,sid,cid=args['provider'],args.get('source_id'),args.get('conversation_id')
        require(sid or cid,'INVALID_ARGUMENT','需要 source_id 或 conversation_id')
        require(any(r['provider']==provider and (sid is None or sid==r['source_id'])
                    and (cid is None or r['conversation_id'] in (None,cid)) for r in access.rules),
                'ACCESS_DENIED','撤权范围不在当前配置')
        self.vault.add_denial(policy,dict(provider=provider,source_id=sid,conversation_id=cid,project=self.project))
        return dict(revoked=True,provider=provider,source_id=sid,conversation_id=cid,project_id=self.project)

    def scan_for_history_cleanup(self):
        with self.vault.lock():
            self._access_cache=None
            access, _ = self._access()
            return self._scan(access, {}, independent=True)

    def scan_for_preview(self):
        """Read-only business view over already verified checkpoints; no model route."""
        with self.vault.lock():
            start=time.perf_counter()
            self._access_cache=None
            config_sha256 = digest(self.config.read_bytes())
            access, metrics = self._access()
            require(config_sha256 == digest(self.config.read_bytes()), 'CONFIG_INVALID', '授权配置在扫描预估期间发生变动')
            self._preview_scope = (access, self._access_reports, config_sha256)
            result=self._scan(access, {}, independent=True, reuse_unchanged=True, defer_receipts=True)
            if metrics:
                self._metric('preview_scan',start,scan=result,failed=bool(result['failed']))
            return result

    def _scan(self,access,args,*,crash_after=-1,periodic=False,independent=False,reuse_unchanged=False,defer_receipts=False):
        rules=list(query.projection(access,args).values())
        if periodic:
            rules=[r for provider in ('dsh','antigravity','codex') for r in rules if r['provider']==provider]
        items=[]
        circuit=False
        receipts=[]
        attempts=(1,) if periodic else (1,2)
        with self.vault.open(readonly=False) as db:
            for rule in rules:
                item=self._describe(rule)
                if circuit:
                    items.append(dict(item,status='skipped_circuit_open',attempts=0))
                    continue
                for attempt in attempts:
                    try:
                        counts=scan_source(db,rule,access,crash_after,periodic=periodic,reuse_unchanged=reuse_unchanged)
                    except (ServiceError,*SOURCE_ERRORS) as exc:
                        code=exc.code if isinstance(exc,ServiceError) else 'SOURCE_UNAVAILABLE'
                        row=dict(item,status='failed',error=code,attempts=attempt)
                        if attempt!=attempts[-1]:
                            time.sleep(.1)
                            continue
                        circuit=not (periodic or independent)
                    else:
                        row=dict(item,**counts,status='ok',attempts=attempt)
                        raw=self.vault.root/'raw'
                        if raw.resolve()==raw and raw.is_dir():
                            receipt=raw/f"{rule['binding']}-{counts['sha256']}.json"
                            if not receipt.exists():
                                try:
                                    atomic_json(receipt,dict(item,sha256=counts['sha256'],managed=False))
                                except OSError:
                                    row['raw_receipt']='not_materialized'
                    break
                receipt=(rule['binding'],rule['provider'],rule['source_id'],rule['project_id'],
                         row['status'],now(),row['attempts'],row.get('error'))
                if defer_receipts:
                    receipts.append(receipt)
                else:
                    self._publish_receipts(db,[receipt])
                items.append(row)
            if receipts:
                self._publish_receipts(db,receipts)
        return dict(items=items,failed=sum(r['status']=='failed' for r in items),circuit_open=circuit)

    @staticmethod
    def _publish_receipts(db,receipts):
        with transaction(db):
            for binding,provider,source_id,project_id,status,stamped,attempts,error in receipts:
                db.execute('INSERT OR IGNORE INTO bindings VALUES(?,?,?,?)',(binding,provider,source_id,project_id))
                db.execute('''INSERT INTO scan_receipts VALUES(?,?,?,?,?) ON CONFLICT(binding) DO UPDATE SET
                         status=excluded.status,stamped=excluded.stamped,attempts=excluded.attempts,error=excluded.error''',
                           (binding,status,stamped,attempts,error))
