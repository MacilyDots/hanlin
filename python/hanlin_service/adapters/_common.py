"""Shared normalization and redaction from the frozen scanner contract."""

from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re


ROLES = frozenset(('human', 'assistant', 'tool', 'system', 'unknown'))

_REDACTIONS = {
    'private_key': r'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|\Z)',
    'cookie_header': r'(?im)^\s*(?:set-cookie|cookie)\s*:\s*[^\r\n]+',
    'named_credential': r'''(?ix)(?:\b[\w-]*(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|session[_ -]?token|secret|password|passwd|pwd|cookie)\b|密码|访问令牌|密钥)\s*["']?\s*[:=：]\s*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[a-z0-9_.$@+/=~%!-]{6,})''',
    'authorization': r'(?i)\b(?:authorization\s*[:=]\s*[\'"]?|bearer\s+|basic\s+)(?:bearer\s+|basic\s+)?[a-z0-9._~+/=-]{12,}',
    'provider_token': r'(?<![\w-])(?:sk-(?:(?:proj|svcacct|ant-api\d+|or-v1)-)?[\w-]{20,}|(?:gh[pousr]_|github_pat_|hf_|gsk_|pplx-|xox[baprs]-|npm_|ya29\.)[A-Za-z0-9_\-.]{18,}|AIza[A-Za-z0-9_\-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})(?![\w-])',
    'jwt': r'(?<![\w-])eyJ[\w-]{6,}\.eyJ[\w-]{6,}\.[\w-]{10,}',
    'url_credential': r'(?i)\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|ftp)://[^\s:/@<>]+:[^\s/@<>]+@',
    'email': r'(?i)\b[A-Z0-9.!#$%&\'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+\b',
    'url_secret': r'(?i)(?P<name>[?&](?:token|key|secret|signature|sig|password|access_token)=)[^\s&#>]+',
}
_COMPILED = {name: re.compile(pattern) for name, pattern in _REDACTIONS.items()}


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=True)


def digest(value):
    return hashlib.sha256(value.encode('utf-8') if isinstance(value, str) else value).hexdigest()


def fingerprint(path):
    with Path(path).open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest()


def clean(text):
    hits = Counter()
    for name, expr in _COMPILED.items():
        text, count = expr.subn(f'[已脱敏/{name}]', text)
        if count:
            hits[name] = count
    return text, dict(hits)


def scrub(text):
    """Redact identifiers, links, local paths and transcribed host blocks."""
    out, _ = clean(text)
    out = re.sub(r'<system-reminder\b[^>]*>[\s\S]*?(?:</system-reminder\s*>|\Z)',
                 '[已脱敏/转录中的宿主块]', out, flags=re.I)
    out = re.sub(r'</?system-reminder\b[^>]*>', '[宿主提醒标签]', out, flags=re.I)
    out = re.sub(r'\[file-mount:[^\]\r\n]*\]', '[已脱敏/文件挂载提示]', out, flags=re.I)
    for expr, replacement in (
        (r'(?i)(?:https?://|file://|sandbox:/)[^\s<>\]\)"`，。；、]+', '[已脱敏/链接]'),
        (r'(?i)(?<![\w])[A-Z]:[\\/][^\s<>\]\)"`，。；、]+|(?<![\w:])/(?:home|Users|mnt|tmp|var|opt)/[^\s<>\]\)"`]+', '[已脱敏/路径]'),
        (r'(?i)\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b', '[已脱敏/标识]'),
        (r'(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)', '[已脱敏/号码]'),
    ):
        out = re.sub(expr, replacement, out)
    if clean(out)[1] or re.search(r'<system-reminder(?:\s|>)|\[file-mount:', out, re.I):
        raise ValueError('出站正文仍含可识别凭据或宿主注入')
    return out


def stamp(value, *, milliseconds=False):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return datetime.fromtimestamp(value / (1000 if milliseconds else 1), timezone.utc).isoformat()
    if isinstance(value, str) and value:
        date = datetime.fromisoformat(value)
        return date.astimezone(timezone.utc).isoformat() if date.utcoffset() is not None else None
    return None


def pointer(value):
    return value.replace('~', '~0').replace('/', '~1')


def text_parts(blocks):
    if isinstance(blocks, str):
        return blocks
    if not isinstance(blocks, list):
        return ''
    return '\n'.join(block['text'] for block in blocks if isinstance(block, dict)
                     and block.get('type') == 'text' and isinstance(block.get('text'), str))


def jsonl_events(path):
    decode_errors = ()
    if path.suffix.lower() in ('.zstd', '.zst'):
        try:
            from compression import zstd
        except ImportError as exc:
            raise ValueError('读取 zstd 来源需要 Python 3.14+ 的 compression.zstd') from exc
        opener = zstd.open
        decode_errors = (zstd.ZstdError,)
    else:
        opener = open
    try:
        with opener(path, 'rb') as file:
            for line_no, line in enumerate(file, 1):
                if not line.endswith(b'\n'):
                    break
                event = json.loads(line)
                if not isinstance(event, dict):
                    raise ValueError(f'JSONL 第 {line_no} 行应为对象')
                yield line_no, event
    except decode_errors as exc:
        raise ValueError('来源 zstd 压缩数据无效') from exc
