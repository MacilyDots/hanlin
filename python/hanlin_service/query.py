"""One authorization projection for every read surface."""

import json
import re

from .adapters import clean, fingerprint, read_groups
from .vault import digest, encode, require, ServiceError

DEFAULT_CONTENT_MAX_CHARS = 12000
DEFAULT_CONTENT_MAX_BYTES = 24000
MAX_CONTENT_LIMIT_CHARS = 24000
DEFAULT_PAGE_MAX_CHARS = 20000
DEFAULT_PAGE_MAX_BYTES = 36000
DEFAULT_PAGE_JSON_MAX_BYTES = 44000
MIN_RESPONSE_CHARS = 256
MAX_RESPONSE_CHARS = 48000
MAX_RESPONSE_BYTES_CAP = 60000

_PREVIEW_PROVIDER_LABELS = {
    'dsh': 'DSH',
    'antigravity': 'Antigravity',
    'codex': 'Codex',
    'chatgpt_official': 'ChatGPT',
    'chatgpt_incremental': 'ChatGPT',
}
_PREVIEW_SENSITIVE_FILE_RE = re.compile(
    r'(?:^|[\s"\'`(\\\/])(?:\.credentials(?:\.[A-Za-z0-9_-]+)?|\.env(?:\.[A-Za-z0-9_-]+)?)(?=$|[\s"\'`),;:!?\\\/])',
    re.IGNORECASE,
)
_PREVIEW_SENSITIVE_VALUE_RE = re.compile(
    r'(?:api[_-]?key|secret|password|passphrase|credential|private[_-]?key)\s*[:=：＝]\s*\S+'
    r'|(?:token|auth(?:orization)?)\s*[:=：＝]\s*(?:bearer\s+)?[A-Za-z0-9._~+/-]{12,}'
    r'|bearer\s+[A-Za-z0-9._~+/-]{12,}'
    r'|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----'
    r'|-----BEGIN [A-Z ]*PRIVATE KEY-----'
    r'|sk-[A-Za-z0-9_-]{16,}'
    r'|AKIA[0-9A-Z]{16}'
    r'|gh[pousr]_[A-Za-z0-9]{20,}'
    r'|xox[baprs]-[A-Za-z0-9-]{10,}'
    r'|(?:密码|密钥|凭据|令牌|口令|私钥)\s*[:=：＝]\s*\S+',
    re.IGNORECASE,
)
_PREVIEW_WHITESPACE_RE = re.compile(r'\s+')
_TITLE_NOISE_PREFIX_RE = re.compile(r'^(?:<USER_REQUEST>\s*|#+\s*|\[[^\]]{1,24}\]\s*)+')


def _safe(value):
    if isinstance(value,str):
        return clean(value)[0]
    if isinstance(value,list):
        return [_safe(x) for x in value]
    if isinstance(value,dict):
        return {clean(k)[0]:_safe(v) for k,v in value.items()}
    return value


def page(items,args):
    offset,limit=args.get('offset',0),args.get('limit',25)
    require(type(offset) is int and offset>=0 and type(limit) is int and 1<=limit<=500,
            'INVALID_ARGUMENT','offset 须非负且 limit 须为 1 至 500')
    return dict(total=len(items),offset=offset,limit=limit,items=items[offset:offset+limit])


def projection(access,args):
    rules=access.select(args.get('provider'),args.get('source_id'),args.get('conversation_id'))
    if not rules and any(k in args for k in ('provider','source_id','conversation_id')):
        raise ServiceError('ACCESS_DENIED','访问范围不存在或当前未授权')
    return {r['binding']:r for r in rules}


def where_bindings(rules,column='binding'):
    return f"{column} IN ({','.join('?' for _ in rules)})" if rules else '0'


def conversation(entry,rule,*,include_activity=False):
    result=dict(provider=rule['provider'],source_id=rule['source_id'],project_id=rule['project_id'],
                conversation_id=entry['conversation_id'],title=entry['title'],
                permission_scope=rule['permission_scope'])
    if include_activity:
        result.update(
            last_active_at=entry['last_active_at'],
            total_messages=int(entry['total_messages'] or 0),
            latest_seq=int(entry['latest_seq']) if entry['latest_seq'] is not None else 0,
            latest_main_seq=int(entry['latest_main_seq']) if entry['latest_main_seq'] is not None else 0,
        )
    return _safe(result)


