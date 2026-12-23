"""Offline checks. No Docker, network, live config or production file reads."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deploy


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.c = deploy.load(deploy.OPS / 'settings.example.json')
        self.c.update(channels=[5], shared_user_id=2, shared_key_id=1)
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

    def test_key_routes_are_explicit_and_reload_only_the_risk_pair(self):
        routes = [dict(key_id=i,user_id=2,channels=[5,i+10]) for i in (1,2,3)]
        c = dict(self.c,shared_key_id=0,shared_user_id=0,channels=[],key_routes=routes)
        manifest = deploy.overlay(c,self.path,'app','risk')
        env = manifest['services']['risk']['environment']
        self.assertEqual(json.loads(env['SF_KEY_ROUTES']), routes)
        self.assertNotIn('SHARED_KEY_ID',env)
        before = dict(app_id='a',proxy_id='p',trace_config='t',risk_id='r')
        after = dict(before,route_env=deploy.route_environment(c))
        self.assertEqual(deploy.changed_services('app',before,after), ['risk'])
        self.assertEqual(deploy.changed_services('app',after,after), [])
        with self.assertRaises(RuntimeError):
            deploy.route_environment(dict(self.c,key_routes=routes))
        for bad in [[],routes+routes,[dict(routes[0],channels=[])],[dict(routes[0],key_id=True)],
                    [dict(routes[0],user_id=0)],[dict(routes[0],key='unexpected')]]:
            with self.assertRaises(RuntimeError):
                deploy.route_environment(dict(c,key_routes=bad))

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

    def test_failed_partial_rollout_only_restores_worker(self):
        before = dict(app_id='a', risk_id='r1', native_trace=True, contract=deploy.CONTRACT, ref='main')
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
                with patch.object(tool, 'mysql_backup'), patch.object(tool, 'backup'), patch.object(tool, 'activate', side_effect=errors) as act:
                    with self.assertRaises(RuntimeError):
                        tool.switch('candidate')
                    self.assertEqual([call.args[0] for call in act.call_args_list], ['candidate', 'good'])
                    self.assertEqual(tool.pending.exists(), fail_recovery)
                    self.assertEqual(deploy.load(tool.current), tool.state)


if __name__ == '__main__':
    unittest.main()
