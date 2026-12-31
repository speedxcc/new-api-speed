"""Offline checks. No Docker, network, live config or production file reads."""
import fcntl
import gzip
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deploy
import mysql_snapshot


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.c = deploy.load(deploy.OPS / 'settings.example.json')
        self.c['secrets']['SF_ROUTE_KEY'] = 'e'*64
        self.c['secrets']['OPERATOR_PW'] = 'test-operator-only'
        self.c['secrets']['READER_PW'] = 'test-reader-only'

    def pair(self):
        return dict(app=dict(digest='sha256:' + '1' * 64, revision='a' * 40),
                    risk=dict(digest='sha256:' + '2' * 64, revision='b' * 40),
                    sha='c' * 40, candidate='rc-1-1', ref=deploy.CHANNELS['risk-stable'],
                    schema=2, contract=deploy.CONTRACT,
                    repository='speedxcc/new-api-speed')

    def test_release_selection_pins_production_and_validates_source(self):
        data = self.pair()
        def index(d):
            return json.dumps({'mediaType': 'application/vnd.oci.image.index.v1+json',
                               'annotations': {'io.speedfaster.release': json.dumps(d)}})
        with patch.object(deploy, 'docker', return_value=index(data)) as docker:
            self.assertEqual(deploy.channel_manifest(self.c, data['sha']), data)
            self.assertTrue(docker.call_args.args[-1].endswith(':stable'))
            for tag in ('stable', 'risk-stable'):
                cfg = {**self.c, 'release_channel': tag}
                self.assertEqual(deploy.channel_manifest(cfg, data['sha']), data)
                self.assertTrue(docker.call_args.args[-1].endswith(':'+tag))
                with self.assertRaises(ValueError):
                    deploy.channel_manifest(cfg, 'a' * 40)
            with self.assertRaises(ValueError):
                deploy.channel_manifest(self.c, 'a' * 40)
            for channel in ('staging', 'dev', 'risk-staging', 'risk-dev'):
                docker.return_value = index({**data, 'ref': deploy.CHANNELS[channel]})
                deploy.channel_manifest({**self.c, 'release_channel': channel}, data['sha'])
                self.assertTrue(docker.call_args.args[-1].endswith(':sha-' + data['sha']))
            for change in [{'ref': deploy.CHANNELS['risk-dev']}, {'contract': {'api': 'v2'}},
                           {'schema': 1}, {'risk': {'digest': 'latest'}}]:
                docker.return_value = index({**data, **change})
                with self.assertRaises(ValueError):
                    deploy.channel_manifest(self.c)

    def test_historical_feature_ref_is_only_for_installed_development(self):
        old = dict(self.pair(),ref='refs/heads/feature/sub2api-risk-control',native_trace=True)
        self.assertEqual(deploy.validate_installed(old, 'refs/heads/develop')['ref'], old['ref'])
        with self.assertRaises(RuntimeError):
            deploy.validate_installed(old, 'refs/heads/main')
        for override in [dict(native_trace=False),dict(guard_enabled=True)]:
            with self.assertRaises(RuntimeError):
                deploy.validate_installed({**old, **override}, 'refs/heads/develop')
        for ref in [old['ref'], 'refs/heads/develop', 'refs/heads/main']:
            with self.assertRaises(ValueError):
                deploy.validate(old, ref)
        with patch.object(deploy, 'STORE', self.path), patch.object(deploy, 'docker', return_value='unix:///test'), \
                patch.dict(deploy.os.environ, {'DOCKER_HOST': ''}):
            tool = deploy.Deploy({**self.c, 'release_channel':'dev'})
            with patch.object(deploy, 'images', return_value=old), patch.object(tool, 'verify_active'):
                with self.assertRaisesRegex(RuntimeError,'joint update'):
                    tool.stage('image', risk_only=True)

    def test_shared_sha_requires_current_dev_rc(self):
        main = self.pair()
        dev = {**main, 'ref':deploy.CHANNELS['risk-dev'], 'candidate':'rc-2-1'}
        def index(data):
            return json.dumps({'mediaType':'application/vnd.oci.image.index.v1+json',
                               'annotations':{'io.speedfaster.release':json.dumps(data)}})
        c = {**self.c, 'release_channel':'dev'}
        with patch.object(deploy, 'docker', side_effect=map(index, [main,dev,dev])) as fetch:
            self.assertEqual(deploy.channel_manifest(c,dev['sha']), dev)
            self.assertTrue(fetch.call_args.args[-1].endswith(':rc-2-1'))
        for wrong in (main, {**dev,'candidate':'rc-3-1'}):
            with patch.object(deploy, 'docker', side_effect=map(index, [main,dev,wrong])):
                with self.assertRaises((ValueError,RuntimeError)):
                    deploy.channel_manifest(c,dev['sha'])

    def test_dynamic_feed_is_read_only_and_secret_stays_with_gateway(self):
        c=dict(self.c,targets='15:riskcase')
        manifest=deploy.overlay(c,self.path,'app','worker')
        gateway,risk=manifest['services']['new-api'],manifest['services']['risk']
        self.assertEqual(gateway['environment']['SF_ROUTE_KEY'],'${SF_DEPLOY_SF_ROUTE_KEY}')
        self.assertNotIn('e'*64,json.dumps(manifest))
        self.assertNotIn('SF_ROUTE_KEY',risk['environment'])
        self.assertIn('sfroutes:/run/sf-routes:ro',risk['volumes'])
        self.assertEqual(deploy.route_environment(c),{'SF_ROUTE_DIR':'/run/sf-routes','TARGETS':'15:riskcase'})
        before=dict(app_id='a',risk_id='r',route_env={})
        after=dict(before,route_env=deploy.route_environment(c))
        for a,b in [(before,after),(after,before)]:
            self.assertEqual(deploy.changed_services('new-api',a,b),['new-api','risk'])
        for change in [dict(route_mode='static'),dict(shared_key_id=5),dict(channels=[5]),
                       dict(route_mode='auto'),dict(secrets={})]:
            with self.assertRaises(RuntimeError):
                deploy.route_environment(dict(c,**change))

    def test_partial_coverage_is_only_healthy_after_full_initial_activation(self):
        partial=dict(coverage='partial',slots=2,matched=1,unresolved=[10])
        self.assertTrue(deploy.verified_routes(partial,require_full=False))
        self.assertFalse(deploy.verified_routes(partial,require_full=True))
        for change in [dict(matched=0),dict(matched=True),dict(unresolved=[]),dict(coverage='idle'),
                       dict(coverage='syncing'),dict(coverage='ready'),dict(coverage='unavailable')]:
            self.assertFalse(deploy.verified_routes(dict(partial,**change),require_full=False))
        self.assertTrue(deploy.verified_routes(dict(coverage='ready',slots=1,matched=1,unresolved=[]),
                                                require_full=True))

    def test_dynamic_requires_compatible_images_and_cannot_roll_back_to_static(self):
        c=self.c
        labels={'io.speedfaster.native-trace':'1'}
        with self.assertRaisesRegex(RuntimeError,'Dynamic route image'):
            deploy.check_route_capability(labels)
        deploy.check_route_capability({**labels,'io.speedfaster.dynamic-routes':'1'})
        tool=object.__new__(deploy.Deploy)
        tool.c=c
        tool.state={'active':'dynamic'}
        before=dict(native_trace=True,route_env=dict(SF_ROUTE_DIR=deploy.FEED))
        with patch.object(deploy,'images',side_effect=[before,dict(native_trace=True,route_env={})]):
            with self.assertRaisesRegex(RuntimeError,'stale static routes'):
                tool.switch('old')

    def test_only_dynamic_routes_and_target_scope_changes_reload_worker(self):
        c = dict(self.c,targets='15:riskcase')
        env = deploy.overlay(c,self.path,'app','risk')['services']['risk']['environment']
        self.assertEqual(env['TARGETS'], '15:riskcase')
        self.assertNotIn('SF_KEY_ROUTES',env)
        self.assertNotIn('SHARED_KEY_ID',env)
        before = dict(app_id='a',risk_id='r',route_env=deploy.route_environment(self.c))
        after = dict(before,route_env=deploy.route_environment(c))
        self.assertEqual(deploy.changed_services('app',before,after), ['risk'])
        self.assertEqual(deploy.changed_services('app',after,after), [])
        for old in ('key_routes','channels','shared_key_id','shared_user_id'):
            with self.assertRaises(RuntimeError):
                deploy.route_environment({**c, old:[]})

    def test_no_pull_for_untrusted_references(self):
        with patch.object(deploy, 'docker') as pull:
            for opts, version in [({}, 'latest'), ({}, 'abc1234'), ({'release_channel': 'latest'}, None),
                                  ({'image_owner': 'example.org/speedxcc'}, None)]:
                with self.assertRaises(RuntimeError):
                    deploy.channel_manifest({**self.c, **opts}, version)
            pull.assert_not_called()

    def test_risk_update_refuses_app_change_or_missing_baseline(self):
        with patch.object(deploy, 'docker') as docker:
            for current in [None, {'app': {'digest': 'different'}}]:
                with self.assertRaises(RuntimeError):
                    deploy.resolve_images(self.c, self.pair(), current, True)
            docker.assert_not_called()

    def test_risk_update_reuses_app_and_rejects_state_mismatch(self):
        pair = self.pair()
        current = {**pair, 'app_id': 'old-app', 'risk': {}}
        def inspect(ref):
            key = 'app' if ref == 'old-app' else 'risk'
            return ref, {'org.opencontainers.image.revision': pair[key]['revision'],
                         'org.opencontainers.image.source': 'https://github.com/speedxcc/new-api-speed',
                         'io.speedfaster.component': key, 'io.speedfaster.ops.version': deploy.CONTRACT['ops'],
                         'io.speedfaster.api': deploy.CONTRACT['api'], 'io.speedfaster.state': 'incompatible'}
        with patch.object(deploy, 'docker') as docker, patch.object(deploy, 'inspect_image', side_effect=inspect):
            with self.assertRaisesRegex(ValueError, 'state'):
                deploy.resolve_images(self.c, pair, current, True)
            docker.assert_called_once_with('pull', '--quiet', 'ghcr.io/speedxcc/sf-risk@' + pair['risk']['digest'], timeout=1200)

    def test_mysql_stream_and_rotation_only_touch_owned_files(self):
        root = self.path.resolve()/"backup dir"
        root.mkdir()
        manual = root/"new-api_keep me.sql.gz"
        manual.write_bytes(b"manual")
        link = root/"new-api_20260101_010101_000000001.sql.gz"
        link.symlink_to(manual)
        command = [sys.executable, '-c', 'print("SELECT 1;")']
        for _ in range(3):
            path = mysql_snapshot.snapshot(root, 2, command)
        with gzip.open(path) as f:
            self.assertEqual(f.read(), b"SELECT 1;\n")
        self.assertEqual(len(list(root.iterdir())), 4)
        self.assertTrue(link.is_symlink())
        self.assertEqual(manual.read_bytes(), b"manual")

    def test_mysql_dump_error_never_publishes_or_prunes(self):
        root = self.path.resolve()/"backups"
        ok = mysql_snapshot.snapshot(root, 1, [sys.executable, '-c', 'print("original")'])
        for body in ['pass', 'print("partial"); raise SystemExit(3)']:
            with self.assertRaises(RuntimeError):
                mysql_snapshot.snapshot(root, 1, [sys.executable, '-c', body])
        with patch.object(mysql_snapshot, "RESERVE", 2**60), self.assertRaises(OSError):
            mysql_snapshot.snapshot(root, 1, ['never-run'])
        self.assertEqual(list(root.iterdir()), [ok])

    def test_server_sh_backup_restore_and_lock(self):
        root = self.path.resolve()
        config = root/'settings.json'
        config.write_text(json.dumps(dict(compose=str(root/'docker-compose.yml'), project='fixture')))
        fake = root/'docker'
        fake.write_text("""#!/bin/bash
case " $* " in
  *' mysql-client mysqldump '*) echo 'select 1;' ;;
  *' mysql-client mysql '*) cat > imported.sql ;;
  *) exit 3 ;;
esac
""")
        fake.chmod(0o700)
        env = dict(os.environ, SF_BACKUP_GIT="0", SF_REPO=str(deploy.ROOT),
                   SF_RISK_CONFIG=str(config), PATH=str(root)+":"+os.environ['PATH'])

        def run(*args):
            return subprocess.run(["bash", deploy.OPS/"server.sh", *args], env=env,
                                  capture_output=True, text=True, timeout=10)

        backup = run("mysql-backup")
        self.assertEqual(backup.returncode, 0, backup.stderr)
        file = Path(backup.stdout.strip())
        state = root/'deployments'
        state.mkdir()
        with (state/'lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertNotEqual(run("restore", file).returncode, 0)
        (state/'pending.json').touch()
        self.assertNotEqual(run("restore", file).returncode, 0)
        self.assertFalse((root/"imported.sql").exists())
        (state/'pending.json').unlink()
        restored = run("restore", file)
        self.assertEqual(restored.returncode, 0, restored.stderr)
        self.assertEqual((root/"imported.sql").read_text(), "select 1;\n")

    def test_mysql_backup_reports_only_the_scoped_snapshot(self):
        self.c['compose'] = str(self.path/'docker-compose.yml')
        backup = self.path/'backups/new-api_123.sql.gz'
        backup.parent.mkdir()
        backup.write_bytes(b'fixture')
        link = backup.with_name('new-api_link.sql.gz')
        link.symlink_to(backup)
        with patch.object(deploy, 'STORE', self.path), patch.object(deploy, 'docker', return_value='unix:///test'), \
                patch.dict(deploy.os.environ, {'DOCKER_HOST': ''}), patch.object(deploy, 'run') as run:
            tool = deploy.Deploy(self.c)
            run.return_value = str(backup)
            self.assertEqual(tool.mysql_backup(), backup)
            for invalid in ('', str(link), str(backup.parent/'missing.sql.gz'), str(self.path/'new-api_123.sql.gz')):
                run.return_value = invalid
                with self.assertRaisesRegex(RuntimeError, 'Invalid MySQL backup'):
                    tool.mysql_backup()

    def test_failed_partial_rollout_only_restores_worker(self):
        before = dict(app_id='a', risk_id='r1', native_trace=True, route_env=deploy.route_environment(self.c), contract=deploy.CONTRACT, ref='main')
        after = {**before, 'risk_id': 'r2'}
        with patch.object(deploy, 'STORE', self.path), patch.object(deploy, 'docker', return_value='unix:///test'), \
                patch.dict(deploy.os.environ, {'DOCKER_HOST': ''}), patch.object(deploy, 'images', side_effect=[before, after]):
            tool = deploy.Deploy(self.c)
            tool.state.update(active='old', previous='older')
            with patch.object(tool, 'mysql_backup') as mysql, patch.object(tool, 'backup'), \
                    patch.object(tool, 'activate', side_effect=[RuntimeError('bad'), None]) as act:
                with self.assertRaisesRegex(RuntimeError, 'bad'):
                    tool.switch('next', True)
                self.assertEqual([c.args for c in act.call_args_list],
                                 [('next', ['risk']), ('old', ['risk'])])
                mysql.assert_not_called()
                self.assertEqual(deploy.load(tool.current), tool.state)

    def test_overlay_is_scoped_and_does_not_store_passwords(self):
        current = deploy.overlay(self.c, self.path, 'app:v', 'risk:v')
        services = current['services']
        self.assertEqual(set(services), {'new-api', 'risk'})
        env = services['risk']['environment']
        self.assertNotIn('SF_GUARD_ENABLED',env)
        self.assertFalse(any(k.startswith('SF_SUB_ADMIN') for k in env))
        self.assertFalse((self.path/'trace.conf').exists())
        self.assertFalse(any('ports' in service for service in services.values()))
        self.assertNotIn('test-operator-only', json.dumps(current))
        self.assertNotIn('test-reader-only', json.dumps(current))
        self.assertEqual(services['risk']['environment']['AUTO_DISABLE'], 'false')
        self.assertIn('sfstate:/state', services['risk']['volumes'])
        self.c['sub_network'] = self.c['app_network']
        self.assertEqual(len(deploy.overlay(self.c, self.path, 'app:v', 'risk:v')['networks']), 1)

    def test_live_legacy_overlay_blocks_update_even_when_not_in_base_compose(self):
        with patch.object(deploy, 'STORE', self.path), patch.dict(deploy.os.environ, {'DOCKER_HOST': ''}), \
                patch.object(deploy, 'docker', side_effect=['unix:///test', 'mysql\nnew-api\nrisk\nguard']) as docker:
            tool = deploy.Deploy(self.c)
            with patch.object(tool, 'compose', return_value='new-api\nmysql'), patch.object(tool, 'stage') as stage:
                with self.assertRaisesRegex(RuntimeError, 'running legacy'):
                    tool.execute('update')
                stage.assert_not_called()
                self.assertIn('label=com.docker.compose.project='+self.c['project'], docker.call_args.args)

    def test_local_legacy_pair_is_only_a_joint_migration_baseline(self):
        pair=dict(self.pair(),contract={'api':'v1','state':'1','ops':'2'},native_trace=True,guard_enabled=False)
        (self.path/'old').mkdir()
        with patch.object(deploy,'STORE',self.path):
            deploy.save(self.path/'old'/'images.json',pair)
            self.assertEqual(deploy.images('old'),pair)
            with self.assertRaises(ValueError):
                deploy.validate(pair,pair['ref'])
            deploy.save(self.path/'old'/'images.json',dict(pair,guard_enabled=True))
            with self.assertRaises(RuntimeError):
                deploy.images('old')

    def test_reject_unexpected_entry_without_modification(self):
        self.c['compose'] = str(self.path / 'docker-compose.yml')
        original = self.path / 'deploy.sh'
        original.write_text('#!/bin/bash\necho different\n')
        original.chmod(0o700)
        with patch.object(deploy, 'STORE', self.path):
            with self.assertRaisesRegex(RuntimeError, 'Unexpected deploy.sh'):
                deploy.integrate('attach', self.c)
        self.assertEqual(original.read_text(), '#!/bin/bash\necho different\n')

    def test_scoped_rollback_never_recovers_a_joint_update(self):
        with patch.object(deploy, 'STORE', self.path), patch.object(deploy, 'docker', return_value='unix:///test'), \
                patch.dict(deploy.os.environ, {'DOCKER_HOST': ''}):
            tool = deploy.Deploy(self.c)
            with patch.object(tool, 'recover') as recover:
                deploy.save(tool.pending, {'active': 'old', 'services': ['new-api', 'risk']})
                with self.assertRaisesRegex(RuntimeError, 'joint update'):
                    tool.execute('rollback', risk_only=True)
                recover.assert_not_called()
                deploy.save(tool.pending, {'active': 'old', 'services': ['risk']})
                tool.execute('rollback', risk_only=True)
                recover.assert_called_once()

    def test_activation_failure_restores_last_good_and_keeps_failed_recovery_pending(self):
        with patch.object(deploy, 'STORE', self.path), patch.object(deploy, 'docker', return_value='unix:///test'):
            with patch.dict(deploy.os.environ, {'DOCKER_HOST': ''}):
                tool = deploy.Deploy(self.c)
            tool.state.update(active='good', previous='older')
            for fail_recovery in (False, True):
                errors = [RuntimeError('unhealthy'), RuntimeError('also unhealthy') if fail_recovery else None]
                before = dict(app_id='a', risk_id='r', native_trace=True, contract=deploy.CONTRACT, ref='main',
                              route_env=deploy.route_environment(self.c))
                with patch.object(deploy, 'images', side_effect=[before, dict(before,app_id='b',risk_id='y')]), \
                        patch.object(tool, 'mysql_backup'), patch.object(tool, 'backup'), patch.object(tool, 'activate', side_effect=errors) as act:
                    with self.assertRaises(RuntimeError):
                        tool.switch('candidate')
                    self.assertEqual([call.args[0] for call in act.call_args_list], ['candidate', 'good'])
                    self.assertEqual(tool.pending.exists(), fail_recovery)
                    self.assertEqual(deploy.load(tool.current), tool.state)


if __name__ == '__main__':
    unittest.main()