def message(row,rule,include_content=True):
    ref=json.loads(row['source_reference'])
    result={k:row[k] for k in ('conversation_id','node_key','message_id','parent_key','parent_message_id','role',
                             'timestamp','changed','seq','main_seq','kind','content_hash','revision')}
    result.update(provider=rule['provider'],source_id=rule['source_id'],project_id=rule['project_id'],
                  message_uid=digest(encode([row['binding'],row['conversation_id'],row['node_key']])),
                  raw_role=ref.get('raw_role'),source_reference=ref,redactions=json.loads(row['redactions']),
                  sender=row['role'],content_author=None,decision_maker=None,effective_time=None,
                  extraction_eligible=row['role'] in ('human','assistant') and row['content'] is not None)
    if include_content:
        result['content']=None if row['role']=='system' else row['content']
    return _safe(result)


def locate(db, access, args):
    cid=args['conversation_id']
    rules=projection(access,args)
    entries=db.execute(f'SELECT * FROM conversations WHERE {where_bindings(rules)} AND conversation_id=?',(*rules,cid)).fetchall()
    require(entries,'ACCESS_DENIED','会话不存在或当前未授权')
    require(len(entries)==1,'AMBIGUOUS','多个授权来源含同一会话，需指定 source_id')
    entry=entries[0]
    return entry,rules[entry['binding']]


def _parse_content_slice_args(args, *, include_page_budget=False):
    content_offset = args.get('content_offset', 0)
    content_limit = args.get('content_limit', DEFAULT_CONTENT_MAX_CHARS)
    require(
        type(content_offset) is int and content_offset >= 0,
        'INVALID_ARGUMENT',
        'content_offset 必须是非负整数',
    )
    require(
        type(content_limit) is int and 1 <= content_limit <= MAX_CONTENT_LIMIT_CHARS,
        'INVALID_ARGUMENT',
        f'content_limit 须为 1 至 {MAX_CONTENT_LIMIT_CHARS} 的整数',
    )
    if not include_page_budget:
        return content_offset, content_limit
    max_response_chars = args.get('max_response_chars', DEFAULT_PAGE_MAX_CHARS)
    require(
        type(max_response_chars) is int and MIN_RESPONSE_CHARS <= max_response_chars <= MAX_RESPONSE_CHARS,
        'INVALID_ARGUMENT',
        f'max_response_chars 须为 {MIN_RESPONSE_CHARS} 至 {MAX_RESPONSE_CHARS} 的整数',
    )
    return content_offset, content_limit, max_response_chars


def _effective_content_byte_cap(char_limit):
    if char_limit <= DEFAULT_CONTENT_MAX_CHARS:
        return min(DEFAULT_CONTENT_MAX_BYTES, max(char_limit * 3, 256))
    return min(MAX_RESPONSE_CHARS, max(DEFAULT_CONTENT_MAX_BYTES, char_limit * 2))


def _effective_page_byte_caps(max_response_chars):
    if max_response_chars <= DEFAULT_PAGE_MAX_CHARS:
        content_bytes = min(DEFAULT_PAGE_MAX_BYTES, max(max_response_chars * 3, 512))
        json_bytes = min(DEFAULT_PAGE_JSON_MAX_BYTES, content_bytes + 8000)
    else:
        content_bytes = min(MAX_RESPONSE_CHARS, max(DEFAULT_PAGE_MAX_BYTES, max_response_chars * 2))
        json_bytes = min(MAX_RESPONSE_BYTES_CAP, content_bytes + 8000)
    return content_bytes, json_bytes


