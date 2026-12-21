"""Run offline. No GitHub requests, registry writes or deployment access."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, call

spec = importlib.util.spec_from_file_location('release', Path(__file__).with_name('ghcr-release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.sha = '1' * 40
        self.data = dict(repository=release.REPO, ref=release.MAIN, sha=self.sha,
                         candidate='rc-123-1', app='sha256:' + '2' * 64, risk='sha256:' + '3' * 64)
        self.env = dict(GITHUB_REPOSITORY=release.REPO, GITHUB_REF=release.MAIN, GITHUB_SHA=self.sha,
                        GITHUB_ACTOR='speedxcc', GITHUB_TRIGGERING_ACTOR='speedxcc',
                        GITHUB_EVENT_NAME='workflow_dispatch', GITHUB_RUN_ID='123', GITHUB_RUN_ATTEMPT='1',
                        RUN_ID='123', ATTEMPT='1', CONFIRMATION='APPROVE ' + self.sha,
                        APP_DIGEST=self.data['app'], RISK_DIGEST=self.data['risk'])
        context = patch.dict(os.environ, self.env)
        context.start()
        self.addCleanup(context.stop)

    def test_build_never_updates_production(self):
        for ref, alias in [(release.DEV, 'risk-dev'), (release.MAIN, 'risk-staging')]:
            with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, GITHUB_REF=ref, RUNNER_TEMP=d), \
                    patch.object(release, 'verify_images'), patch.object(release, 'read', return_value=self.sha), \
                    patch.object(release, 'tag') as tag, patch.object(release, 'summary'):
                release.main('candidate')
                self.assertEqual([x.args[2] for x in tag.call_args_list], ['rc-123-1', 'rc-123-1', alias])
                self.assertEqual(release.json.loads((Path(d) / 'candidate.json').read_text()), {**self.data, 'ref': ref})

    def test_approval_fails_closed(self):
        for key, value in [('GITHUB_ACTOR', 'other'), ('GITHUB_TRIGGERING_ACTOR', 'other'),
                           ('GITHUB_EVENT_NAME', 'push'), ('GITHUB_RUN_ATTEMPT', '2'),
                           ('GITHUB_REF', release.DEV), ('CONFIRMATION', 'APPROVE'), ('RUN_ID', '../1')]:
            with patch.dict(os.environ, {key: value}), patch.object(release, 'api') as api, self.assertRaises(SystemExit):
                release.main('promote')
            api.assert_not_called()

    def test_only_current_successful_main_build(self):
        repo = dict(full_name=release.REPO)
        good = dict(repository=repo, head_repository=repo, path='.github/workflows/release-ghcr.yml',
                    id=123, run_attempt=1, head_branch='main', head_sha=self.sha, event='push',
                    status='completed', conclusion='success')
        release.verify_run(good, '123', '1', self.sha)
        for key, value in [('conclusion', 'failure'), ('head_branch', 'feature'), ('run_attempt', 2),
                           ('path', 'other'), ('head_sha', '0' * 40), ('event', 'pull_request')]:
            with self.assertRaises(SystemExit):
                release.verify_run({**good, key: value}, '123', '1', self.sha)
        for key, value in [('app', 'latest'), ('ref', release.DEV), ('candidate', 'rc-456-1')]:
            with self.assertRaises(SystemExit):
                release.verify_manifest({**self.data, key: value}, 'rc-123-1', release.MAIN, self.sha)

    def test_promote_exact_digest_after_rechecking(self):
        with patch.object(release, 'approved', return_value=self.data) as approve, \
                patch.object(release, 'verify_images') as verify, patch.object(release, 'tag') as tag, \
                patch.object(release, 'summary'):
            release.main('promote')
            self.assertEqual(approve.call_count, 2)
            verify.assert_called_once_with(self.data)
            self.assertEqual(tag.call_args_list, [call(release.APP, self.data['app'], t)
                                                  for t in ('risk-stable', 'latest')])
            tag.reset_mock()
            approve.side_effect = [self.data, {**self.data, 'risk': 'changed'}]
            with self.assertRaises(SystemExit):
                release.main('promote')
            tag.assert_not_called()


if __name__ == '__main__':
    unittest.main()
