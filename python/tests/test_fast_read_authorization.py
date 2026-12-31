import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from hanlin_service import access
from hanlin_service.access import load_archived_authorization, load_authorization
from hanlin_service.service import Service
from hanlin_service.vault import ServiceError


ROOT = Path(__file__).resolve().parents[1]
CID_ONE = '11111111-1111-4111-8111-111111111111'
CID_TWO = '22222222-2222-4222-8222-222222222222'
CID_BETA = '33333333-3333-4333-8333-333333333333'
ALPHA_ONE = '甲项目独门快读词一'
ALPHA_TWO = '甲项目独门快读词二'
BETA_MARK = '乙项目隔离验收词'
DOT_MARK = 'Dot私密隔离验收词'


def _event(seq, role, text):
    if role == 'user':
        return dict(type='user/message', seq=seq, time=1700000000000 + seq,
                    data=dict(role='user', source=dict(kind='user'), content=[dict(type='text', text=text)]))
    return dict(type='assistant/message', seq=seq, time=1700000000000 + seq,
                data=dict(message=dict(id=f'a-{seq}', role='assistant', source=dict(kind='model'),
                                       content=[dict(type='text', text=text)])))


def _add_dsh(root, cid, messages):
    folder = root / cid
    folder.mkdir(parents=True, exist_ok=True)
    lines = [dict(version=4, id=cid)]
    for seq, (role, text) in enumerate(messages, 1):
        lines.append(_event(seq, role, text))
    (folder / 'session.v4.jsonl').write_text(
        ''.join(json.dumps(item, ensure_ascii=False) + '\n' for item in lines), encoding='utf-8')