def slice_bounded_text(text, *, offset=0, max_chars=DEFAULT_CONTENT_MAX_CHARS, max_bytes=None):
    """Return a deterministic verbatim slice bounded by both char and UTF-8 byte caps."""
    total_chars = len(text)
    require(
        offset <= total_chars,
        'INVALID_ARGUMENT',
        f'content_offset ({offset}) 超出原文总长度 ({total_chars})',
    )
    content_sha256 = digest(text)
    byte_cap = _effective_content_byte_cap(max_chars) if max_bytes is None else max_bytes
    end = min(total_chars, offset + max_chars)
    if end > offset and len(text[offset:end].encode('utf-8')) > byte_cap:
        low = offset + 1
        high = end
        best = offset + 1
        while low <= high:
            mid = (low + high) // 2
            if len(text[offset:mid].encode('utf-8')) <= byte_cap:
                best = mid
                low = mid + 1
            else:
                high = mid - 1
        end = best
    chunk = text[offset:end]
    truncated = end < total_chars
    return {
        'content': chunk,
        'truncated': truncated,
        'is_partial': offset > 0 or truncated,
        'content_sha256': content_sha256,
        'content_offset': offset,
        'content_returned_chars': len(chunk),
        'content_total_chars': total_chars,
        'next_content_offset': end if truncated else None,
    }


def _apply_content_slice(item, sliced):
    if sliced['is_partial']:
        item['content'] = sliced['content']
        item['truncated'] = sliced['truncated']
        item['content_sha256'] = sliced['content_sha256']
        item['content_offset'] = sliced['content_offset']
        item['content_returned_chars'] = sliced['content_returned_chars']
        item['content_total_chars'] = sliced['content_total_chars']
        item['next_content_offset'] = sliced['next_content_offset']
    return item


def _bounded_messages_page(rows, rule, args):
    offset, limit = args.get('offset', 0), args.get('limit', 500)
    require(
        type(offset) is int and offset >= 0 and type(limit) is int and 1 <= limit <= 500,
        'INVALID_ARGUMENT',
        'offset 须非负且 limit 须为 1 至 500',
    )
    content_offset, content_limit, max_response_chars = _parse_content_slice_args(
        args, include_page_budget=True
    )
    single_byte_cap = _effective_content_byte_cap(content_limit)
    page_content_byte_cap, page_json_byte_cap = _effective_page_byte_caps(max_response_chars)

    all_rows = list(rows)
    total = len(all_rows)
    window_rows = all_rows[offset : offset + limit]

    emitted = []
    used_content_chars = 0
    used_content_bytes = 0
    used_json_bytes = 0
    page_truncated = False
    next_offset = None
    single_sliced = None

    for row in window_rows:
        msg = message(row, rule)
        raw_content = msg.get('content')
        if isinstance(raw_content, str):
            raw_chars = len(raw_content)
            raw_bytes = len(raw_content.encode('utf-8'))
            rem_chars = max_response_chars - used_content_chars
            rem_bytes = page_content_byte_cap - used_content_bytes

            if emitted and (
                raw_chars > rem_chars
                or raw_bytes > rem_bytes
                or raw_chars > content_limit
                or raw_bytes > single_byte_cap
            ):
                page_truncated = True
                next_offset = offset + len(emitted)
                break

            eff_chars = min(content_limit, max_response_chars)
            eff_bytes = min(single_byte_cap, page_content_byte_cap)
            sliced = slice_bounded_text(
                raw_content,
                offset=content_offset,
                max_chars=eff_chars,
                max_bytes=eff_bytes,
            )
            _apply_content_slice(msg, sliced)
            item_json_bytes = len(encode(msg).encode('utf-8'))
            if emitted and used_json_bytes + item_json_bytes > page_json_byte_cap:
                page_truncated = True
                next_offset = offset + len(emitted)
                break

            emitted.append(msg)
            used_content_chars += len(msg['content'])
            used_content_bytes += len(msg['content'].encode('utf-8'))
            used_json_bytes += item_json_bytes

            if sliced['is_partial']:
                single_sliced = sliced
                if len(window_rows) > 1:
                    next_offset = offset + len(emitted)
                    if sliced['truncated'] or limit > 1:
                        page_truncated = True
                elif sliced['truncated'] and offset + len(emitted) < total:
                    next_offset = offset + len(emitted)
                break
        else:
            if content_offset > 0 and not emitted:
                raise ServiceError('INVALID_ARGUMENT', '空正文不支持非零 content_offset')
            item_json_bytes = len(encode(msg).encode('utf-8'))
            if emitted and used_json_bytes + item_json_bytes > page_json_byte_cap:
                page_truncated = True
                next_offset = offset + len(emitted)
                break
            emitted.append(msg)
            used_json_bytes += item_json_bytes

    content_truncated = bool(single_sliced and single_sliced['truncated'])
    truncated = bool(page_truncated or content_truncated)
    result = {
        'total': total,
        'offset': offset,
        'limit': limit,
        'returned': len(emitted),
        'truncated': truncated,
        'items': emitted,
    }
    if single_sliced is not None:
        result['content_sha256'] = single_sliced['content_sha256']
        result['content_offset'] = single_sliced['content_offset']
        result['content_returned_chars'] = single_sliced['content_returned_chars']
        result['content_total_chars'] = single_sliced['content_total_chars']
        result['next_content_offset'] = single_sliced['next_content_offset']
    if next_offset is not None:
        result['next_offset'] = next_offset
    if content_truncated:
        continuation = {
            'mode': 'content_chunk',
            'node_key': emitted[0]['node_key'],
            'offset': offset,
            'limit': 1,
            'content_offset': single_sliced['next_content_offset'],
            'content_limit': min(content_limit, max_response_chars),
        }
        if next_offset is not None:
            continuation['next_message_offset'] = next_offset
        result['continuation'] = continuation
    elif page_truncated and next_offset is not None:
        result['continuation'] = {
            'mode': 'message_page',
            'offset': next_offset,
            'limit': limit,
        }
    return result


