"""Shared CI and single-host release contract. No floating component references."""
import json
from pathlib import Path
import re

REPO = 'speedxcc/new-api-speed'
MAIN = 'refs/heads/main'
DEV = 'refs/heads/develop'
OLD_DEV = 'refs/heads/feature/sub2api-risk-control'
DEV_TAGS = ('dev', 'risk-dev')
STAGING_TAGS = ('staging', 'risk-staging')
STABLE_TAGS = ('stable', 'risk-stable')
CHANNELS = {tag: DEV for tag in DEV_TAGS}
CHANNELS.update({tag: MAIN for tag in STAGING_TAGS + STABLE_TAGS})
CONTRACT = json.loads(Path(__file__).with_name('contract.json').read_text())
ANNOTATION = 'io.speedfaster.release'
DIGEST = r'sha256:[0-9a-f]{64}'
SHA = '[0-9a-f]{40}'


def check(ok, message):
    if not ok:
        raise ValueError(message)


def validate(data, ref, sha=None, rc=None):
    check(ref in (MAIN, DEV) and data['ref'] == ref and data['repository'] == REPO,
          'Unexpected repository or source branch')
    check(data['schema'] == 2 and data['contract'] == CONTRACT, 'Incompatible API, state or deployment contract')
    check(re.fullmatch(SHA, data['sha']) and (sha is None or data['sha'] == sha), 'Unexpected release SHA')
    check(re.fullmatch('rc-[1-9][0-9]*-[1-9][0-9]*', data['candidate'])
          and (rc is None or data['candidate'] == rc), 'Invalid candidate')
    for key in ('app', 'risk'):
        check(re.fullmatch(DIGEST, data[key]['digest']) and re.fullmatch(SHA, data[key]['revision']),
              'Invalid component reference: ' + key)
    return data


def decode_index(raw, ref, sha=None):
    index = json.loads(raw)
    check(index['mediaType'] == 'application/vnd.oci.image.index.v1+json', 'Expected a v2 release OCI index')
    payload = index.get('annotations', {}).get(ANNOTATION)
    check(payload, 'No v2 release manifest. Publish a full v2 candidate first.')
    return validate(json.loads(payload), ref, sha)


def verify_component(labels, key, component):
    expected = {
        'org.opencontainers.image.source': 'https://github.com/' + REPO,
        'org.opencontainers.image.revision': component['revision'],
        'io.speedfaster.component': key,
        'io.speedfaster.api': CONTRACT['api'],
        'io.speedfaster.ops.version': CONTRACT['ops'],
    }
    if key == 'risk':
        expected['io.speedfaster.state'] = CONTRACT['state']
    for name, value in expected.items():
        check(labels.get(name) == value, 'Incompatible ' + key + ' image: ' + name)