class FastReadAuthorizationTests(unittest.TestCase):
    def setUp(self):
        (ROOT / '_tmp').mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(prefix='fast-read-', dir=ROOT / '_tmp')
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.data = self.base / 'data'
        self.config = self.base / 'config.json'
        self.alpha_root = self.base / 'alpha-sessions' / '--C-workspace-hanlin--'
        self.beta_root = self.base / 'beta-sessions' / '--C-workspace-hanlin--'
        _add_dsh(self.alpha_root, CID_ONE, [('user', ALPHA_ONE), ('assistant', '甲一已记录')])
        _add_dsh(self.alpha_root, CID_TWO, [('user', ALPHA_TWO), ('assistant', '甲二已记录')])
        _add_dsh(self.beta_root, CID_BETA, [('user', BETA_MARK), ('assistant', '乙已记录')])
        dot_path = self.base / 'dot.json'
        dot_path.write_text(json.dumps({
            'conversation_id': 'dot-room', 'title': '隔离房',
            'messages': [{'role': 'user', 'timestamp': '2026-12-20T00:00:00Z',
                          'message_id': 'dot-1', 'content': DOT_MARK}],
        }, ensure_ascii=False), encoding='utf-8')
        self.base_config = {
            'strict_scope': True, 'metrics': False,
            'sources': [{
                'provider': 'dot', 'source_id': 'dot-room', 'path': str(dot_path),
                'conversation_id': 'dot-room', 'project_id': 'alpha', 'permission_scope': 'local',
            }],
            'discovery': [
                {'provider': 'dsh', 'source_id': 'dsh-alpha', 'project_id': 'alpha',
                 'permission_scope': 'local_audit', 'workspace': 'C:\\workspace\\hanlin', 'session_root': str(self.alpha_root)},
                {'provider': 'dsh', 'source_id': 'dsh-beta', 'project_id': 'beta',
                 'permission_scope': 'local_audit', 'workspace': 'C:\\workspace\\hanlin', 'session_root': str(self.beta_root)},
            ],
        }
        self._write_config(self.base_config)
        admin = Service(self.data, self.config)
        admin.call('init', {})
        scanned = admin.call('scan', {})
        self.assertEqual(scanned['failed'], 0, scanned)
        self.assertEqual(len(scanned['items']), 4, scanned)
        self.alpha = Service(self.data, self.config, 'alpha', require_strict=True)
        self.beta = Service(self.data, self.config, 'beta', require_strict=True)

    def _write_config(self, value):
        self.config.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')

    def _no_expand(self):
        return patch.object(access, 'expand_discovery', side_effect=AssertionError('cold read expanded discovery'))

    def assert_code(self, code, function):
        with self.assertRaises(ServiceError) as caught:
            function()
        self.assertEqual(caught.exception.code, code)

    def test_all_read_queries_skip_expand_are_readonly_and_keep_dot_isolated(self):
        archive = self.alpha.vault.paths()[0]
        before = hashlib.sha256(archive.read_bytes()).hexdigest()
        with self._no_expand():
            messages = self.alpha.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE,
                'start': 1, 'end': 10,
            })
            self.assertGreaterEqual(len(messages['items']), 2)
            node_key = messages['items'][0]['node_key']
            conversation = self.alpha.call('get_conversation', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE})
            self.assertEqual(conversation['conversation_id'], CID_ONE)
            found = self.alpha.call('search_messages', {'query': ALPHA_ONE})
            self.assertGreaterEqual(found['total'], 1)
            listed = self.alpha.call('list_conversations', {})
            self.assertEqual(listed['total'], 3)
            traced = self.alpha.call('trace_evidence', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE,
                'node_key': node_key,
            })
            self.assertTrue(traced['original_text_verified'])

            # Dot rows are visible only through an explicitly targeted evidence read.
            dot_messages = self.alpha.call('get_messages', {
                'provider': 'dot', 'source_id': 'dot-room', 'conversation_id': 'dot-room'})
            self.assertEqual(len(dot_messages['items']), 1)
            self.assertEqual(self.alpha.call('search_messages', {'query': DOT_MARK})['total'], 0)
            self.assert_code('ACCESS_DENIED', lambda: self.alpha.call(
                'search_messages', {'provider': 'dot', 'query': DOT_MARK}))

        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), before)
        self.assertFalse(archive.with_name(archive.name + '-wal').exists())
        with self.alpha.vault.open() as db:
            self.assertEqual(db.execute('PRAGMA query_only').fetchone()[0], 1)

    def test_fast_rules_equal_full_authorization_for_committed_scope(self):
        with self._no_expand():
            with self.alpha.vault.open() as db:
                fast, _ = load_archived_authorization(
                    self.config, db, require_strict=True, cache_root=self.data)
        full, _ = load_authorization(self.config, require_strict=True, cache_root=self.data)
        key = lambda rule: rule['binding']
        self.assertEqual(sorted(fast, key=key), sorted(full, key=key))
        self.assertEqual({rule['provider'] for rule in fast}, {'dot', 'dsh'})
        dot = next(rule for rule in fast if rule['provider'] == 'dot')
        self.assertTrue(dot['evidence_only'])

    def test_removed_source_or_discovery_entry_denies_old_bindings(self):
        original = self.base_config
        without_source = dict(original, sources=[])
        self._write_config(without_source)
        with self._no_expand():
            self.assert_code('ACCESS_DENIED', lambda: self.alpha.call('get_messages', {
                'provider': 'dot', 'source_id': 'dot-room', 'conversation_id': 'dot-room'}))
            self.assertNotIn('dot', {item['provider'] for item in self.alpha.call('list_conversations', {})['items']})

        without_alpha = dict(original, discovery=[row for row in original['discovery'] if row['source_id'] != 'dsh-alpha'])
        self._write_config(without_alpha)
        with self._no_expand():
            for cid in (CID_ONE, CID_TWO):
                self.assert_code('ACCESS_DENIED', lambda cid=cid: self.alpha.call('get_messages', {
                    'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': cid}))
            self.assertEqual(self.alpha.call('search_messages', {'query': ALPHA_ONE})['total'], 0)
            beta = self.beta.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-beta', 'conversation_id': CID_BETA})
            self.assertTrue(beta['items'])

    def test_project_boundary_applies_to_archive_rules(self):
        with self._no_expand():
            self.assert_code('ACCESS_DENIED', lambda: self.alpha.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-beta', 'conversation_id': CID_BETA}))
            self.assertEqual(self.alpha.call('search_messages', {'query': BETA_MARK})['total'], 0)
            self.assert_code('ACCESS_DENIED', lambda: self.beta.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE}))
            self.assertEqual(self.beta.call('search_messages', {'query': ALPHA_ONE})['total'], 0)
            self.assertEqual({item['project_id'] for item in self.alpha.call('list_conversations', {})['items']}, {'alpha'})
            self.assertEqual({item['project_id'] for item in self.beta.call('list_conversations', {})['items']}, {'beta'})

    def test_single_conversation_then_all_source_revocation(self):
        revoked = self.alpha.call('revoke', {
            'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE})
        self.assertTrue(revoked['revoked'])
        with self._no_expand():
            self.assert_code('ACCESS_DENIED', lambda: self.alpha.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE}))
            self.assertTrue(self.alpha.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_TWO})['items'])
            self.assertEqual(self.alpha.call('search_messages', {'query': ALPHA_ONE})['total'], 0)
            self.assertGreaterEqual(self.alpha.call('search_messages', {'query': ALPHA_TWO})['total'], 1)
            self.assertEqual(self.alpha.call('list_conversations', {})['total'], 2)

        revoked = self.alpha.call('revoke', {'provider': 'dsh', 'source_id': 'dsh-alpha'})
        self.assertTrue(revoked['revoked'])
        with self._no_expand():
            for cid in (CID_ONE, CID_TWO):
                self.assert_code('ACCESS_DENIED', lambda cid=cid: self.alpha.call('get_messages', {
                    'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': cid}))
            self.assertEqual(self.alpha.call('search_messages', {'query': ALPHA_TWO})['total'], 0)
            self.assertEqual({item['provider'] for item in self.alpha.call('list_conversations', {})['items']}, {'dot'})

    def test_tampered_revocations_fail_closed_for_every_read_query(self):
        with self._no_expand():
            message = self.alpha.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE})['items'][0]
        node_key = message['node_key']
        ledger = self.alpha.vault.denials
        good = ledger.read_bytes()
        tampered = good.replace(b'"denials":[]', b'"denials":[{}]')
        self.assertNotEqual(tampered, good)
        calls = [
            ('list_conversations', {}),
            ('get_conversation', {'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE}),
            ('get_messages', {'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE}),
            ('search_messages', {'query': ALPHA_ONE}),
            ('trace_evidence', {'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE,
                                'node_key': node_key}),
        ]
        try:
            ledger.write_bytes(tampered)
            for name, args in calls:
                with self.subTest(name=name):
                    self.assert_code('STATE_INVALID', lambda name=name, args=args: self.alpha.call(name, args))
        finally:
            ledger.write_bytes(good)
        with self._no_expand():
            self.assertTrue(self.alpha.call('get_messages', {
                'provider': 'dsh', 'source_id': 'dsh-alpha', 'conversation_id': CID_ONE})['items'])

    def test_strict_scope_and_permission_scope_validation_match_full_loader(self):
        original = self.base_config
        mismatched = dict(original, strict_scope=False)
        cases = [mismatched, dict(original, strict_scope=1)]
        invalid_source = json.loads(json.dumps(original))
        invalid_source['sources'][0]['permission_scope'] = 'global'
        cases.append(invalid_source)
        invalid_discovery = json.loads(json.dumps(original))
        invalid_discovery['discovery'][0]['permission_scope'] = 'shared'
        cases.append(invalid_discovery)
        for config in cases:
            with self.subTest(config=config):
                self._write_config(config)
                with self._no_expand():
                    self.assert_code('CONFIG_INVALID', lambda: self.alpha.call('list_conversations', {}))


if __name__ == '__main__':
    unittest.main()