def dispatch(name,db,access,args):
    if name=='list_conversations':
        rules=projection(access,args)
        sort_mode=args.get('sort','id')
        require(sort_mode in ('id','recent'),'INVALID_ARGUMENT','sort 仅支持 id 或 recent')
        if sort_mode=='recent':
            rows=db.execute(
                f'''SELECT c.binding, c.conversation_id, c.title,
                           MAX(r.timestamp) AS last_active_at,
                           COUNT(r.id) AS total_messages,
                           MAX(r.seq) AS latest_seq,
                           MAX(r.main_seq) AS latest_main_seq
                    FROM conversations c
                    LEFT JOIN revisions r
                      ON r.binding = c.binding
                     AND r.conversation_id = c.conversation_id
                     AND r.is_head = 1
                    WHERE {where_bindings(rules,'c.binding')}
                    GROUP BY c.binding, c.conversation_id, c.title
                    ORDER BY COALESCE(MAX(r.timestamp), '') DESC, c.conversation_id DESC, c.binding''',
                tuple(rules),
            )
            return page([conversation(r,rules[r['binding']],include_activity=True) for r in rows
                         if not access.denied(rules[r['binding']],r['conversation_id'])],args)
        rows=db.execute(f'SELECT * FROM conversations WHERE {where_bindings(rules)} ORDER BY conversation_id,binding',tuple(rules))
        return page([conversation(r,rules[r['binding']]) for r in rows
                     if not access.denied(rules[r['binding']],r['conversation_id'])],args)
    if name=='search_messages':
        return search(db,access,args)
    entry,rule=locate(db,access,args)
    if name=='get_conversation':
        return conversation(entry,rule)
    ids=(entry['binding'],entry['conversation_id'])
    version=args.get('revision')
    require(version is None or type(version) is int and version>=1,'INVALID_ARGUMENT','revision 必须是正整数')
    condition='is_head=1' if version is None else 'revision=?'
    values=() if version is None else (version,)
    if name=='get_messages':
        low,high,track=args.get('start',1),args.get('end',1000),args.get('track','all')
        require(type(low) is int and type(high) is int and 1<=low<=high and high-low<5000 and track in ('all','main'),
                'INVALID_ARGUMENT','范围从 1 起且单次最多 5000 个位置')
        col='seq' if track=='all' else 'main_seq'
        rows=db.execute(f'''SELECT * FROM revisions WHERE binding=? AND conversation_id=? AND {condition}
                         AND {col} BETWEEN ? AND ? ORDER BY {col},node_key''',(*ids,*values,low,high))
        result=_bounded_messages_page(rows,rule,args)
        result['last_eligible_main_seq']=db.execute('''SELECT max(main_seq) FROM revisions
            WHERE binding=? AND conversation_id=? AND is_head=1 AND role IN ('human','assistant')
            AND length(content)>0''',ids).fetchone()[0]
        return result
    row=db.execute(f'''SELECT * FROM revisions WHERE binding=? AND conversation_id=? AND node_key=? AND {condition}''',
                   (*ids,args['node_key'],*values)).fetchone()
    require(row is not None,'NOT_FOUND','节点或修订不存在')
    return trace(row,rule,args)


