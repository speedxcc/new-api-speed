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
                        GITHUB_EVENT_NAME='push', BEFORE='7'*40, GITHUB_RUN_ID='123', GITHUB_RUN_ATTEMPT='1',
                        RUN_ID='123', ATTEMPT='1', CONFIRMATION='APPROVE ' + self.sha,
                        APP_DIGEST=self.data['app']['digest'], RISK_DIGEST=self.data['risk']['digest'])
        context = patch.dict(os.environ, self.env)
        context.start()
        self.addCleanup(context.stop)

    def test_build_never_updates_production(self):
        for ref, aliases in [(release.DEV, ('dev', 'risk-dev'))]:
            with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, GITHUB_REF=ref, RUNNER_TEMP=d), \
                    patch.object(release, 'verify_images'), patch.object(release, 'read', return_value=self.sha), \
                    patch.object(release, 'tag') as tag, patch.object(release, 'summary'), \
                    patch.object(release, 'smoke'), patch.object(release, 'create_index', side_effect=lambda d: d.update(index=self.data['index'])):
                release.main('candidate')
                release.main('publish')
                self.assertEqual([x.args[2:] for x in tag.call_args_list],
                                 [('rc-123-1', 'sha-' + self.sha), ('sha-' + self.sha,), aliases])
                self.assertEqual(tag.call_args.args[:2], (release.APP, self.data['index']))
                expected = {**self.data, 'ref': ref, 'tools': release.tools_hash(), 'parent': '7'*40, 'promotion':'reuse-v1'}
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
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, GITHUB_REF=release.DEV, RUNNER_TEMP=d, APP_DIGEST='',
                                                            APP_BASE=release.json.dumps(old)), \
                patch.object(release, 'verify_images') as verify, patch.object(release, 'smoke'), patch.object(release, 'create_index',
                    side_effect=lambda data: data.update(index=self.data['index'])), \
                patch.object(release, 'summary'), patch.object(release, 'tag'):
            release.main('candidate')
            self.assertEqual(verify.call_args.args[0]['app'], old)
            self.assertEqual(verify.call_args.args[0]['risk'], self.data['risk'])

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
        dev = dict(context=release.DEV_CHECK, description='rc-32-1 · N100 6/6 通过 · ' + self.data['index'], state='success',
                   creator=dict(login='speedxcc'), target_url=release.run_url('rc-32-1'), updated_at=ci['updated_at'])

        def check(tree='same', changes='web/foo'):
            with patch.object(release, 'api', side_effect=[{'object': {'sha': self.sha}}, [pr], pr,
                                                          {'workflow_runs': [ci]}, [dev], run]), \
                    patch.object(release, 'read', side_effect=[base+' '+head, tree, 'same', changes]):
                return release.review_merge(self.sha, base)
        self.assertEqual(check(), (2, head, 'rc-32-1', self.data['index']))
        with patch.dict(ci, pull_requests=[]):
            self.assertEqual(check(), (2, head, 'rc-32-1', self.data['index']))
            with patch.dict(ci, display_title='CI PR #2 opened main@' + base):
                self.assertEqual(check(), (2, head, 'rc-32-1', self.data['index']))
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
                              (ci, 'pull_requests', [dict(number=9)]), (dev, 'description', 'rc-32-1 · N100 6/6 通过'), (dev, 'state', 'pending'), (run, 'run_attempt', 2)]:
            with patch.dict(obj, {key: bad}), self.assertRaises(SystemExit):
                check()
        with self.assertRaises(SystemExit):
            check(tree='conflict')
        with self.assertRaises(SystemExit):
            check(changes='model/user.go')

    def test_pr_and_promotion_review_only_the_exact_config_transition(self):
        before = '778ef1e9b77a0db1c82bdce360d979f983fee806'
        failed = 'e2ad09dac8ea805d7e3dea6b4cbf41f434d4bd55'
        old = '100644 blob 5673de20698697ce9b930eefd7bfa514fd515bb8\tmodel/option.go'
        new = '100644 blob bd323803e4a64b43742dec866f3d85f8804f8811\tmodel/option.go'
        path = 'model/option.go\0'
        with patch.dict(os.environ, TARGET=failed, GITHUB_EVENT_NAME='pull_request'), \
                patch.object(release, 'read', side_effect=[path, old, new, 'scripts/ghcr-release.py\0']) as git:
            release.main('review-changes')
            self.assertIn(before, git.call_args_list[0].args)
            self.assertIn(self.sha, git.call_args_list[0].args)
            self.assertIn(failed, git.call_args_list[-1].args)
        with patch.object(release, 'read', side_effect=['', path]), \
                self.assertRaisesRegex(SystemExit, 'Review DB migration'):
            release.review_changes(failed, self.sha)
        for left, right in [(old, new.replace('100644', '120000')), (new, old), ('', new),
                            (old, ''), (old, new.replace('bd3238', 'aaaaaa'))]:
            with self.subTest(left=left, right=right), \
                    patch.object(release, 'read', side_effect=[path, left, right]), \
                    self.assertRaisesRegex(SystemExit, 'Review DB migration'):
                release.review_changes(before, failed)
        for other in ['model/user.go', 'schema.SQL', 'scripts/migration.go', 'model/line\nbreak.go']:
            with self.subTest(other=other), \
                    patch.object(release, 'read', side_effect=[path + other + '\0', old, new]), \
                    self.assertRaisesRegex(SystemExit, 'Review DB migration'):
                release.review_changes(before, failed)

    def test_scope(self):
        for path, scope in [('web/src/a.ts', {'frontend'}), ('service/user.go', {'backend'}),
                            ('services/sf-risk/store.mjs', {'worker'}), ('README.md', set()),
                            ('deploy/sf-risk/ops/test_deploy.py', {'tools'})]:
            self.assertEqual(release.test_scope([path]), scope)
        self.assertEqual(release.test_scope(['web/src/a.ts', 'router/a.go']), {'frontend', 'backend'})
        for path in ('.github/workflows/ci.yml', 'contracts/legacy', 'services/sf-risk/gateway.mjs', 'Dockerfile'):
            self.assertEqual(release.test_scope([path]), {'frontend','backend','worker','tools'})

    def test_promote_only_verified_development_digest_pair(self):
        head = '8' * 40
        source = dict(self.data, ref=release.DEV, sha=head, candidate='rc-456-1', promotion='reuse-v1',
                      e2e='n100-native-v1', tools=release.tools_hash())
        proof = (4, head, source['candidate'], source['index'])
        with tempfile.TemporaryDirectory() as dest, patch.dict(os.environ, RUNNER_TEMP=dest), \
                patch.object(release, 'review_merge', return_value=proof) as review, \
                patch.object(release, 'download', return_value=source), patch.object(release, 'check_index'), \
                patch.object(release, 'api', return_value={'object': {'sha': self.sha}}), \
                patch.object(release, 'inspect_digest', side_effect=lambda ref: source['risk']['digest']
                             if ref.startswith(release.RISK) else source['index']), \
                patch.object(release, 'create_index', side_effect=lambda x: x.update(index='sha256:'+'f'*64)), \
                patch.object(release, 'verify_images') as pull, patch.object(release, 'smoke') as smoke, \
                patch.object(release, 'tag') as tag, patch.object(release, 'summary'):
            release.main('promote-pair')
            self.assertEqual(review.call_count, 2)
            pull.assert_not_called()
            smoke.assert_not_called()
            saved = release.json.loads((Path(dest)/'candidate.json').read_text())
            self.assertEqual(saved['source'], dict(pr=4, sha=head, candidate='rc-456-1', index=source['index']))
            self.assertEqual(saved['sha'], self.sha)
            self.assertEqual(saved['ref'], release.MAIN)
            for key in ('app','risk'):
                self.assertEqual(saved[key], source[key])
            self.assertEqual(tag.call_args_list[-2:], [
                call(release.APP, saved['index'], 'stable','risk-stable','latest'),
                call(release.APP, saved['index'], 'auto-approved')])
            tag.reset_mock()
            for changes in [dict(GITHUB_ACTOR='other'),dict(GITHUB_TRIGGERING_ACTOR='other'),
                            dict(GITHUB_EVENT_NAME='workflow_dispatch'),dict(GITHUB_REF=release.DEV)]:
                with patch.dict(os.environ, **changes), self.assertRaises(SystemExit):
                    release.main('promote-pair')
            for changes in [dict(promotion='old'),dict(tools='other'),dict(index='sha256:'+'0'*64),
                            dict(sha='0'*40),dict(ref=release.MAIN),dict(candidate='rc-456-2')]:
                with patch.dict(source, **changes), self.assertRaises(SystemExit):
                    release.main('promote-pair')
            review.side_effect = [proof, (5, *proof[1:])]
            with self.assertRaises(SystemExit):
                release.main('promote-pair')
            tag.assert_not_called()

    def test_main_cannot_build_or_manually_promote(self):
        for action in ('candidate','publish','plan','promote','request'):
            with self.assertRaises(SystemExit):
                release.main(action)


if __name__ == '__main__':
    unittest.main()
