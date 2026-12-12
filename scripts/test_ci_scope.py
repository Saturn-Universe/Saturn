import json
import os
import unittest
from unittest.mock import patch

import ci_scope


class VerificationScope(unittest.TestCase):
    def test_only_known_paths_reduce_coverage(self):
        docs = ['README.md', 'docs/themes.zh-CN.md']
        ui = ['apps/cli/src/tui.ts', 'apps/cli/src/__snapshots__/tui.test.ts.snap']
        self.assertEqual(ci_scope.classify(docs), 'docs')
        self.assertEqual(ci_scope.classify(docs + ui), 'tui')
        self.assertEqual(ci_scope.classify(['apps/cli/src/theme-library.test.ts']), 'tui')
        for path in ['apps/cli/src/repl.ts', 'apps/runtime-host/src/context-extensions.ts',
                     'packages/core/src/index.ts', 'pnpm-lock.yaml', 'docs/tool.py', '.github/workflows/verify.yml']:
            self.assertEqual(ci_scope.classify(ui + [path]), 'full', path)
        self.assertEqual(ci_scope.classify([]), 'full')
        self.assertEqual(ci_scope.plan('workflow_dispatch', 'base'), 'full')

    @patch.dict(os.environ, GITHUB_REPOSITORY='example/repo')
    @patch('ci_scope.output')
    def test_reuse_only_an_identical_verified_merge(self, output):
        run = {'display_title': 'Verify PR #42 against main @ base', 'head_sha': 'head',
               'pull_requests': [], 'html_url': 'run'}
        runs = json.dumps({'workflow_runs': [run]})
        output.side_effect = ['base head', 'tree', 'tree', runs]
        self.assertTrue(ci_scope.verified_merge('base'))
        output.side_effect = ['base head', 'tree', 'tree', runs.replace('@ base', '@ older')]
        self.assertFalse(ci_scope.verified_merge('base'))
        output.side_effect = ['base head', 'tree', 'tree', runs.replace('"head"', '"other"')]
        self.assertFalse(ci_scope.verified_merge('base'))
        output.side_effect = ['base head', 'tree', 'other']
        self.assertFalse(ci_scope.verified_merge('base'))
        output.side_effect = ['base']
        self.assertFalse(ci_scope.verified_merge('base'))