def _sanitize_preview_text(text):
    if not isinstance(text, str) or not text:
        return ''
    cleaned, _ = clean(text)
    cleaned = _PREVIEW_SENSITIVE_VALUE_RE.sub('[已脱敏/凭据]', cleaned)
    cleaned = _PREVIEW_SENSITIVE_FILE_RE.sub(' [已脱敏/敏感文件]', cleaned)
    return cleaned


def _extract_snippet(content, term):
    safe = _sanitize_preview_text(content)
    if not safe:
        return ''
    pos = safe.find(term)
    if pos < 0:
        pos = safe.lower().find(term.lower())
    if pos >= 0:
        start = max(0, pos - 40)
        end = min(len(safe), pos + len(term) + 100)
        piece = safe[start:end]
        prefix = '…' if start > 0 else ''
        suffix = '…' if end < len(safe) else ''
    else:
        piece = safe[:140]
        prefix = ''
        suffix = '…' if len(safe) > 140 else ''
    compact = _PREVIEW_WHITESPACE_RE.sub(' ', piece).strip()
    if not compact:
        return ''
    out = f'{prefix}{compact}{suffix}'
    if len(out) > 160:
        out = out[:159].rstrip() + '…'
    return _safe(out)


def _clean_title_candidate(text, max_len=48):
    safe = _sanitize_preview_text(text)
    if not safe:
        return ''
    compact = _PREVIEW_WHITESPACE_RE.sub(' ', safe).strip()
    compact = _TITLE_NOISE_PREFIX_RE.sub('', compact).strip()
    if not compact:
        return ''
    return _safe(compact if len(compact) <= max_len else compact[: max_len - 1].rstrip() + '…')


def _resolve_conversation_title(db, binding, cid, provider, cache):
    key = (binding, cid)
    if key in cache:
        return cache[key]
    conv = db.execute(
        'SELECT title FROM conversations WHERE binding=? AND conversation_id=?',
        (binding, cid),
    ).fetchone()
    title = _clean_title_candidate(conv['title'], 48) if conv and conv['title'] else ''
    if not title:
        rows = db.execute(
            '''SELECT content FROM revisions
               WHERE binding=? AND conversation_id=? AND is_head=1 AND role='human'
                 AND content IS NOT NULL AND length(trim(content))>0
               ORDER BY seq ASC LIMIT 3''',
            (binding, cid),
        ).fetchall()
        for row in rows:
            title = _clean_title_candidate(row['content'], 48)
            if title:
                break
    if not title:
        label = _PREVIEW_PROVIDER_LABELS.get(provider, provider)
        title = f'{label} 历史对话'
    cache[key] = title
    return title


