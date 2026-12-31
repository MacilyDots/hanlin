"""Local archive, attached FTS5 index and serialized maintenance."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
from uuid import uuid4
from zipfile import ZIP_DEFLATED, ZipFile


SCHEMA_VERSION = 2
LAYERS = ('raw', 'normalized', 'index', 'hanlin-data')
FILE_NAMES = ('archive.sqlite3', 'search.sqlite3')
GENERATION = re.compile(r'[a-f0-9]{32}\Z')
IDENTIFIER = re.compile(r'[A-Za-z0-9_.-]{1,128}\Z')
SCHEMA = '''
CREATE TABLE bindings(id TEXT PRIMARY KEY, provider TEXT NOT NULL, source_id TEXT NOT NULL, project_id TEXT);
CREATE TABLE checkpoints(binding TEXT NOT NULL REFERENCES bindings, sha256 TEXT NOT NULL, scanned_at TEXT NOT NULL,
                         stats TEXT NOT NULL, PRIMARY KEY(binding, sha256));
CREATE TABLE conversations(binding TEXT NOT NULL REFERENCES bindings, conversation_id TEXT NOT NULL, title TEXT,
                           PRIMARY KEY(binding, conversation_id));
CREATE TABLE revisions(id INTEGER PRIMARY KEY, binding TEXT NOT NULL, conversation_id TEXT NOT NULL,
  node_key TEXT NOT NULL, message_id TEXT, parent_key TEXT, parent_message_id TEXT, role TEXT NOT NULL,
  timestamp TEXT, changed TEXT, seq INTEGER NOT NULL, main_seq INTEGER, kind TEXT, content TEXT, content_hash TEXT,
  source_reference TEXT NOT NULL, original_hash TEXT, signature TEXT NOT NULL, revision INTEGER NOT NULL,
  is_head INTEGER NOT NULL CHECK(is_head IN (0,1)), redactions TEXT NOT NULL,
  UNIQUE(binding,conversation_id,node_key,revision), FOREIGN KEY(binding,conversation_id) REFERENCES conversations);
CREATE UNIQUE INDEX revision_heads ON revisions(binding,conversation_id,node_key) WHERE is_head=1;
CREATE INDEX revision_ranges ON revisions(binding,conversation_id,seq,main_seq);
CREATE TABLE scan_receipts(binding TEXT PRIMARY KEY REFERENCES bindings, status TEXT, stamped TEXT, attempts INTEGER,
                           error TEXT);
'''


class ServiceError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def require(condition, code, message):
    if not condition:
        raise ServiceError(code, message)


def now():
    return datetime.now(timezone.utc).isoformat()


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def digest(data):
    return hashlib.sha256(data.encode('utf-8') if isinstance(data, str) else data).hexdigest()


def file_sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def atomic_json(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.stage-', delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write((encode(data)+'\n').encode('utf-8'))
            f.flush()
            os.fsync(f.fileno())
        except BaseException:
            f.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def plain_file(path):
    # Links could alias an older archive or a production database.
    require(path.resolve()==path and path.is_file() and path.stat().st_nlink==1,
            'UNSAFE_PATH', '服务状态必须使用非链接的普通文件')
    return path


def state_read(path, label):
    try:
        envelope = json.loads(plain_file(path).read_bytes())
        require(set(envelope)=={'payload', 'sha256'} and digest(encode(envelope['payload']))==envelope['sha256'],
                'STATE_INVALID', label+'校验失败')
        return envelope['payload']
    except (OSError, ValueError, TypeError, ServiceError) as exc:
        raise ServiceError('STATE_INVALID', label+'缺失、格式异常或校验失败') from exc


def state_write(path, payload):
    atomic_json(path, dict(payload=payload,sha256=digest(encode(payload))))


def policy_validate(payload):
    require(isinstance(payload,dict) and set(payload)=={'version','denials'} and type(payload['version']) is int and payload['version']==1
            and isinstance(payload['denials'],list), 'STATE_INVALID', '撤权状态格式异常')
    for d in payload['denials']:
        require(isinstance(d,dict) and set(d)=={'provider','source_id','conversation_id','project','revoked_at'}
                and isinstance(d['provider'],str) and d['provider'] and isinstance(d['revoked_at'],str)
                and (d['source_id'] is not None or d['conversation_id'] is not None)
                and all(d[k] is None or (isinstance(d[k],str) and 0<len(d[k])<=512)
                        for k in ('source_id','conversation_id','project')), 'STATE_INVALID', '撤权记录格式异常')
    return payload


class Vault:
    def __init__(self, root):
        self.root = Path(root).absolute()
        require(self.root.resolve()==self.root, 'UNSAFE_PATH', '数据根必须是规范绝对路径')
        self.lock_path = self.root/'.service.lock'
        self.pointer = self.root/'state.json'
        self.denials = self.root/'revocations.json'

    def initialize(self):
        self.root.mkdir(parents=True, exist_ok=True)
        # install.ps1 may place the explicitly supplied config.json before init.
        # No other pre-existing entry is allowed; in particular, existing
        # archive layers, the service lock, or partial state still fail closed.
        require(all(p.is_file() and p.name == 'config.json' for p in self.root.iterdir()),
                'ALREADY_INITIALIZED', '初始化仅接受空运行目录或仅含安装配置的目录')
        # Exclusive creation prevents two initializers from publishing competing archives.
        with self.lock_path.open('xb') as f:
            f.write(b'0')
        with self.lock():
            for name in LAYERS:
                (self.root/name).mkdir()
            (self.root/'backups').mkdir()
            gen = uuid4().hex
            with closing(self.connect(self.paths(gen), create=True)) as db:
                self.migrate(db)
            state_write(self.denials, dict(version=1,denials=[]))
            state_write(self.pointer, dict(version=1,generation=gen))
        return {'initialized':True,'schema_version':SCHEMA_VERSION}

    @contextmanager
    def lock(self):
        require(self.lock_path.is_file(), 'NOT_INITIALIZED', '缺少服务状态，先初始化空运行目录')
        with plain_file(self.lock_path).open('r+b') as lock:
            if os.name=='nt':
                import msvcrt
                acquire = lambda: msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
                release = lambda: msvcrt.locking(lock.fileno(),msvcrt.LK_UNLCK,1)
            else:
                import fcntl
                acquire = lambda: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
                release = lambda: fcntl.flock(lock,fcntl.LOCK_UN)
            try:
                acquire()
            except OSError as exc:
                raise ServiceError('BUSY','已有本地操作，稍后重新发起') from exc
            try:
                yield
            finally:
                lock.seek(0)
                release()

    def policy(self):
        return policy_validate(state_read(self.denials,'撤权状态'))

    def add_denial(self, policy, rule):
        selector = {k:rule.get(k) for k in ('provider','source_id','conversation_id','project')}
        if not any(all(d[k]==v for k,v in selector.items()) for d in policy['denials']):
            policy['denials'].append(dict(selector,revoked_at=now()))
            state_write(self.denials,policy)
        return policy

    def paths(self, generation=None):
        if generation is None:
            state = state_read(self.pointer,'数据库代际指针')
            require(isinstance(state,dict) and set(state)=={'version','generation'} and state['version']==1,
                    'STATE_INVALID','数据库代际指针格式错误')
            generation = state['generation']
        require(isinstance(generation,str) and GENERATION.fullmatch(generation), 'STATE_INVALID','数据库代际无效')
        paths = tuple(self.root/layer/generation/name for layer,name in zip(('normalized','index'),FILE_NAMES))
        require(all(p.resolve()==p for p in paths),'UNSAFE_PATH','数据库路径重定向')
        return paths

    def connect(self, paths=None, *, readonly=False, create=False):
        paths = paths or self.paths()
        for path in paths:
            if create:
                path.parent.mkdir(parents=True,exist_ok=True)
                require(not path.exists(),'UNSAFE_PATH','新代际不得覆盖既有数据库')
            else:
                plain_file(path)
        mode = 'ro' if readonly else 'rwc' if create else 'rw'
        conn = sqlite3.connect(paths[0].as_uri()+'?mode='+mode, uri=True, timeout=3, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute('ATTACH DATABASE ? AS idx',(paths[1].as_uri()+'?mode='+mode,))
            conn.execute('PRAGMA foreign_keys=ON')
            if readonly:
                conn.execute('PRAGMA query_only=ON')
            else:
                for schema in ('main','idx'):
                    require(conn.execute(f'PRAGMA {schema}.journal_mode=DELETE').fetchone()[0]=='delete',
                            'DATABASE_ERROR','需要 DELETE journal 才能跨库原子提交')
                    conn.execute(f'PRAGMA {schema}.synchronous=FULL')
            return conn
        except BaseException:
            conn.close()
            raise

    def versions(self, db):
        return tuple(db.execute(f'PRAGMA {s}.user_version').fetchone()[0] for s in ('main','idx'))

    def migrate(self, db):
        main, idx = self.versions(db)
        require(main in (0,1,SCHEMA_VERSION) and idx==main,'SCHEMA_UNSUPPORTED','数据库版本不兼容')
        if main==SCHEMA_VERSION:
            return
        if main==0:
            require(not any(db.execute(f'SELECT name FROM {s}.sqlite_master LIMIT 1').fetchone() for s in ('main','idx')),
                    'SCHEMA_UNSUPPORTED','未知未版本化数据库，不能原地迁移')
        first = SCHEMA+"CREATE VIRTUAL TABLE idx.text_search USING fts5(content, tokenize='trigram');" if main==0 else ''
        db.executescript('BEGIN IMMEDIATE;'+first+'''
          CREATE TABLE checkpoint_states(binding TEXT PRIMARY KEY REFERENCES bindings, sha256 TEXT NOT NULL,
              FOREIGN KEY(binding,sha256) REFERENCES checkpoints(binding,sha256));
          INSERT INTO checkpoint_states(binding,sha256)
            SELECT binding,sha256 FROM checkpoints WHERE rowid IN (SELECT max(rowid) FROM checkpoints GROUP BY binding);
          PRAGMA main.user_version=2;
          PRAGMA idx.user_version=2;
          COMMIT;
        ''')

    @contextmanager
    def open(self, *, readonly=True):
        with closing(self.connect(readonly=readonly)) as db:
            if readonly:
                require(self.versions(db)==(SCHEMA_VERSION,SCHEMA_VERSION),'SCHEMA_UNSUPPORTED','需由显式 scan/migrate 迁移数据库')
            else:
                self.migrate(db)
            yield db

    @staticmethod
    def integrity(db):
        for name in ('main','idx'):
            require(db.execute(f'PRAGMA {name}.integrity_check').fetchone()[0]=='ok',
                    'DATABASE_ERROR','数据库完整性失败')
        require(not db.execute('PRAGMA foreign_key_check').fetchone(), 'DATABASE_ERROR','数据库外键关系异常')

    @staticmethod
    def rebuild(db):
        with transaction(db):
            db.execute('DELETE FROM idx.text_search')
            db.execute("""INSERT INTO idx.text_search(rowid,content) SELECT id,content FROM revisions
                WHERE is_head=1 AND role!='system' AND length(content)>0
                AND coalesce(json_extract(source_reference,'$.evidence_only'),0)=0""")
            count = db.execute('SELECT count(*) FROM idx.text_search').fetchone()[0]
        return {'indexed_rows':count}

    def rebuild_index(self):
        archive,_=self.paths()
        active=plain_file(archive)
        generation=uuid4().hex
        normal,index=self.paths(generation)
        normal.parent.mkdir(parents=True,exist_ok=False)
        index.parent.mkdir(parents=True,exist_ok=False)
        # Stage a new pair so a missing or corrupt old index does not prevent recovery.
        with closing(sqlite3.connect(active.as_uri()+'?mode=ro',uri=True)) as source:
            require(source.execute('PRAGMA quick_check').fetchone()[0]=='ok',
                    'DATABASE_ERROR','规范化库损坏，请从备份恢复')
            version=source.execute('PRAGMA user_version').fetchone()[0]
            require(version in (1,SCHEMA_VERSION),'SCHEMA_UNSUPPORTED','规范化库版本不兼容')
            with closing(sqlite3.connect(normal)) as out:
                source.backup(out)
        with closing(sqlite3.connect(index)) as db:
            db.execute("CREATE VIRTUAL TABLE text_search USING fts5(content,tokenize='trigram')")
            db.execute(f'PRAGMA user_version={version}')
        with closing(self.connect((normal,index))) as db:
            self.migrate(db)
            result=self.rebuild(db)
            self.integrity(db)
        state_write(self.pointer,dict(version=1,generation=generation))
        return dict(result,generation=generation,previous_generation_preserved=True)

    def backup(self, target, policy):
        target=Path(target).absolute()
        require(target.resolve()==target and target.parent.is_dir() and not target.exists(),
                'UNSAFE_PATH','备份要求新的普通文件路径及已存在的目录')
        backup_root = self.root/'backups'
        require(not target.is_relative_to(self.root) or target.parent==self.root
                or target.parent.is_relative_to(backup_root),
                'UNSAFE_PATH','备份只能位于数据根、独立目录或 backups 目录')
        with tempfile.TemporaryDirectory(dir=target.parent,prefix='.hanlin-backup-') as stage:
            stage=Path(stage)
            with self.open(readonly=False) as db:
                self.integrity(db)
                for schema,name in zip(('main','idx'), FILE_NAMES):
                    with closing(sqlite3.connect(stage/name)) as copy:
                        db.backup(copy,name=schema)
            files={name:file_sha(stage/name) for name in FILE_NAMES}
            bundle_path=stage/'bundle'
            with ZipFile(bundle_path,'w',compression=ZIP_DEFLATED,compresslevel=3) as bundle:
                bundle.writestr('manifest.json', encode(dict(version=1,schema_version=SCHEMA_VERSION,files=files,policy=policy)))
                for name in FILE_NAMES:
                    bundle.write(stage/name,name)
            with bundle_path.open('r+b') as file:
                os.fsync(file.fileno())
            try:
                os.link(bundle_path,target)  # Atomic publication without overwriting another backup.
            except FileExistsError:
                raise
            except OSError as exc:
                if not (isinstance(exc,PermissionError)
                        or exc.errno in (errno.ENOSYS,errno.ENOTSUP,errno.EOPNOTSUPP,errno.EXDEV)
                        or getattr(exc,'winerror',None) in (1,17,50,1314)):
                    raise
                with bundle_path.open('rb') as source:
                    dest=target.open('xb')
                    created=os.fstat(dest.fileno())
                    try:
                        with dest:
                            shutil.copyfileobj(source,dest)
                            dest.flush()
                            os.fsync(dest.fileno())
                    except BaseException:
                        try:
                            if os.path.samestat(created,target.lstat()):
                                target.unlink()
                        except OSError:
                            pass  # Keep the original write error; never remove a replacement file.
                        raise
        return {'path':str(target),'sha256':file_sha(target),'bytes':target.stat().st_size}

    def restore(self, source, policy):
        source=Path(source).resolve(strict=True)
        generation=uuid4().hex
        paths=self.paths(generation)
        with ZipFile(source) as bundle:
            require(sorted(bundle.namelist())==sorted(('manifest.json',*FILE_NAMES)), 'BACKUP_INVALID','备份成员不匹配')
            require(bundle.getinfo('manifest.json').file_size<=4*1024*1024,'BACKUP_INVALID','备份清单过大')
            manifest=json.loads(bundle.read('manifest.json'))
            require(manifest.get('version')==1 and manifest.get('schema_version') in (1,SCHEMA_VERSION)
                    and set(manifest.get('files',{}))==set(FILE_NAMES),'BACKUP_INVALID','无法识别的备份版本')
            backup_policy=policy_validate(manifest.get('policy'))
            for name,path in zip(FILE_NAMES,paths):
                path.parent.mkdir(parents=True,exist_ok=False)
                with bundle.open(name) as origin, path.open('xb') as dest:
                    shutil.copyfileobj(origin,dest)
                    dest.flush()
                    os.fsync(dest.fileno())
                require(file_sha(path)==manifest['files'][name],'BACKUP_INVALID','备份库 SHA-256 不符')
        with closing(self.connect(paths)) as db:
            self.integrity(db)
            self.migrate(db)
            catalog=db.execute('''SELECT b.id,b.provider,b.source_id,b.project_id,c.sha256 FROM checkpoints c
                                  JOIN bindings b ON b.id=c.binding''').fetchall()
        raw=self.root/'raw'
        require(raw.is_dir() and raw.resolve()==raw,'UNSAFE_PATH','原档指纹目录不可用或重定向')
        # Restore the managed fingerprint catalog from committed checkpoints. Original sources and
        # externally managed files remain under the caller's control.
        for entry in catalog:
            binding,sha=entry['id'],entry['sha256']
            require(all(isinstance(v,str) and re.fullmatch(r'[a-f0-9]{64}',v) for v in (binding,sha)),
                    'BACKUP_INVALID','备份的指纹目录索引格式无效')
            receipt=raw/f'{binding}-{sha}.json'
            if not receipt.exists():
                atomic_json(receipt,dict(provider=entry['provider'],source_id=entry['source_id'],project_id=entry['project_id'],sha256=sha,managed=False))
        # Revocations are monotonic. A failed publication can add denials, never undo one.
        union={encode({k:v for k,v in d.items() if k!='revoked_at'}):d for d in backup_policy['denials']+policy['denials']}
        state_write(self.denials,dict(version=1,denials=list(union.values())))
        state_write(self.pointer,dict(version=1,generation=generation))
        return {'restored':True,'generation':generation,'retained_denials':len(union),'previous_generation_preserved':True}


@contextmanager
def transaction(db):
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise
