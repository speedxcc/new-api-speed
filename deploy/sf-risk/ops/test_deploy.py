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

    def test_pull_by_digest_from_one_channel(self):
        revision = 'b' * 40
        digest = 'sha256:' + 'c' * 64
        labels = {deploy.REVISION: revision, 'io.speedfaster.risk.digest': digest,
                  'io.speedfaster.ops.version': '1'}
        with patch.object(deploy, 'pull_image', side_effect=[
                ('app', labels), ('risk', {deploy.REVISION: revision})]) as pull:
            result = deploy.pull_pair(self.c)
            self.assertEqual([c.args[0] for c in pull.call_args_list], [
                'ghcr.io/speedxcc/new-api-speed:risk-stable',
                'ghcr.io/speedxcc/sf-risk@' + digest])
            self.assertEqual(result, dict(app_id='app', risk_id='risk', revision=revision, risk_digest=digest))

    def test_reject_bad_release_before_switch(self):
        rev = '1' * 40
        labels = {deploy.REVISION: rev, 'io.speedfaster.risk.digest': 'sha256:' + 'a' * 64,
                  'io.speedfaster.ops.version': '1'}
        for changed, expected in [({deploy.REVISION: '0' * 40}, 'revision'),
                                  ({'io.speedfaster.ops.version': '2'}, 'Incompatible'),
                                  ({'io.speedfaster.risk.digest': 'latest'}, 'digest'),
                                  ({}, 'revisions differ')]:
            with self.subTest(expected=expected), patch.object(deploy, 'pull_image', side_effect=[
                    ('app', {**labels, **changed}), ('risk', {deploy.REVISION: '2' * 40})]) as pull:
                with self.assertRaisesRegex(RuntimeError, expected):
                    deploy.pull_pair(self.c, rev)
                self.assertEqual(pull.call_args_list[0].args[0], 'ghcr.io/speedxcc/new-api-speed:risk-stable')

    def test_non_production_can_select_candidate(self):
        for channel in ('risk-dev', 'risk-staging'):
            with patch.object(deploy, 'pull_image', return_value=('app', {})) as pull:
                with self.assertRaisesRegex(RuntimeError, 'revision'):
                    deploy.pull_pair({**self.c, 'release_channel': channel}, 'a' * 40)
                pull.assert_called_once_with('ghcr.io/speedxcc/new-api-speed:sha-' + 'a' * 40)

    def test_no_pull_for_untrusted_references(self):
        with patch.object(deploy, 'pull_image') as pull:
            for opts, version in [({}, 'latest'), ({}, 'abc1234'), ({'release_channel': 'latest'}, None),
                                  ({'image_owner': 'example.org/speedxcc'}, None)]:
                with self.assertRaises(RuntimeError):
                    deploy.pull_pair({**self.c, **opts}, version)
            pull.assert_not_called()

    def test_overlay_is_scoped_and_does_not_store_passwords(self):
        current = deploy.overlay(self.c, self.path, 'app:v', 'risk:v')
        services = current['services']
        self.assertEqual(set(services), {'new-api', 'risk', 'guard', 'sf-trace'})
        self.assertFalse(any('ports' in service for service in services.values()))
        self.assertNotIn('test-operator-only', json.dumps(current))
        self.assertNotIn('test-reader-only', json.dumps(current))
        self.assertNotIn('environment', services['guard'])
        self.assertEqual(services['risk']['environment']['AUTO_DISABLE'], 'false')
        self.assertIn('sfpolicy:/policy:ro', services['guard']['volumes'])
        self.assertIn('sfstate:/state', services['risk']['volumes'])
        self.assertIn('proxy_set_header X-Request-ID $request_id;', (self.path / 'trace.conf').read_text())
        self.c['sub_network'] = self.c['app_network']
        self.assertEqual(len(deploy.overlay(self.c, self.path, 'app:v', 'risk:v')['networks']), 1)

    def test_reject_unexpected_entry_without_modification(self):
        self.c['compose'] = str(self.path / 'docker-compose.yml')
        original = self.path / 'deploy.sh'
        original.write_text('#!/bin/bash\necho different\n')
        original.chmod(0o700)
        with patch.object(deploy, 'STORE', self.path):
            with self.assertRaisesRegex(RuntimeError, 'Unexpected deploy.sh'):
                deploy.integrate('attach', self.c)
        self.assertEqual(original.read_text(), '#!/bin/bash\necho different\n')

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