def _search_preview(db, access, rules, args, term, offset, limit):
    target_need = offset + limit + 1
    seen_convs = set()
    picked = []

    def collect(rows):
        for r in rows:
            rule = rules[r['binding']]
            cid = r['conversation_id']
            if access.denied(rule, cid):
                continue
            conv_key = (r['binding'], cid)
            if conv_key in seen_convs:
                continue
            seen_convs.add(conv_key)
            picked.append(r)
            if len(picked) >= target_need:
                return True
        return False

    base_clauses = [where_bindings(rules, 'r.binding'), 'r.is_head=1']
    base_params = [*rules]
    if 'conversation_id' in args:
        base_clauses.append('r.conversation_id=?')
        base_params.append(args['conversation_id'])

    if len(term) >= 3:
        clauses = [*base_clauses, "r.role IN ('human','assistant')", 'instr(r.content,?)>0', 'text_search MATCH ?']
        params = [*base_params, term, '"' + term.replace('"', '""') + '"']
        fetch_limit = min(max(target_need * 8, 64), 1000)
        rows = db.execute(
            f'''SELECT r.* FROM revisions r JOIN idx.text_search ON r.id=text_search.rowid
                WHERE {' AND '.join(clauses)}
                ORDER BY r.timestamp DESC, r.id DESC LIMIT ?''',
            (*params, fetch_limit),
        ).fetchall()
        collect(rows)
    else:
        # <3 字符不走 trigram FTS5：按主键 id DESC 倒序流式扫描，不触发全表 ORDER BY 排序，
        # 凑齐 target_need 个去重会话即刻 early-stop，将 2 字中文查询压至 <150ms。
        cid_filter = args.get('conversation_id')
        sql = (
            "SELECT r.* FROM revisions r WHERE r.is_head=1 AND r.role='human' "
            + ("AND r.conversation_id=? " if cid_filter is not None else "")
            + "AND instr(r.content,?)>0 ORDER BY r.id DESC"
        )
        params = (cid_filter, term) if cid_filter is not None else (term,)
        cur = db.execute(sql, params)
        try:
            for r in cur:
                rule = rules.get(r['binding'])
                if rule is None:
                    continue
                cid = r['conversation_id']
                if access.denied(rule, cid):
                    continue
                conv_key = (r['binding'], cid)
                if conv_key in seen_convs:
                    continue
                seen_convs.add(conv_key)
                picked.append(r)
                if len(picked) >= target_need:
                    break
        finally:
            cur.close()
        if len(picked) < target_need:
            # 仅在 human 命中不足时，倒序扫描最近 6000 条 assistant 行补齐
            asst_sql = (
                "SELECT r.* FROM ("
                "SELECT * FROM revisions WHERE is_head=1 AND role='assistant' "
                + ("AND conversation_id=? " if cid_filter is not None else "")
                + "ORDER BY id DESC LIMIT 6000"
                ") r WHERE instr(r.content,?)>0 ORDER BY r.id DESC"
            )
            asst_params = (cid_filter, term) if cid_filter is not None else (term,)
            asst_cur = db.execute(asst_sql, asst_params)
            try:
                for r in asst_cur:
                    rule = rules.get(r['binding'])
                    if rule is None:
                        continue
                    cid = r['conversation_id']
                    if access.denied(rule, cid):
                        continue
                    conv_key = (r['binding'], cid)
                    if conv_key in seen_convs:
                        continue
                    seen_convs.add(conv_key)
                    picked.append(r)
                    if len(picked) >= target_need:
                        break
            finally:
                asst_cur.close()
        picked.sort(key=lambda r: (r['timestamp'] or '', r['id']), reverse=True)

    has_more = len(picked) > offset + limit
    page_rows = picked[offset:offset + limit]
    title_cache = {}
    items = []
    for r in page_rows:
        rule = rules[r['binding']]
        item = message(r, rule, False)
        item['snippet'] = _extract_snippet(r['content'], term)
        item['conversation_title'] = _resolve_conversation_title(
            db, r['binding'], r['conversation_id'], rule['provider'], title_cache
        )
        item['provider_label'] = _PREVIEW_PROVIDER_LABELS.get(rule['provider'], rule['provider'])
        items.append(item)
    return dict(
        total=offset + len(items) + (1 if has_more else 0),
        has_more=has_more,
        offset=offset,
        limit=limit,
        items=items,
    )


