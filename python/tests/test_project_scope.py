import unittest

from hanlin_service.extractor_contract import explicit_project


class ProjectScopeDeclaration(unittest.TestCase):
    def test_scope_declaration_requires_explicit_assignment_not_bare_mentions(self):
        for quote in ('试点项目范围为 dsh-hanlin',
                      '该项目范围：dsh-hanlin',
                      '本次项目范围=dsh-hanlin。'):
            with self.subTest(positive=quote):
                self.assertTrue(explicit_project(quote,'dsh-hanlin'))
        for quote in ('讨论 dsh-hanlin 的历史记录',
                      'dsh-hanlin 与 other-project 都有提及',
                      '项目范围不是 dsh-hanlin',
                      '本项目范围包含其他名称，与 dsh-hanlin 无归属关系',
                      '项目范围：other-project；另提及 dsh-hanlin'):
            with self.subTest(negative=quote):
                self.assertFalse(explicit_project(quote,'dsh-hanlin'))
