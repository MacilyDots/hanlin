"""Read-only multi-version SQLite adapter for Cursor state.vscdb chat/composer stores.

Always opens state.vscdb in immutable read-only SQLite URI mode so Hanlin never
modifies or locks a running Cursor instance. Tolerates multiple Cursor storage
layouts (globalStorage composerData/bubbleId and workspaceStorage chatdata/prompts).
"""

from contextlib import closing
import json
import sqlite3

from ._common import stamp


def _open_readonly(path):
    uri = f'{path.resolve().as_uri()}?mode=ro&immutable=1'
    return sqlite3.connect(uri, uri=True, timeout=5)


def _decode_json(raw):
    if isinstance(raw, bytes):
        raw = raw.decode('utf-8', errors='ignore')
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return None


def _table_exists(conn, table_name):
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
        (table_name,),
    ).fetchone()
    return row is not None


def _extract_sessions(path):
    """Return list of (cid, title, list[row_dict]) from a Cursor state.vscdb file."""
    sessions = []
    with closing(_open_readonly(path)) as conn:
        table = 'cursorDiskKV' if _table_exists(conn, 'cursorDiskKV') else (
            'ItemTable' if _table_exists(conn, 'ItemTable') else None
        )
        if table is None:
            return []

        # Layout A: cursorDiskKV composerData:<id> + bubbleId:<id>:<bubble>
        if table == 'cursorDiskKV':
            composer_rows = conn.execute(
                "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'"
            ).fetchall()
            for key, raw_val in composer_rows:
                data = _decode_json(raw_val)
                if not isinstance(data, dict):
                    continue
                cid = str(data.get('composerId') or key.split(':', 1)[1]).strip()
                if not cid:
                    continue
                title = data.get('name') or data.get('title')
                msgs = []
                # Newer versions embed conversation list directly
                conv = data.get('conversation')
                if isinstance(conv, list) and conv:
                    for idx, item in enumerate(conv):
                        if not isinstance(item, dict):
                            continue
                        text = item.get('text') or item.get('rawText') or ''
                        if not isinstance(text, str) or not text.strip():
                            continue
                        role = 'human' if item.get('type') in (1, 'user', 'human') else 'assistant'
                        msgs.append((item.get('bubbleId') or f'idx:{idx}', role, text, item.get('createdAt')))
                # Older/split versions (Cursor v0.45+) store bubbles under bubbleId:<cid>:*
                if not msgs:
                    bubble_rows = conn.execute(
                        "SELECT key, value FROM cursorDiskKV WHERE key LIKE ?",
                        (f'bubbleId:{cid}:%',),
                    ).fetchall()
                    by_bid = {}
                    for bkey, bval in bubble_rows:
                        bdata = _decode_json(bval)
                        if not isinstance(bdata, dict):
                            continue
                        text = bdata.get('text') or bdata.get('rawText') or ''
                        if not isinstance(text, str) or not text.strip():
                            continue
                        bid = str(bdata.get('bubbleId') or bkey.split(':')[-1])
                        role = 'human' if bdata.get('type') in (1, 'user', 'human') else 'assistant'
                        by_bid[bid] = (bid, role, text, bdata.get('createdAt'))
                    headers = data.get('fullConversationHeadersOnly')
                    ordered_ids = []
                    if isinstance(headers, list):
                        for header in headers:
                            if isinstance(header, dict) and isinstance(header.get('bubbleId'), str):
                                bid = header['bubbleId']
                                if bid in by_bid:
                                    ordered_ids.append(bid)
                                    msgs.append(by_bid[bid])
                    seen_ids = set(ordered_ids)
                    remaining = [v for k, v in by_bid.items() if k not in seen_ids]
                    remaining.sort(key=lambda item: (item[3] is None, str(item[3] or ''), item[0]))
                    msgs.extend(remaining)
                if msgs:
                    sessions.append((cid, title if isinstance(title, str) else None, msgs))

        # Layout B: ItemTable workbench.panel.aichat.view.aichat.chatdata
        if _table_exists(conn, 'ItemTable'):
            row = conn.execute(
                "SELECT value FROM ItemTable WHERE key='workbench.panel.aichat.view.aichat.chatdata' LIMIT 1"
            ).fetchone()
            if row:
                data = _decode_json(row[0])
                tabs = data.get('tabs') if isinstance(data, dict) else None
                if isinstance(tabs, list):
                    for tidx, tab in enumerate(tabs):
                        if not isinstance(tab, dict):
                            continue
                        cid = str(tab.get('tabId') or tab.get('id') or f'cursor-tab-{tidx}').strip()
                        title = tab.get('chatTitle') or tab.get('title')
                        msgs = []
                        for bidx, bubble in enumerate(tab.get('bubbles') or []):
                            if not isinstance(bubble, dict):
                                continue
                            text = bubble.get('text') or bubble.get('rawText') or ''
                            if not isinstance(text, str) or not text.strip():
                                continue
                            btype = str(bubble.get('type') or '').lower()
                            role = 'human' if btype in ('user', 'human') else 'assistant'
                            msgs.append((bubble.get('id') or f'b:{bidx}', role, text, bubble.get('createdAt')))
                        if msgs:
                            sessions.append((cid, title if isinstance(title, str) else None, msgs))
    return sessions


def _to_rows(cid, msgs):
    seen_keys = set()
    for seq, (mid, role, text, ts_raw) in enumerate(msgs, 1):
        ts = stamp(ts_raw, milliseconds=True) if isinstance(ts_raw, (int, float)) else stamp(ts_raw)
        key = f'cursor:{mid}'
        if key in seen_keys:
            key = f'cursor:{mid}:{seq}'
        seen_keys.add(key)
        yield dict(
            key=key,
            message_id=str(mid),
            parent_key=None,
            parent_message_id=None,
            seq=seq,
            main_seq=seq,
            role=role,
            timestamp=ts,
            changed=None,
            content=text,
            kind=f'cursor/{role}',
            ref=dict(kind='cursor_vscdb', conversation_id=cid, bubble_id=str(mid), raw_role=role),
        )


def probe(path, rule):
    if path.suffix.lower() not in ('.vscdb', '.sqlite', '.db'):
        raise ValueError('Cursor 会话存储须为 state.vscdb SQLite 文件')
    sessions = _extract_sessions(path)
    if not sessions:
        raise ValueError('Cursor state.vscdb 不含可导入对话')
    required = rule.get('conversation_id')
    if required is not None and not any(cid == required for cid, _, _ in sessions):
        raise ValueError('Cursor state.vscdb 中未找到授权会话')


def groups(path, rule):
    required = rule.get('conversation_id')
    for cid, title, msgs in _extract_sessions(path):
        if required in (None, cid):
            yield cid, title, _to_rows(cid, msgs)