def search(db,access,args):
    rules={binding:rule for binding,rule in projection(access,args).items() if not rule['evidence_only']}
    require(args.get('provider')!='dot' or rules or not any(r['evidence_only'] for r in access.rules),
            'ACCESS_DENIED','隔离的 Dot 会话仅支持定向回读')
    term=args['query']
    require(isinstance(term,str) and 1<=len(term)<=500 and '\0' not in term,'INVALID_ARGUMENT','query 需要 1 至 500 个字符')
    offset,limit=args.get('offset',0),args.get('limit',25)
    require(type(offset) is int and offset>=0 and type(limit) is int and 1<=limit<=500,
            'INVALID_ARGUMENT','offset 须非负且 limit 须为 1 至 500')
    include_preview=args.get('include_preview',False)
    require(type(include_preview) is bool,'INVALID_ARGUMENT','include_preview 必须是布尔值')
    if include_preview:
        return _search_preview(db,access,rules,args,term,offset,limit)
    joins, clauses='', [where_bindings(rules,'r.binding'),"r.is_head=1","r.role!='system'",'instr(r.content,?)>0']
    params=[*rules,term]
    if len(term)>=3:
        joins='JOIN idx.text_search ON r.id=text_search.rowid'
        clauses.append('text_search MATCH ?')
        params.append('"'+term.replace('"','""')+'"')
    if 'conversation_id' in args:
        clauses.append('r.conversation_id=?')
        params.append(args['conversation_id'])
    # access.select has already removed source-wide denials. Only a conversation-specific
    # denial on a rule without a pinned conversation still needs row-level filtering.
    row_denials=any(rule.get('conversation_id') is None and d['conversation_id'] is not None
                    and d['provider']==rule['provider']
                    and (d['project'] is None or d['project']==rule['project_id'])
                    and (d['source_id'] is None or d['source_id']==rule['source_id'])
                    for rule in rules.values() for d in access.denials)
    if not row_denials:
        where=' AND '.join(clauses)
        total=db.execute(f"SELECT COUNT(*) FROM revisions r {joins} WHERE {where}",params).fetchone()[0]
        rows=db.execute(f'''SELECT r.* FROM revisions r {joins} WHERE {where}
                            ORDER BY r.timestamp DESC,r.id LIMIT ? OFFSET ?''',(*params,limit,offset)).fetchall()
        return dict(total=total,offset=offset,limit=limit,
                    items=[message(r,rules[r['binding']],False) for r in rows])
    rows=db.execute(f"SELECT r.* FROM revisions r {joins} WHERE {' AND '.join(clauses)} ORDER BY r.timestamp DESC,r.id",params)
    # Count every authorized hit, but only load and sanitize the requested page.
    allowed=[r for r in rows if not access.denied(rules[r['binding']],r['conversation_id'])]
    return dict(total=len(allowed),offset=offset,limit=limit,
                items=[message(r,rules[r['binding']],False) for r in allowed[offset:offset+limit]])


def trace(row,rule,args=None):
    ref=json.loads(row['source_reference'])
    require(row['role']!='system','ACCESS_DENIED','宿主注入仅可查看时间线元数据')
    content_offset, content_limit = _parse_content_slice_args(args or {})
    from .adapters import source_path
    try:
        path=source_path(rule)
        # A mutable file can drift while still retaining a verifiable anchored record.
        before=fingerprint(path)
        require(rule['sha256'] in (None,before),'SOURCE_CHANGED','原档已不匹配固定授权 SHA-256')
        for cid,_,_,items in read_groups(dict(rule,conversation_id=row['conversation_id'])):
            if cid!=row['conversation_id']:
                continue
            for item in items:
                if item['key']!=row['node_key']:
                    continue
                current=item['content']
                same=(digest(current) if current is not None else None)==row['original_hash']
                require(same and (clean(current)[0] if current is not None else None)==row['content']
                        and fingerprint(path)==before,'EVIDENCE_CHANGED','当前原档无法逐字验证该修订')
                msg=message(row,rule)
                raw_content=msg.get('content')
                result=dict(
                    original_text_verified=True,
                    whole_source_digest_matches=ref['sha256']==before,
                    message=msg,
                    current_locator=_safe(item['ref']),
                    truncated=False,
                    content_sha256=None,
                )
                if isinstance(raw_content,str):
                    sliced=slice_bounded_text(raw_content,offset=content_offset,max_chars=content_limit)
                    _apply_content_slice(msg,sliced)
                    result['truncated']=sliced['truncated']
                    result['content_sha256']=sliced['content_sha256']
                    if sliced['is_partial']:
                        result['content_offset']=sliced['content_offset']
                        result['content_returned_chars']=sliced['content_returned_chars']
                        result['content_total_chars']=sliced['content_total_chars']
                        result['next_content_offset']=sliced['next_content_offset']
                        result['continuation']=(
                            {'content_offset':sliced['next_content_offset'],'content_limit':content_limit}
                            if sliced['truncated']
                            else None
                        )
                elif content_offset>0:
                    raise ServiceError('INVALID_ARGUMENT','空正文不支持非零 content_offset')
                return result
    except ServiceError:
        raise
    except (OSError,ValueError,KeyError,TypeError,UnicodeError,IndexError) as exc:
        raise ServiceError('SOURCE_UNAVAILABLE','当前原档无法读取或格式已变化') from exc
    raise ServiceError('EVIDENCE_CHANGED','当前原档无对应节点')
