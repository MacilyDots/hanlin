"""Windows local archive scanner. The lookup entry opens both databases read-only."""
import argparse
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import sys

from sources import PROVIDERS, ROLES, ROOT, clean, digest, encode, fingerprint, read_groups


DEFAULT = ROOT / 'authorization.json'
SCHEMA = '''
CREATE TABLE IF NOT EXISTS completed(provider TEXT, source_id TEXT, sha256 TEXT, path TEXT NOT NULL,
    scanned_at TEXT NOT NULL, stats TEXT NOT NULL, PRIMARY KEY(provider,source_id,sha256));
CREATE TABLE IF NOT EXISTS conversations(provider TEXT, conversation_id TEXT, title TEXT, project_id TEXT,
    account_scope TEXT, agent_id TEXT, permission_scope TEXT NOT NULL, PRIMARY KEY(provider,conversation_id));
CREATE TABLE IF NOT EXISTS revisions(id INTEGER PRIMARY KEY, provider TEXT NOT NULL, conversation_id TEXT NOT NULL,
    source_id TEXT NOT NULL, node_key TEXT NOT NULL, message_id TEXT, parent_key TEXT, parent_message_id TEXT,
    role TEXT, timestamp TEXT, changed TEXT, seq INTEGER NOT NULL, main_seq INTEGER, kind TEXT, content TEXT,
    content_hash TEXT, source_reference TEXT NOT NULL, original_hash TEXT, signature TEXT NOT NULL,
    revision INTEGER NOT NULL, is_head INTEGER NOT NULL, redactions TEXT NOT NULL,
    UNIQUE(provider,conversation_id,node_key,revision), FOREIGN KEY(provider,conversation_id) REFERENCES conversations);
CREATE UNIQUE INDEX IF NOT EXISTS heads ON revisions(provider,conversation_id,node_key) WHERE is_head=1;
CREATE INDEX IF NOT EXISTS ranges ON revisions(provider,conversation_id,seq,main_seq) WHERE is_head=1;
CREATE VIRTUAL TABLE IF NOT EXISTS idx.text_search USING fts5(content,tokenize='trigram');
'''


def now():
    return datetime.now(timezone.utc).isoformat()


def save(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.new')
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(path)


def area(value):
    path = (value or ROOT).resolve()
    if path != ROOT and not path.is_relative_to(ROOT / '_tmp'):
        raise ValueError('数据目录必须是 SCAN-02 根目录或其 _tmp 内的实测目录')
    return path


def settings(path):
    config = json.loads(path.read_bytes())
    rules = config['sources']
    ids = set()
    for row in rules:
        source = Path(row['path'])
        key = (row['provider'], row['source_id'])
        if not source.is_absolute() or key in ids or row['provider'] not in PROVIDERS:
            raise ValueError('来源授权无效或重复')
        if row['provider'] in ('dot', 'dsh', 'antigravity') and not row.get('conversation_id'):
            raise ValueError('该 provider 需要会话级白名单')
        if row.get('permission_scope') not in ('local', 'local_audit'):
            raise ValueError('来源授权仅接受本地范围，外发授权独立绑定窗口哈希')
        ids.add(key)
    return rules


def open_db(root, readonly=True):
    normal = root / 'normalized' / 'archive.sqlite3'
    index = root / 'index' / 'search.sqlite3'
    if not readonly:
        normal.parent.mkdir(parents=True, exist_ok=True)
        index.parent.mkdir(parents=True, exist_ok=True)
    mode = 'ro' if readonly else 'rwc'
    db = sqlite3.connect(normal.as_uri() + '?mode=' + mode, uri=True, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute('ATTACH DATABASE ? AS idx', (index.as_uri() + '?mode=' + mode,))
    db.execute('PRAGMA foreign_keys=ON')
    if readonly:
        db.execute('PRAGMA query_only=ON')
    else:
        db.execute('PRAGMA main.journal_mode=DELETE')
        db.execute('PRAGMA idx.journal_mode=DELETE')
        db.executescript(SCHEMA)
    return db


def canonical_path(rule):
    raw = Path(rule['path'])
    real = raw.resolve(strict=True)
    if real != raw or not real.is_file():
        raise ValueError('白名单路径重定向或不是文件')
    lower = [p.lower() for p in real.parts]
    if rule['provider'] == 'dsh' and not (real.name in ('session.v4.jsonl.zstd', 'session.v4.jsonl') and real.parent.name == rule['conversation_id']):
        raise ValueError('DSH 路径与白名单会话不匹配')
    if rule['provider'] == 'antigravity' and not (real.name in ('transcript.jsonl','transcript_full.jsonl') and real.parents[2].name == rule['conversation_id']):
        raise ValueError('Antigravity 路径与白名单会话不匹配')
    if any('cookie' in piece or piece in ('login data', 'network', 'credentials', 'payments', 'web data') for piece in lower):
        raise ValueError('来源位于排除的敏感数据路径')
    return real


def update_row(db, provider, rule, cid, row, sha, counts):
    content = row['content']
    if row['role'] not in ROLES:
        raise ValueError('统一角色无效')
    text, hits = clean(content) if content is not None else (None, {})
    counts.update({f'redaction_{name}': n for name, n in hits.items()})
    content_hash = digest(text) if text is not None else None
    original_hash = digest(content) if content is not None else None
    signature = digest(encode([row[field] for field in ('message_id', 'parent_key', 'parent_message_id', 'role', 'timestamp', 'changed', 'kind')] + [original_hash]))
    reference = {**row['ref'], 'provider': provider, 'source_id': rule['source_id'], 'sha256': sha,
                 'attribution':dict(sender=row['role'],content_author=None,decision_maker=None,effective_time=None)}
    existing = db.execute('SELECT * FROM revisions WHERE provider=? AND conversation_id=? AND node_key=? AND is_head=1',
                          (provider, cid, row['key'])).fetchone()
    baseline = None
    if existing is None and provider == 'chatgpt_incremental':
        baseline = db.execute("SELECT * FROM revisions WHERE provider='chatgpt_official' AND conversation_id=? AND node_key=? AND is_head=1", (cid, row['key'])).fetchone()
    previous = existing or baseline
    if previous is not None and previous['signature'] == signature:
        counts['unchanged'] += 1
        if existing is not None and existing['main_seq'] != row['main_seq'] and row['main_seq'] is not None:
            db.execute('UPDATE revisions SET main_seq=? WHERE id=?', (row['main_seq'], existing['id']))
        return
    if existing is not None:
        db.execute('UPDATE revisions SET is_head=0 WHERE id=?', (existing['id'],))
        db.execute('DELETE FROM idx.text_search WHERE rowid=?', (existing['id'],))
    counts['updated' if previous is not None else 'inserted'] += 1
    rev = 1 if previous is None else previous['revision'] + 1
    cur = db.execute('''INSERT INTO revisions(provider,conversation_id,source_id,node_key,message_id,parent_key,
              parent_message_id,role,timestamp,changed,seq,main_seq,kind,content,content_hash,source_reference,
              original_hash,signature,revision,is_head,redactions) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)''',
                     (provider,cid,rule['source_id'],row['key'],row['message_id'],row['parent_key'],row['parent_message_id'],
                      row['role'],row['timestamp'],row['changed'],row['seq'],row['main_seq'],row['kind'],text,content_hash,
                      encode(reference),original_hash,signature,rev,encode(hits)))
    if text and row['role']!='system':
        db.execute('INSERT INTO idx.text_search(rowid,content) VALUES (?,?)', (cur.lastrowid, text))


def scan(root, rules, crash_after=0):
    summary = []
    with closing(open_db(root, False)) as db:
        for rule in rules:
            provider = rule['provider']
            path = canonical_path(rule)
            sha = fingerprint(path)
            if rule.get('sha256') and sha != rule['sha256']:
                raise ValueError('固定来源 SHA-256 不符')
            with db:
                db.execute('BEGIN IMMEDIATE')
                key = (provider, rule['source_id'], sha)
                already = db.execute('SELECT 1 FROM completed WHERE provider=? AND source_id=? AND sha256=?', key).fetchone()
                if already:
                    summary.append(dict(provider=provider, source_id=rule['source_id'], reused=True, inserted=0,updated=0))
                    continue
                counts = Counter()
                n = 0
                for cid, title, project, rows in read_groups(rule):
                    existed = db.execute('SELECT 1 FROM conversations WHERE conversation_id=? AND provider IN (?,?)',
                                         (cid, provider, 'chatgpt_official' if provider == 'chatgpt_incremental' else provider)).fetchone()
                    counts['continued_conversations' if existed else 'new_conversations'] += 1
                    title = clean(title)[0] if isinstance(title, str) else None
                    db.execute('''INSERT INTO conversations VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider,conversation_id)
                                  DO UPDATE SET title=coalesce(excluded.title,title),project_id=coalesce(excluded.project_id,project_id)''',
                               (provider,cid,title,project if isinstance(project,str) else None,rule.get('account_scope'),
                                rule.get('agent_id'),rule['permission_scope']))
                    for row in rows:
                        n += 1
                        update_row(db, provider, rule, cid, row, sha, counts)
                        if crash_after and n == crash_after:
                            os._exit(73)
                if n == 0:
                    raise ValueError('没有可导入的合法消息或结构节点')
                if fingerprint(path) != sha:
                    raise ValueError('扫描时来源发生变化，事务回滚，可重新扫描')
                ledger = root / 'raw' / f'{provider}-{sha}.json'
                if not ledger.exists():
                    save(ledger, {'sha256': sha, 'path': str(path), 'bytes': path.stat().st_size,
                                  'source_format': path.suffix, 'retention': 'readonly_original_reference'})
                db.execute('INSERT INTO completed VALUES (?,?,?,?,?,?)', (*key,str(path),now(),encode(counts)))
                summary.append(dict(provider=provider, source_id=rule['source_id'], reused=False, **counts))
    return summary


def scope(rules, provider, cid=None, source_id=None):
    return any(r['provider'] == provider and (cid is None or r.get('conversation_id') in (None,cid))
               and (source_id is None or r['source_id'] == source_id) for r in rules)


def public_row(row, conv):
    fields = ('provider','conversation_id','message_id','parent_message_id','role','timestamp','content_hash',
              'content','node_key','parent_key','seq','main_seq','kind','revision')
    ref=json.loads(row['source_reference'])
    return {**{k: row[k] for k in fields}, **{k: conv[k] for k in ('account_scope','project_id','agent_id','permission_scope')},
            'raw_role':ref['raw_role'], **ref['attribution'], 'source_reference':ref, 'redactions': json.loads(row['redactions'])}


def get_conv(db, rules, provider, cid):
    row = db.execute('SELECT * FROM conversations WHERE provider=? AND conversation_id=?', (provider,cid)).fetchone()
    if row is None or not scope(rules, provider, cid):
        raise ValueError('会话不存在或未授权')
    return row


def read(db, rules, provider, cid, start, end, track='all', version=None):
    conv = get_conv(db,rules,provider,cid)
    col = 'seq' if track == 'all' else 'main_seq'
    condition = 'is_head=1' if version is None else 'revision=?'
    params = (provider,cid,start,end) if version is None else (provider,cid,start,end,version)
    rows = db.execute(f'SELECT * FROM revisions WHERE provider=? AND conversation_id=? AND {col} BETWEEN ? AND ? AND {condition} ORDER BY {col},node_key', params)
    return [public_row(row,conv) for row in rows if scope(rules,provider,cid,row['source_id'])]


def list_sessions(db, rules, provider, offset, limit):
    rows = db.execute('SELECT * FROM conversations WHERE provider=? ORDER BY conversation_id', (provider,))
    eligible = [dict(row) for row in rows if scope(rules,provider,row['conversation_id'])]
    return {'total': len(eligible), 'offset': offset, 'items': eligible[offset:offset+limit]}


def find(db, rules, provider, query, offset, limit):
    search_join, extra, params = '', '', [provider,query]
    if len(query) >= 3 and '\x00' not in query:
        search_join = 'JOIN idx.text_search ON revisions.id=text_search.rowid'
        extra = ' AND text_search MATCH ?'
        params.append('"' + query.replace('"','""') + '"')
    rows = db.execute(f'''SELECT revisions.*,c.account_scope,c.project_id,c.agent_id,c.permission_scope
                       FROM revisions JOIN conversations c USING(provider,conversation_id) {search_join}
                       WHERE provider=? AND is_head=1 AND role!='system' AND instr(revisions.content,?)>0{extra}
                       ORDER BY timestamp DESC,revisions.id''', params)
    results = [{k: v for k,v in public_row(row,row).items() if k not in ('content',)} for row in rows
               if scope(rules,provider,row['conversation_id'],row['source_id'])]
    return {'total': len(results), 'offset': offset, 'items': results[offset:offset+limit]}


def trace(db, rules, provider, cid, key, rev=None):
    conv = get_conv(db,rules,provider,cid)
    condition = 'is_head=1' if rev is None else 'revision=?'
    args = (provider,cid,key) if rev is None else (provider,cid,key,rev)
    row = db.execute(f'SELECT * FROM revisions WHERE provider=? AND conversation_id=? AND node_key=? AND {condition}',args).fetchone()
    if row is None:
        raise ValueError('节点不存在')
    rule = next((r for r in rules if r['provider']==provider and r['source_id']==row['source_id'] and r.get('conversation_id') in (None,cid)),None)
    if rule is None:
        raise ValueError('节点来源当前未授权')
    path = canonical_path(rule)
    reference = json.loads(row['source_reference'])
    same_snapshot = fingerprint(path) == reference['sha256']
    for seen_id, _, _, records in read_groups({**rule,'conversation_id':cid}):
        if seen_id != cid:
            continue
        for item in records:
            if item['key'] != key:
                continue
            current = item['content']
            same_content = (digest(current) if current is not None else None) == row['original_hash']
            clean_body = clean(current)[0] if current is not None else None
            if not same_content or clean_body != row['content']:
                raise ValueError('当前原档与所请求版本内容不一致')
            return {'original_text_verified':True,'whole_source_digest_matches':same_snapshot,'message':public_row(row,conv),
                    'current_locator':item['ref']}
    raise ValueError('当前原档没有该节点')


def main(readonly=False):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-root',type=Path)
    parser.add_argument('--config',type=Path,default=DEFAULT)
    cmds = parser.add_subparsers(dest='command',required=True)
    if not readonly:
        scanner = cmds.add_parser('scan')
        scanner.add_argument('--provider',choices=PROVIDERS)
        scanner.add_argument('--source-id')
        scanner.add_argument('--simulate-crash-after',type=int,default=0)
    for name in ('list','read','search','trace'):
        sub = cmds.add_parser(name)
        sub.add_argument('provider',choices=PROVIDERS)
        if name in ('list','search'):
            sub.add_argument('--offset',type=int,default=0)
            sub.add_argument('--limit',type=int,default=25)
        if name == 'search':
            sub.add_argument('query')
        if name in ('read','trace'):
            sub.add_argument('conversation')
            sub.add_argument('--revision',type=int)
        if name == 'read':
            sub.add_argument('--start',type=int,default=1)
            sub.add_argument('--end',type=int,default=1000)
            sub.add_argument('--track',choices=('main','all'),default='all')
        if name == 'trace':
            sub.add_argument('node_key')
    args = parser.parse_args()
    try:
        root = area(args.data_root)
        rules = settings(args.config)
        if args.command == 'scan':
            if args.simulate_crash_after and (root == ROOT or not args.source_id or args.simulate_crash_after < 1):
                raise ValueError('故障注入只能用于指定 _tmp 测试库和单个来源')
            chosen = [r for r in rules if (not args.provider or r['provider']==args.provider) and (not args.source_id or r['source_id']==args.source_id)]
            if not chosen:
                raise ValueError('没有选中的授权来源')
            result = scan(root,chosen,args.simulate_crash_after)
        else:
            with closing(open_db(root)) as db:
                if args.command in ('list','search') and not (0 <= args.offset and 1 <= args.limit <= 500):
                    raise ValueError('分页范围无效')
                if args.command == 'read':
                    if not 1 <= args.start <= args.end or args.end-args.start >= 5000:
                        raise ValueError('单次范围最多 5000 个节点位置')
                    result = read(db,rules,args.provider,args.conversation,args.start,args.end,args.track,args.revision)
                elif args.command == 'trace':
                    result = trace(db,rules,args.provider,args.conversation,args.node_key,args.revision)
                elif args.command == 'list':
                    result = list_sessions(db,rules,args.provider,args.offset,args.limit)
                elif not args.query:
                    raise ValueError('查询不能为空')
                else:
                    result = find(db,rules,args.provider,args.query,args.offset,args.limit)
        print(json.dumps(result,ensure_ascii=False,indent=2))
    except (OSError,ValueError,sqlite3.Error,KeyError) as exc:
        parser.exit(1, f'{type(exc).__name__}: {exc}\n')


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
