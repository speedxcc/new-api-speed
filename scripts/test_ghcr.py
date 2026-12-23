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
                         candidate='rc-123-1', schema=2, contract=release.CONTRACT,
                         index='sha256:' + '4' * 64,
                         app=dict(revision=self.sha, digest='sha256:' + '2' * 64),
                         risk=dict(revision=self.sha, digest='sha256:' + '3' * 64))
        self.env = dict(GITHUB_REPOSITORY=release.REPO, GITHUB_REF=release.MAIN, GITHUB_SHA=self.sha,
                        GITHUB_ACTOR='speedxcc', GITHUB_TRIGGERING_ACTOR='speedxcc',
                        GITHUB_EVENT_NAME='workflow_dispatch', GITHUB_RUN_ID='123', GITHUB_RUN_ATTEMPT='1',
                        RUN_ID='123', ATTEMPT='1', CONFIRMATION='APPROVE ' + self.sha,
                        APP_DIGEST=self.data['app']['digest'], RISK_DIGEST=self.data['risk']['digest'])
        context = patch.dict(os.environ, self.env)
        context.start()
        self.addCleanup(context.stop)

    def test_build_never_updates_production(self):
        for ref, aliases in [('refs/heads/develop', ('dev', 'risk-dev')),
                             ('refs/heads/main', ('staging', 'risk-staging'))]:
            with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, GITHUB_REF=ref, RUNNER_TEMP=d), \
                    patch.object(release, 'verify_images'), patch.object(release, 'read', return_value=self.sha), \
                    patch.object(release, 'tag') as tag, patch.object(release, 'summary'), \
                    patch.object(release, 'smoke'), patch.object(release, 'create_index', side_effect=lambda d: d.update(index=self.data['index'])):
                release.main('candidate')
                release.main('publish')
                self.assertEqual([x.args[2:] for x in tag.call_args_list],
                                 [('rc-123-1', 'sha-' + self.sha), ('sha-' + self.sha,), aliases])
                self.assertEqual(tag.call_args.args[:2], (release.APP, self.data['index']))
                expected = {**self.data, 'ref': ref}
                if ref == 'refs/heads/develop':
                    expected['e2e'] = 'n100-native-v1'
                self.assertEqual(release.json.loads((Path(d) / 'candidate.json').read_text()), expected)

    def test_plan_across_unreleased_commits_and_deleted_files(self):
        import subprocess
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            def git(*args):
                return subprocess.check_output(['git', '-C', str(path), *args], text=True).strip()
            def commit():
                git('add', '-A')
                git('-c', 'user.name=localtest', '-c', 'user.email=local@test.invalid',
                    'commit', '-qm', 'fixture')
                return git('rev-parse', 'HEAD')
            git('init', '-q')
            risk = path/'services/sf-risk/rule.mjs'
            risk.parent.mkdir(parents=True)
            risk.write_text('original')
            base = commit()
            risk.unlink()
            commit()
            (path/'README.md').write_text('docs')
            head = commit()
            run = dict(head_branch='main', head_repository={'full_name': release.REPO},
                       path='.github/workflows/release-ghcr.yml', event='push', conclusion='success',
                       id=123, run_attempt=1, head_sha=base)
            out = path/'result'
            old = Path.cwd()
            try:
                os.chdir(path)
                with patch.dict(os.environ, GITHUB_EVENT_NAME='push', GITHUB_OUTPUT=str(out)), \
                        patch.object(release, 'api', return_value={'workflow_runs': [run]}), \
                        patch.object(release, 'download', return_value={**self.data, 'sha': base}):
                    release.plan(release.MAIN, head)
                result = dict(line.split('=', 1) for line in out.read_text().splitlines())
                self.assertEqual((result['app'], result['risk']), ('false', 'true'))
                self.assertEqual(release.json.loads(result['app_base']), self.data['app'])
            finally:
                os.chdir(old)

    def test_module_selection(self):
        for files, expected in [
                (['docs/setup.md', 'services/sf-risk/README.md'], set()),
                (['services/sf-risk/worker.mjs'], {'risk'}),
                (['web/src/app.tsx'], {'app'}),
                (['deploy/sf-risk/ops/deploy.py'], {'tools'}),
                (['services/sf-risk/admin.mjs', 'controller/user.go'], {'app', 'risk'}),
                (['controller/risk_center.go'], {'app', 'risk'}),
                (['deploy/sf-risk/ops/contract.json'], {'app', 'risk'}),
                (['unknown'], {'app', 'risk'})]:
            self.assertEqual(release.classify(files), expected)

    def test_reuse_preserves_original_revision(self):
        old = {**self.data['app'], 'revision': 'b' * 40}
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, RUNNER_TEMP=d, APP_DIGEST='',
                                                            APP_BASE=release.json.dumps(old)), \
                patch.object(release, 'verify_images') as verify, patch.object(release, 'smoke'), patch.object(release, 'create_index',
                    side_effect=lambda data: data.update(index=self.data['index'])), \
                patch.object(release, 'summary'), patch.object(release, 'tag'):
            release.main('candidate')
            self.assertEqual(verify.call_args.args[0]['app'], old)
            self.assertEqual(verify.call_args.args[0]['risk'], self.data['risk'])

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
                patch.object(release, 'summary'), patch.object(release, 'check_index'):
            release.main('promote')
            self.assertEqual(approve.call_count, 2)
            verify.assert_called_once_with(self.data)
            self.assertEqual(tag.call_args_list, [
                call(release.APP, self.data['index'], 'stable', 'risk-stable'),
                call(release.APP, self.data['index'], 'latest')])
            tag.reset_mock()
            approve.side_effect = [self.data, {**self.data, 'risk': 'changed'}]
            with self.assertRaises(SystemExit):
                release.main('promote')
            tag.assert_not_called()


    def test_owner_merge_requires_tested_tree_ci_and_development_status(self):
        head, base = '6' * 40, '7' * 40
        repo = dict(full_name=release.REPO)
        pr = dict(merged=True, merged_by=dict(login='speedxcc'), merge_commit_sha=self.sha,
                  head=dict(sha=head, ref='develop', repo=repo), base=dict(ref='main', repo=repo),
                  created_at='2026-12-23T09:00:00Z', merged_at='2026-12-23T11:00:00Z', number=2)
        ci = dict(id=31, status='completed', display_title='CI PR #2 synchronize main@' + base,
                  head_sha=head, head_branch='develop', head_repository=repo, event='pull_request',
                  path='.github/workflows/ci.yml', pull_requests=[dict(number=2)], conclusion='success',
                  created_at='2026-12-23T10:00:00Z', updated_at='2026-12-23T10:59:00Z')
        run = dict(ci, id=32, run_attempt=1, event='push', path='.github/workflows/release-ghcr.yml')
        dev = dict(context=release.DEV_CHECK, description='rc-32-1 · N100 6/6 通过', state='success',
                   creator=dict(login='speedxcc'), target_url=release.run_url('rc-32-1'), updated_at=ci['updated_at'])

        def check(tree='same', changes='web/foo'):
            with patch.object(release, 'api', side_effect=[{'object': {'sha': self.sha}}, [pr], pr,
                                                          {'workflow_runs': [ci]}, [dev], run]), \
                    patch.object(release, 'read', side_effect=[base+' '+head, tree, 'same', changes]):
                return release.review_merge(self.sha, base)
        self.assertEqual(check(), 2)
        with patch.dict(ci, pull_requests=[]):
            self.assertEqual(check(), 2)
            with patch.dict(ci, display_title='CI PR #2 opened main@' + base):
                self.assertEqual(check(), 2)
            for title in ('some PR name', 'CI PR #42 opened main@' + base, 'CI PR #2 closed main@' + base,
                          'CI PR #2 synchronize main@' + head):
                with patch.dict(ci, display_title=title), self.assertRaises(SystemExit):
                    check()
            for key, value in [('head_sha', base), ('head_branch', 'main'), ('status', 'in_progress'),
                               ('created_at', '2026-12-23T07:00:00Z'), ('created_at', pr['merged_at'])]:
                with patch.dict(ci, {key: value}), self.assertRaises(SystemExit):
                    check()
            # The later closed run must not mask or replace the pre-merge result.
            closed = dict(ci, id=33, created_at=pr['merged_at'], conclusion='success')
            release.verify_pr_ci([closed, ci], pr, base)
            failed = dict(ci, id=32, conclusion='failure')
            with self.assertRaises(SystemExit):
                release.verify_pr_ci([ci, closed, failed], pr, base)
        for obj, key, bad in [(pr['merged_by'], 'login', 'other'), (pr['head'], 'ref', 'other'),
                              (ci, 'conclusion', 'failure'), (ci, 'updated_at', '2026-12-24'),
                              (ci, 'pull_requests', [dict(number=9)]), (dev, 'state', 'pending'), (run, 'run_attempt', 2)]:
            with patch.dict(obj, {key: bad}), self.assertRaises(SystemExit):
                check()
        with self.assertRaises(SystemExit):
            check(tree='conflict')
        with self.assertRaises(SystemExit):
            check(changes='model/user.go')

    def test_automatic_production_receipt_is_last(self):
        data = dict(self.data, tools=release.tools_hash(), parent='7' * 40)
        good = dict(release.proof(data), state='success', creator={'login': 'speedxcc'})
        with patch.dict(os.environ, GITHUB_EVENT_NAME='push', BEFORE=data['parent']), \
                patch.object(release, 'download', return_value=data), patch.object(release, 'check_index'), \
                patch.object(release, 'review_merge', return_value=2), patch.object(release, 'summary'), \
                patch.object(release, 'inspect_digest', return_value=data['index']), \
                patch.object(release, 'current_status', return_value=good) as status, \
                patch.object(release, 'verify_images'), patch.object(release, 'tag') as tag:
            release.main('automatic')
            self.assertEqual(tag.call_args_list, [
                call(release.APP, data['index'], 'stable', 'risk-stable', 'latest'),
                call(release.APP, data['index'], 'auto-approved')])
            tag.reset_mock()
            for change in [dict(state='failure'), dict(creator={'login': 'other'}), dict(description='stale'),
                           dict(target_url='https://example.invalid'), dict(state='pending')]:
                status.side_effect = [good, dict(good, **change)]
                with self.assertRaises(SystemExit):
                    release.main('automatic')
                tag.assert_not_called()
            status.side_effect = None
            for env in [dict(GITHUB_RUN_ATTEMPT='2'), dict(GITHUB_ACTOR='other'), dict(GITHUB_REF=release.DEV),
                        dict(BEFORE='3'*40), dict(GITHUB_EVENT_NAME='workflow_dispatch')]:
                with patch.dict(os.environ, **env), self.assertRaises(SystemExit):
                    release.main('automatic')
                tag.assert_not_called()

    def test_pending_must_match_request(self):
        pending = dict(release.proof(self.data), state='pending', creator={'login': 'github-actions[bot]'})
        self.assertLessEqual(len(pending['description']), 140)
        with patch.object(release, 'current_status', return_value=pending):
            self.assertEqual(release.stage_state(self.data), 'pending')
            with self.assertRaises(SystemExit):
                release.stage_state(dict(self.data, index='sha256:' + '0' * 64))


if __name__ == '__main__':
    unittest.main()
