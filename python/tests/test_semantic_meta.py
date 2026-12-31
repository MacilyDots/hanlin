"""提炼链路展示元数据：提示词、白名单归一、回退与证据契约隔离。"""

from copy import deepcopy
import unittest

from hanlin_service import extract_sync, extractor
from hanlin_service.extractor import SEMANTIC_CATEGORIES, normalize_display_meta


class _ServiceStub:
    def __init__(self):
        self.contents = {
            1: '项目名称：project-alpha',
            2: '在空副本先运行扫描，再复扫比对结果。',
            3: '我已经实测通过，同源复扫为零。',
            4: '宿主消息不可用。',
        }

    def call(self, name, args):
        def row(i):
            return dict(provider='dsh', source_id='one', conversation_id='room', node_key=str(i),
                        timestamp=f'2026-12-19T00:00:0{i}Z',
                        role='assistant' if i == 2 else 'system' if i == 4 else 'human',
                        seq=i, main_seq=i, revision=1, content_hash=str(i), content=self.contents[i],
                        extraction_eligible=i != 4, source_reference={'sha256': 'a' * 64})
        if name == 'trace_evidence':
            return dict(original_text_verified=True, message=row(int(args['node_key'])))
        items = [row(i) for i in self.contents if args['start'] <= i <= args['end']]
        return dict(items=items, total=len(items), last_eligible_main_seq=3)


class SemanticDisplayMetaTests(unittest.TestCase):
    def setUp(self):
        self.service = _ServiceStub()
        self.spec = dict(id='E02', provider='dsh', source_id='one', conversation_id='room', kind='memory',
                         topic='vpe', start=1, end=4)
        self.case = extractor.build_case(self.service, self.spec)
        self.candidate = dict(
            category='verified_procedure', summary='在空副本扫描并复扫比对结果。', sender='human',
            content_author='assistant', decision_maker='unknown', effective_time=None,
            current_status='verified', origin='direct', project_id='project-alpha',
            project_evidence=dict(tag='m1', quote=self.service.contents[1]),
            evidence=[dict(tag='m3', quote=self.service.contents[3]), dict(tag='m2', quote=self.service.contents[2])])

    def test_prompt_declares_four_display_fields_and_six_categories(self):
        self.assertEqual(extract_sync.PROMPT, extractor.PROMPT)
        self.assertEqual(extract_sync.DISPLAY_FIELDS, ('displayTitle', 'brief', 'semanticCategory', 'tags'))
        self.assertEqual(extract_sync.DISPLAY_FIELDS, extractor.DISPLAY_FIELDS)
        for token in ('displayTitle', 'brief', 'semanticCategory', 'tags'):
            self.assertIn(token, extract_sync.PROMPT)
        for category in SEMANTIC_CATEGORIES:
            self.assertIn(category, extract_sync.PROMPT)
        self.assertEqual(len(SEMANTIC_CATEGORIES), 6)
        self.assertEqual(len(set(SEMANTIC_CATEGORIES)), 6)

    def test_normalize_cleans_markdown_and_paths_and_stays_in_bounds(self):
        meta = normalize_display_meta(dict(
            summary='**重要** 用户偏好先给结论再讲理由。', semanticCategory='不存在的分类',
            displayTitle='**乱写** `C:\\workspace\\hanlin\\Agent\\demo.mjs` 路径前缀超长标题超长标题超长标题',
            brief='`加粗`简介，带 **星号**，' + '好' * 120,
            tags=['#记忆', '记忆', '一个特别特别特别特别长的标签名称', '元数据', '第五个']))
        self.assertEqual(set(meta), {'displayTitle', 'brief', 'semanticCategory', 'tags'})
        self.assertIn(meta['semanticCategory'], SEMANTIC_CATEGORIES)
        self.assertGreaterEqual(len(meta['displayTitle']), 6)
        self.assertLessEqual(len(meta['displayTitle']), 16)
        self.assertNotIn('*', meta['displayTitle'] + meta['brief'])
        self.assertNotIn('`', meta['displayTitle'] + meta['brief'])
        self.assertNotIn('B:', meta['displayTitle'])
        self.assertLessEqual(len(meta['brief']), 80)
        self.assertGreaterEqual(len(meta['tags']), 1)
        self.assertLessEqual(len(meta['tags']), 4)
        self.assertEqual(len(meta['tags']), len(set(meta['tags'])))
        self.assertEqual(meta['tags'][0], '记忆')

    def test_invalid_category_falls_back_and_never_overwrites_amc_category(self):
        enriched = deepcopy(self.candidate)
        enriched.update(dict(
            displayTitle='**隔离** `core/demo.py` 展示标题超长超长超长超长',
            brief='`这是` **展示** 简介，不超过八十个字。',
            semanticCategory='乱编分类', tags=['#隔离', '元数据']))
        result = extractor.evaluate(self.service, self.case, dict(candidates=[enriched]))
        row = result['verified'][0]
        candidate = row['candidate']
        self.assertEqual(candidate['category'], 'verified_procedure', 'AMC 证据分类不得被展示分类覆盖')
        self.assertIn(candidate['semanticCategory'], SEMANTIC_CATEGORIES)
        self.assertGreaterEqual(len(candidate['displayTitle']), 6)
        self.assertLessEqual(len(candidate['displayTitle']), 16)
        self.assertNotIn('*', candidate['displayTitle'] + candidate['brief'])
        self.assertNotIn('`', candidate['displayTitle'] + candidate['brief'])
        self.assertLessEqual(len(candidate['brief']), 80)
        self.assertEqual(candidate['tags'], ['隔离', '元数据'])
        self.assertTrue(row['eligible_pending'], '展示字段非法不得影响证据准入，也不得多调模型')

    def test_old_candidates_without_display_fields_get_deterministic_fallback(self):
        result = extractor.evaluate(self.service, self.case, dict(candidates=[deepcopy(self.candidate)]))
        row = result['verified'][0]
        candidate = row['candidate']
        self.assertEqual(candidate['category'], 'verified_procedure')
        self.assertIn(candidate['semanticCategory'], SEMANTIC_CATEGORIES)
        for key in ('displayTitle', 'brief', 'semanticCategory', 'tags'):
            self.assertIn(key, candidate)
        self.assertGreaterEqual(len(candidate['displayTitle']), 6)
        self.assertLessEqual(len(candidate['displayTitle']), 16)
        self.assertLessEqual(len(candidate['brief']), 80)
        self.assertTrue(candidate['tags'])
        self.assertTrue(row['eligible_pending'])
        again = extractor.evaluate(self.service, self.case, dict(candidates=[deepcopy(self.candidate)]))
        self.assertEqual(again['verified'][0]['candidate'], candidate, '同一输入的回退必须确定性一致')


if __name__ == '__main__':
    unittest.main()
