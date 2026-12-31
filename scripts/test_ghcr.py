"""Run offline. No GitHub requests, registry writes or deployment access."""
import importlib.util
import os
from pathlib import Path
import subprocess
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
                        MODEL_REVIEW_OVERRIDE='',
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

    def test_created_index_retries_tag_and_raw_digest_without_republishing(self):
        data = self.data.copy()
        digest = data.pop('index')
        tag = release.APP + ':' + data['candidate']
        ref = release.APP + '@' + digest
        raw = release.json.dumps({'mediaType': 'application/vnd.oci.image.index.v1+json',
                                  'annotations': {release.ANNOTATION: release.json.dumps(data)}})
        responses = [subprocess.CalledProcessError(1, 'docker', stderr=f'ERROR: {tag}: not found\n'),
                     'Digest: ' + digest,
                     subprocess.CalledProcessError(1, 'docker', stderr=f'ERROR: {ref}: not found\n'), raw]
        with patch.object(subprocess, 'run') as push, \
                patch.object(subprocess, 'check_output', side_effect=responses) as inspect, \
                patch.object(release.time, 'sleep') as sleep:
            release.create_index(data)
        self.assertEqual(data, self.data)
        push.assert_called_once()
        self.assertEqual([c.args[0][4:] for c in inspect.call_args_list],
                         [[tag], [tag], ['--raw', ref], ['--raw', ref]])
        self.assertEqual(sleep.call_args_list, [call(2), call(2)])

    def test_new_tag_recovers_from_temporary_registry_failures(self):
        digest = self.data['index']
        errors = [subprocess.TimeoutExpired('docker', 15),
                  subprocess.CalledProcessError(1, 'docker', stderr='net/http: TLS handshake timeout'),
                  subprocess.CalledProcessError(1, 'docker', stderr='unexpected status: 503 Service Unavailable'),
                  subprocess.CalledProcessError(1, 'docker', stderr='429 Too Many Requests')]
        with patch.object(subprocess, 'run') as push, \
                patch.object(subprocess, 'check_output', side_effect=[*errors, 'Digest: ' + digest]), \
                patch.object(release.time, 'sleep') as sleep:
            release.tag(release.APP, digest, 'stable')
        push.assert_called_once()
        self.assertEqual(sleep.call_args_list, [call(2), call(4), call(8), call(16)])

    def test_no_approval_when_stable_tag_remains_unreadable(self):
        source = dict(self.data, ref=release.DEV, candidate='rc-456-1', tools=release.tools_hash())
        missing = subprocess.CalledProcessError(1, 'docker', stderr='ERROR: ghcr.io/speedxcc/new-api-speed:stable: not found')
        responses = ['Digest: ' + source['risk']['digest']] * 2 + ['Digest: ' + source['index']] + [missing] * 6
        with patch.object(release, 'approved_source', return_value=(7, source)), \
                patch.object(release, 'create_index', side_effect=lambda d: d.update(index=source['index'])), \
                patch.object(subprocess, 'run') as push, patch.object(subprocess, 'check_output', side_effect=responses), \
                patch.object(release.time, 'sleep') as sleep, self.assertRaisesRegex(SystemExit, 'stable after 6 attempts'):
            release.main('promote-pair')
        self.assertEqual(sleep.call_args_list, [call(2), call(4), call(8), call(16), call(30)])
        self.assertEqual(push.call_count, 3)
        self.assertIn(release.APP + ':stable', push.call_args.args[0])
        for write in push.call_args_list:
            self.assertNotIn(release.APP + ':auto-approved', write.args[0])

    def test_permanent_failures_and_mismatches_never_retry(self):
        for message in ['401 Unauthorized', '403 Forbidden', 'denied: manifest unknown',
                        'insufficient_scope: not found', 'unknown flag: --raw']:
            error = subprocess.CalledProcessError(1, 'docker', stderr=message)
            with self.subTest(message=message), patch.object(subprocess, 'run'), \
                    patch.object(subprocess, 'check_output', side_effect=error) as inspect, \
                    patch.object(release.time, 'sleep') as sleep, self.assertRaisesRegex(SystemExit, 'not retryable'):
                release.tag(release.APP, self.data['index'], 'stable')
            inspect.assert_called_once()
            sleep.assert_not_called()
        for output, reason in [('Digest: ' + self.data['app']['digest'], 'Digest changed'), ('bad output', 'No digest')]:
            with patch.object(subprocess, 'run'), patch.object(subprocess, 'check_output', return_value=output), \
                    patch.object(release.time, 'sleep') as sleep, self.assertRaisesRegex(SystemExit, reason):
                release.tag(release.APP, self.data['index'], 'auto-approved')
            sleep.assert_not_called()

    def test_wrong_release_manifest_blocks_immediately_after_retry(self):
        data = self.data.copy()
        digest = data.pop('index')
        wrong = dict(data, candidate='rc-123-2')
        raw = release.json.dumps({'mediaType': 'application/vnd.oci.image.index.v1+json',
                                  'annotations': {release.ANNOTATION: release.json.dumps(wrong)}})
        missing = subprocess.CalledProcessError(1, 'docker', stderr='MANIFEST_UNKNOWN')
        with patch.object(subprocess, 'run') as push, \
                patch.object(subprocess, 'check_output', side_effect=['Digest: ' + digest, missing, raw]), \
                patch.object(release.time, 'sleep') as sleep, self.assertRaisesRegex(SystemExit, 'Index and artifact differ'):
            release.create_index(data)
        push.assert_called_once()
        sleep.assert_called_once_with(2)

    def test_existing_candidate_read_fails_immediately(self):
        missing = subprocess.CalledProcessError(1, 'docker', stderr='ERROR: existing candidate: not found')
        with patch.object(subprocess, 'check_output', side_effect=missing) as inspect, \
                patch.object(release.time, 'sleep') as sleep, self.assertRaises(subprocess.CalledProcessError):
            release.check_index(self.data)
        inspect.assert_called_once()
        sleep.assert_not_called()

    def test_plan_across_unreleased_commits_and_deleted_files(self):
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
                (['scripts/update-vps.sh'], {'tools'}),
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
            entry = '100644 blob ' + 'a' * 40 + '\tmodel/user.go'
            with patch.object(release, 'api', side_effect=[{'object': {'sha': self.sha}}, [pr], pr,
                                                          {'workflow_runs': [ci]}, [dev], run]), \
                    patch.object(release, 'read', side_effect=[base+' '+head, tree, 'same', changes, '', entry]):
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
        for value in ('', base + ':' + self.sha, head + ':' + base):
            with patch.dict(os.environ, MODEL_REVIEW_OVERRIDE=value), self.assertRaisesRegex(SystemExit, 'model/user.go'):
                check(changes='model/user.go')
        with patch.dict(os.environ, MODEL_REVIEW_OVERRIDE=base + ':' + head):
            self.assertEqual(check(changes='model/user.go'), (2, head, 'rc-32-1', self.data['index']))
            for obj, key, bad in [(pr['merged_by'], 'login', 'other'), (ci, 'conclusion', 'failure'),
                                  (dev, 'state', 'failure'), (run, 'head_sha', base)]:
                with patch.dict(obj, {key: bad}), self.assertRaises(SystemExit):
                    check(changes='model/user.go')
            with self.assertRaisesRegex(SystemExit, 'tested tree'):
                check(tree='conflict', changes='model/user.go')

    def test_pr_and_promotion_review_only_the_exact_config_transition(self):
        before = '778ef1e9b77a0db1c82bdce360d979f983fee806'
        failed = 'e2ad09dac8ea805d7e3dea6b4cbf41f434d4bd55'
        old = '100644 blob 5673de20698697ce9b930eefd7bfa514fd515bb8\tmodel/option.go'
        new = '100644 blob bd323803e4a64b43742dec866f3d85f8804f8811\tmodel/option.go'
        path = 'model/option.go\0'
        head = '6' * 40
        parents = [failed + ' ' + head, 'same', 'same']
        with patch.dict(os.environ, TARGET=failed, SOURCE=head, GITHUB_EVENT_NAME='pull_request',
                        GITHUB_BASE_REF='main', GITHUB_HEAD_REF='develop'), \
                patch.object(release, 'read', side_effect=parents + [path, old, new, 'scripts/ghcr-release.py\0']) as git:
            release.main('review-changes')
            self.assertIn(before, git.call_args_list[3].args)
            self.assertIn(self.sha, git.call_args_list[3].args)
            self.assertIn(failed, git.call_args_list[-1].args)
        with patch.dict(os.environ, MODEL_REVIEW_OVERRIDE=failed + ':' + head), \
                patch.object(release, 'read', side_effect=parents + [path, new, old, '']), \
                patch.object(release, 'option_defaults_only', return_value=False), \
                self.assertRaisesRegex(SystemExit, 'Review DB migration'):
            release.review_changes(failed, self.sha, source=head)
        with patch.object(release, 'read', side_effect=['', path, new, old]), \
                patch.object(release, 'option_defaults_only', return_value=False), \
                self.assertRaisesRegex(SystemExit, 'Review DB migration'):
            release.review_changes(failed, self.sha)
        for left, right in [(old, new.replace('100644', '120000')), (new, old), ('', new),
                            (old, ''), (old, new.replace('bd3238', 'aaaaaa'))]:
            with self.subTest(left=left, right=right), \
                    patch.object(release, 'read', side_effect=[path, left, right]), \
                    patch.object(release, 'option_defaults_only', return_value=False), \
                    self.assertRaisesRegex(SystemExit, 'Review DB migration'):
                release.review_changes(before, failed)
        for other in ['model/user.go', 'schema.SQL', 'scripts/migration.go', 'model/line\nbreak.go']:
            with self.subTest(other=other), \
                    patch.object(release, 'read', side_effect=[path + other + '\0', old, new, '', new]), \
                    self.assertRaisesRegex(SystemExit, 'Review DB migration'):
                release.review_changes(before, failed)

    def test_only_separate_literal_new_tables_and_nonunique_indexes_are_additive(self):
        boundary = b"\n  const run=(q,...args)=>db.prepare(q).run(...args)\n"
        original = b"existing DDL" + boundary + b"old logic"
        def add(statement):
            return original.replace(boundary, b"\n  db.exec('" + statement + b"')" + boundary)
        for statement in [b"CREATE TABLE IF NOT EXISTS slots(id INTEGER PRIMARY KEY,name TEXT NOT NULL)",
                          b"CREATE INDEX IF NOT EXISTS lookup ON slots(id, name)"]:
            self.assertTrue(release.additive_store(original, add(statement)))
            for old in (b"existing DDL", b"old logic"):
                self.assertFalse(release.additive_store(original, add(statement).replace(old, b"modified")))
        for statement in (b"DROP TABLE events", b"ALTER TABLE events ADD COLUMN x TEXT",
                          b"CREATE UNIQUE INDEX IF NOT EXISTS idx ON slots(id)",
                          b"CREATE TABLE IF NOT EXISTS slots(id INTEGER);DELETE FROM events",
                          b"CREATE TABLE IF NOT EXISTS slots(id INTEGER)');evil('//",
                          b"CREATE TABLE IF NOT EXISTS slots(id INTEGER DEFAULT (random()))"):
            self.assertFalse(release.additive_store(original, add(statement)))

    def test_runtime_tool_hash_omits_only_nonruntime_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            ops = base / 'deploy/sf-risk/ops'
            ops.mkdir(parents=True)
            (base/'scripts').mkdir()
            (base/'scripts/deploy-risk.sh').touch()
            (ops.parent/'events.sql').touch()
            (ops/'deploy.py').touch()
            old = release.tools_hash(base)
            for name in ['README.md', 'test_deploy.py']:
                (ops/name).write_text('new docs or test')
                self.assertEqual(release.tools_hash(base), old)
            for name in ['settings.example.json','server.sh','contract.json','release_manifest.py','more/check.py']:
                item = ops/name
                item.parent.mkdir(exist_ok=True)
                item.write_text('runtime')
                self.assertNotEqual(release.tools_hash(base), old)
                item.unlink()

    def test_tools_archive_uses_committed_runtime_files_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            archive = base/'tools.tar.gz'
            ops = base/'deploy/sf-risk/ops'
            ops.mkdir(parents=True)
            (base/'scripts').mkdir()
            (base/'scripts/deploy-risk.sh').touch()
            (ops.parent/'events.sql').touch()
            (ops/'deploy.py').write_text('runtime')
            (ops/'README.md').write_text('documentation')
            (ops/'test_deploy.py').write_text('tests')
            subprocess.run(['git', 'init', '-q'], cwd=base, check=True)
            subprocess.run(['git', 'add', '.'], cwd=base, check=True)
            subprocess.run(['git', '-c', 'user.name=test', '-c', 'user.email=test@test.invalid',
                            'commit', '-qm', 'fixture'], cwd=base, check=True)
            release.package_tools(base, archive)
            with release.tarfile.open(archive) as tar:
                self.assertEqual({m.name for m in tar if m.isfile()},
                                 {'scripts/deploy-risk.sh', 'deploy/sf-risk/events.sql', 'deploy/sf-risk/ops/deploy.py'})
            (ops/'deploy.py').write_text('local edit')
            with self.assertRaisesRegex(SystemExit, 'differs'):
                release.package_tools(base, archive)

    def test_vps_compatibility_entry_only_forwards_read_only_checks(self):
        script = Path(__file__).resolve().parents[1] / 'scripts/update-vps.sh'
        # Use a private stub in place of the host interpreter. Never invoke the VPS puller.
        source = script.read_text().replace('/usr/bin/python3', 'echo')
        with tempfile.TemporaryDirectory() as tmp:
            def invoke(*args):
                return subprocess.run(['bash', '-c', source, 'update-vps.sh', *args], cwd=tmp,
                                      env={'PATH': '/usr/bin:/bin'}, capture_output=True, text=True)
            for cmd in ('status', 'healthcheck', 'preflight', 'check-tools'):
                result = invoke(cmd)
                self.assertEqual(result.returncode, 0)
                self.assertEqual(result.stdout.strip(), '-B /opt/speedfaster/production-pull/production_pull.py ' + cmd)
            for args in ([], ['latest'], ['poll'], ['status', 'poll'], ['--with-risk'], ['--with-risk', 'update']):
                result = invoke(*args)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stdout, '')

    def test_only_regular_lab_sql_is_exempt(self):
        for path,mode,allowed in [('services/sf-risk/lab/routes.sql','100644',True),
                                  ('services/sf-risk/lab/routes.sql','120000',False),
                                  ('services/sf-risk/lab/other/routes.sql','100644',False),
                                  ('deploy/sf-risk/routes.sql','100644',False)]:
            entry = mode + ' blob ' + 'b'*40 + '\t' + path
            with self.subTest(path=path,mode=mode), patch.object(release, 'read',side_effect=[path+'\0','',entry]):
                self.assertEqual(not list(release.review_range('a'*40,'c'*40)),allowed)

    def test_model_override_rejects_protected_changes_even_in_isolation(self):
        base, head = '7' * 40, '6' * 40
        parents = [base + ' ' + head, 'tree', 'tree']
        regular = '100644 blob ' + 'a' * 40
        link = '120000 blob ' + 'b' * 40
        for path, old, new in [
                ('model/user.go', regular, ''), ('model/user.go', regular, link),
                ('model/user.go', link, regular), ('model/extra.go', '', link),
                ('model/migration.go', '', regular), ('model/migrate.go', regular, regular),
                ('model/changes.SQL', '', regular), ('scripts/migration.go', '', regular),
                ('services/sf-risk/store.mjs', regular, regular)]:
            entries = [f'{entry}\t{path}' if entry else '' for entry in (old, new)]
            with self.subTest(path=path, old=old, new=new), \
                    patch.dict(os.environ, MODEL_REVIEW_OVERRIDE=base + ':' + head), \
                    patch.object(release, 'read', side_effect=parents + [path + '\0', *entries]), \
                    self.assertRaises(SystemExit) as denied:
                release.review_changes(base, self.sha, source=head)
            self.assertIn(path, str(denied.exception))
            self.assertNotIn('MODEL_REVIEW_OVERRIDE', str(denied.exception))

    def test_review_real_git_files_and_mixed_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            previous = Path.cwd()
            os.chdir(directory)
            try:
                def git(*args):
                    return subprocess.check_output(['git', *args], text=True).strip()

                def commit():
                    git('add', '-A')
                    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
                    return git('rev-parse', 'HEAD')

                git('init', '-q')
                for folder in ('model', 'docs', 'services/sf-risk', 'deploy/sf-risk'):
                    Path(folder).mkdir(parents=True)
                option = Path('model/option.go')
                original = ('package model\ntype Option struct { Key string }\nfunc InitOptionMap() {\n'
                            '\tcommon.OptionMap["Title"] = "old"\n\tload()\n}\n')
                option.write_text(original)
                Path('model/user.go').write_text('package model')
                base = commit()
                option.write_text(original.replace('"old"', '"new"\n\tcommon.OptionMap["Origin"] = ""'))
                test = Path('model/option_migration_test.go')
                test.write_text('package model')
                Path('docs/migration.md').write_text('notes')
                safe = commit()
                release.review_changes(base, safe)
                release.review_changes(safe, base)

                def review_pr(source, override, target=safe, tree=None):
                    merge = git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
                                'commit-tree', (tree or source) + '^{tree}', '-p', target, '-p', source,
                                '-m', 'test merge')
                    with patch.dict(os.environ, GITHUB_EVENT_NAME='pull_request', GITHUB_BASE_REF='main',
                                    GITHUB_HEAD_REF='develop', TARGET=target, SOURCE=source, GITHUB_SHA=merge,
                                    MODEL_REVIEW_OVERRIDE=override):
                        release.main('review-changes')

                Path('model/user.go').write_text('package model\ntype User struct { ID int }')
                Path('model/quota.go').write_text('package model')
                source = commit()
                expected = safe + ':' + source
                for value in ('', 'true', '*', safe + ':*', expected[:-1], expected + '\n',
                              source + ':' + safe, base + ':' + source, safe + ':' + base):
                    with self.subTest(value=value), self.assertRaises(SystemExit) as denied:
                        review_pr(source, value)
                    self.assertIn(expected, str(denied.exception))
                    self.assertIn('model/user.go', str(denied.exception))
                    self.assertIn('model/quota.go', str(denied.exception))
                review_pr(source, expected)
                with self.assertRaisesRegex(SystemExit, 'tested tree'):
                    review_pr(source, expected, tree=safe)
                with self.assertRaisesRegex(SystemExit, 'MODEL_REVIEW_OVERRIDE'):
                    review_pr(source, expected, target=base)
                Path('docs/note.md').write_text('new head')
                with self.assertRaisesRegex(SystemExit, 'MODEL_REVIEW_OVERRIDE'):
                    review_pr(commit(), expected)

                test.unlink()
                test.symlink_to('user.go')
                Path('model/user.go').rename('model/user_test.go')
                option.write_text(original.replace('Key string', 'Key int').replace('"old"', '"changed"'))
                extra = ['docs/changes.SQL', 'deploy/sf-risk/events.sql', 'services/sf-risk/store.mjs',
                         'docs/migration.sh', 'model/upgrade.SQL', 'model/Migration.go', 'model/config.json']
                for name in extra:
                    Path(name).write_text('changed')
                mixed = commit()
                with self.assertRaises(SystemExit) as blocked:
                    release.review_changes(safe, mixed)
                for path in extra + [str(test), str(option), 'model/user.go']:
                    self.assertIn(path, str(blocked.exception))
                with self.assertRaises(SystemExit) as blocked:
                    review_pr(mixed, safe + ':' + mixed)
                for path in extra + [str(test), 'model/user.go']:
                    self.assertIn(path, str(blocked.exception))
                self.assertNotIn('MODEL_REVIEW_OVERRIDE', str(blocked.exception))
                for change in (original.replace('"old"', 'db.Exec("sql")'),
                               original.replace('load()', 'load()\n\tdb.AutoMigrate()')):
                    option.write_text(change)
                    with self.assertRaisesRegex(SystemExit, 'model/option.go'):
                        release.review_changes(safe, commit())
            finally:
                os.chdir(previous)

    def test_pr_waits_for_current_n100_and_checks_build_before_merge(self):
        base, rc = '7' * 40, 'rc-123-1'
        dev = dict(state='success', creator=dict(login='speedxcc'), target_url=release.run_url(rc),
                   description=f"{rc} · N100 6/6 通过 · {self.data['index']}")
        run = dict(id=123, run_attempt=1, head_sha=self.sha, head_branch='develop', event='push',
                   path='.github/workflows/release-ghcr.yml', conclusion='success',
                   head_repository=dict(full_name=release.REPO))
        develop = {'object': {'sha': self.sha}}
        main = {'object': {'sha': base}}

        def check():
            with patch.dict(os.environ, GITHUB_EVENT_NAME='pull_request', GITHUB_BASE_REF='main',
                            GITHUB_HEAD_REF='develop', TARGET=base, SOURCE=self.sha), \
                    patch.object(release, 'current_status', side_effect=[{}, {'state': 'pending'}, dev]), \
                    patch.object(release, 'api', side_effect=[run, develop, main]), patch.object(release.time, 'sleep'):
                release.main('review-development')

        check()
        for obj, change in [(dev, dict(state='failure')), (dev, dict(creator={'login': 'other'})),
                            (run, dict(head_sha=base)), (run, dict(conclusion='failure')), (run, dict(run_attempt=2)),
                            (develop, dict(object={'sha': base})), (main, dict(object={'sha': self.sha}))]:
            with patch.dict(obj, change), self.assertRaises(SystemExit):
                check()
        with patch.object(release, 'current_status', return_value={}), patch.object(release.time, 'sleep'), \
                self.assertRaisesRegex(SystemExit, 'No N100 result'):
            release.review_development(self.sha, base)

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
