#!/usr/bin/env python3
"""Create a GHCR candidate or promote the exact pair approved on main."""
import json
import os
import secrets
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from urllib.parse import quote
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy/sf-risk/ops'))
from release_manifest import (ANNOTATION, CONTRACT, DEV, DIGEST, MAIN, REPO, SHA,
                              DEV_TAGS, STAGING_TAGS, STABLE_TAGS,
                              decode_index, validate, verify_component)

BASE = 'ghcr.io/speedxcc/'
APP = BASE + 'new-api-speed'
RISK = BASE + 'sf-risk'
ENV = os.environ


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def read(*args):
    return subprocess.check_output(args, text=True).strip()


def api(path):
    return json.loads(read('gh', 'api', 'repos/' + REPO + '/' + path))


def verify_manifest(data, rc, ref, sha):
    try:
        validate(data, ref, sha, rc)
        require(re.fullmatch(DIGEST, data['index']), 'Invalid release index digest')
    except (ValueError, KeyError, TypeError) as error:
        raise SystemExit('Invalid candidate manifest: ' + str(error)) from error


def classify(paths):
    """Use the complete diff from the last successful candidate, including deleted paths."""
    builds = set()
    for path in paths:
        if path.startswith('docs/') or path.endswith('/README.md') or path == 'README.md':
            continue
        if path in ('services/sf-risk/admin.mjs', 'services/sf-risk/gateway.mjs'):
            builds.update(('app', 'risk'))
        elif path.startswith('services/sf-risk/'):
            builds.add('risk')
        elif path.startswith(('contracts/', '.github/', 'scripts/ghcr-', 'scripts/test_ghcr',
                              'controller/risk_center', 'router/api-router', 'deploy/sf-risk/events.sql',
                              'deploy/sf-risk/ops/contract.json')):
            builds.update(('app', 'risk'))
        elif path.startswith(('deploy/sf-risk/', 'scripts/deploy-risk.sh')):
            builds.add('tools')
        elif path.startswith(('web/', 'controller/', 'router/', 'relay/', 'model/', 'service/',
                              'common/', 'middleware/', 'pkg/', 'setting/', 'pluginkit/',
                              'relaykit/', 'tokenkit/')) or path in ('VERSION', 'go.mod', 'go.sum'):
            builds.add('app')
        else:
            builds.update(('app', 'risk'))
    return builds


def download(run_id, rc):
    with tempfile.TemporaryDirectory() as dest:
        read('gh', 'run', 'download', run_id, '--repo', REPO, '--name', 'manifest-' + rc, '--dir', dest)
        return json.loads((Path(dest) / 'candidate.json').read_text())


def baseline(ref, sha):
    if ENV['GITHUB_EVENT_NAME'] != 'push':
        return None
    branch = ref[len('refs/heads/'):]
    runs = api('actions/workflows/release-ghcr.yml/runs?status=success&per_page=10&branch=' + quote(branch, safe=''))
    for run in runs['workflow_runs']:
        if (run['head_branch'] != branch or run['head_repository']['full_name'] != REPO
                or run['path'] != '.github/workflows/release-ghcr.yml'
                or run['event'] not in ('push', 'workflow_dispatch') or run['conclusion'] != 'success'):
            continue
        base = run['head_sha']
        if not re.fullmatch(SHA, base) or subprocess.call(['git', 'merge-base', '--is-ancestor', base, sha]):
            continue
        rc = 'rc-{}-{}'.format(run['id'], run['run_attempt'])
        try:
            data = download(str(run['id']), rc)
        except subprocess.CalledProcessError:
            # A successful docs-only run has no artifact. Diff from the last actual release.
            continue
        validate(data, ref, base, rc)
        return data
    return None


def plan(ref, sha):
    require(ref in (DEV, MAIN) and re.fullmatch(SHA, sha), 'Unexpected branch or SHA')
    try:
        base = baseline(ref, sha)
    except (subprocess.CalledProcessError, KeyError, ValueError, TypeError, OSError):
        print('No usable release baseline. Rebuilding both components.')
        base = None
    builds = {'app', 'risk'}
    if base:
        paths = subprocess.check_output(['git', 'diff', '--name-only', '--no-renames', '-z',
                                         base['sha'], sha, '--']).decode().split('\0')
        builds = classify(filter(None, paths))
    values = dict(publish=bool(builds), api=CONTRACT['api'], state=CONTRACT['state'], ops=CONTRACT['ops'])
    for key in ('app', 'risk'):
        values[key] = key in builds
        values[key + '_base'] = {} if key in builds else base[key]
    print('Baseline:', base['candidate'] if base else 'none', 'Changed:', sorted(builds))
    with open(ENV['GITHUB_OUTPUT'], 'a') as out:
        for name, value in values.items():
            encoded = value if isinstance(value, str) else json.dumps(value, separators=(',', ':'))
            print(name + '=' + encoded, file=out)


def verify_run(run, run_id, attempt, sha):
    require(run['repository']['full_name'] == REPO and run['head_repository']['full_name'] == REPO
            and run['path'] == '.github/workflows/release-ghcr.yml'
            and str(run['id']) == run_id and str(run['run_attempt']) == attempt
            and run['head_branch'] == 'main' and run['head_sha'] == sha
            and run['event'] in ('push', 'workflow_dispatch') and run['status'] == 'completed'
            and run['conclusion'] == 'success', 'Expected a successful candidate build on current main')


def verify_images(data):
    for image, key in [(RISK, 'risk'), (APP, 'app')]:
        ref = image + '@' + data[key]['digest']
        subprocess.run(['docker', 'pull', '--quiet', ref], check=True)
        labels = json.loads(read('docker', 'image', 'inspect', '-f', '{{json .Config.Labels}}', ref))
        verify_component(labels, key, data[key])
        if key == 'risk':
            subprocess.run(['docker', 'run', '--rm', '--network', 'none', ref, 'node', '--test'], check=True)


def smoke(data):
    """Test the exact selected pair, including reused images, without any host ports or live data."""
    name = 'sf-contract-' + secrets.token_hex(8)
    env = {**ENV, 'SF_RISK_SECRET': secrets.token_hex(32)}
    subprocess.run(['docker', 'network', 'create', '--internal', name], check=True)
    try:
        subprocess.run(['docker', 'run', '--pull', 'never', '-d', '--name', name, '--network', name,
                        '--network-alias', 'app', '--tmpfs', '/data', '-e', 'SF_RISK_SECRET',
                        APP + '@' + data['app']['digest']], env=env, check=True)
        try:
            script = Path(__file__).with_name('check-risk-contract.mjs').read_bytes()
            subprocess.run(['docker', 'run', '--pull', 'never', '--rm', '-i', '--network', name,
                            '--network-alias', 'risk', '-e', 'SF_RISK_SECRET', RISK + '@' + data['risk']['digest'],
                            'node', '--input-type=module', '-'], input=script, check=True, env=env, timeout=120)
        finally:
            subprocess.run(['docker', 'rm', '-f', name], check=True)
    finally:
        subprocess.run(['docker', 'network', 'rm', name], check=True)


def inspect_digest(ref):
    info = read('docker', 'buildx', 'imagetools', 'inspect', ref)
    match = re.search(r'^Digest:\s+(sha256:[0-9a-f]{64})\s*$', info, re.M)
    require(match, 'No digest for ' + ref)
    return match[1]


def tag(image, digest, *aliases):
    args = ['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false']
    for alias in aliases:
        args.extend(['-t', image + ':' + alias])
    subprocess.run(args + [image + '@' + digest], check=True)
    for alias in aliases:
        require(inspect_digest(image + ':' + alias) == digest, 'Digest changed for ' + alias)


def check_index(data):
    raw = read('docker', 'buildx', 'imagetools', 'inspect', '--raw', APP + '@' + data['index'])
    manifest = decode_index(raw, data['ref'], data['sha'])
    require(manifest == {k: v for k, v in data.items() if k != 'index'}, 'Index and artifact differ')


def create_index(data):
    ref = APP + ':' + data['candidate']
    annotation = 'index:' + ANNOTATION + '=' + json.dumps(data, separators=(',', ':'), sort_keys=True)
    subprocess.run(['docker', 'buildx', 'imagetools', 'create', '--annotation', annotation,
                    '-t', ref, APP + '@' + data['app']['digest']], check=True)
    data['index'] = inspect_digest(ref)
    check_index(data)


def summary(data, title):
    with open(ENV['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as out:
        print('###', title, data['candidate'], file=out)
        print('- Commit', data['sha'], '· release index', data['index'], file=out)
        for image, key in [(APP, 'app'), (RISK, 'risk')]:
            print('-', image + '@' + data[key]['digest'], 'from', data[key]['revision'], file=out)
        print('- Tools speedfaster-ops-' + data['candidate'], file=out)
        if data.get('e2e') == 'n100-native-v1':
            print('- N100 will report six checks to the SpeedFaster / N100 E2E commit status after deployment.', file=out)


def candidate(ref, sha):
    rc = 'rc-' + ENV['GITHUB_RUN_ID'] + '-' + ENV['GITHUB_RUN_ATTEMPT']
    data = dict(schema=2, repository=REPO, ref=ref, sha=sha, candidate=rc, contract=CONTRACT)
    # Opt in only development candidates. The host accepts one fixed local suite.
    # The manifest never supplies a command, URL, credential or PR target.
    if ref == DEV:
        data['e2e'] = 'n100-native-v1'
    for key in ('app', 'risk'):
        digest = ENV[key.upper() + '_DIGEST']
        data[key] = (dict(revision=sha, digest=digest) if digest
                     else json.loads(ENV[key.upper() + '_BASE']))
    validate(data, ref, sha, rc)
    verify_images(data)
    smoke(data)
    create_index(data)
    tag(RISK, data['risk']['digest'], rc, 'sha-' + sha)
    tag(APP, data['index'], 'sha-' + sha)
    (Path(ENV['RUNNER_TEMP']) / 'candidate.json').write_text(json.dumps(data, indent=2))
    summary(data, 'Candidate')


def publish(ref, sha):
    data = json.loads((Path(ENV['RUNNER_TEMP']) / 'candidate.json').read_text())
    verify_manifest(data, 'rc-' + ENV['GITHUB_RUN_ID'] + '-' + ENV['GITHUB_RUN_ATTEMPT'], ref, sha)
    require(read('git', 'ls-remote', '--exit-code', 'origin', ref).split()[0] == sha, 'Branch moved')
    require(ref in (MAIN, DEV), 'Unexpected publish branch')
    aliases = STAGING_TAGS if ref == MAIN else DEV_TAGS
    tag(APP, data['index'], *aliases)


def approved(ref, sha):
    require(ref == MAIN and ENV['GITHUB_EVENT_NAME'] == 'workflow_dispatch' and
            ENV['GITHUB_ACTOR'] == ENV['GITHUB_TRIGGERING_ACTOR'] == 'speedxcc' and
            ENV['GITHUB_RUN_ATTEMPT'] == '1' and ENV['CONFIRMATION'] == 'APPROVE ' + sha,
            'Owner approval for this main commit required')
    run_id, attempt = ENV['RUN_ID'], ENV['ATTEMPT']
    require(all(re.fullmatch('[1-9][0-9]*', x) for x in (run_id, attempt)), 'Invalid run')
    rc = 'rc-' + run_id + '-' + attempt
    verify_run(api('actions/runs/' + run_id), run_id, attempt, sha)
    data = download(run_id, rc)
    verify_manifest(data, rc, MAIN, sha)
    require(api('git/ref/heads/main')['object']['sha'] == sha, 'main changed; approval expired')
    return data


def main(command):
    require(ENV['GITHUB_REPOSITORY'] == REPO, 'Wrong repository')
    ref, sha = ENV['GITHUB_REF'], ENV['GITHUB_SHA']
    if command == 'plan':
        return plan(ref, sha)
    if command == 'publish':
        return publish(ref, sha)
    if command == 'candidate':
        return candidate(ref, sha)
    require(command in ('check', 'promote'), 'Unknown command')
    data = approved(ref, sha)
    if command == 'check':
        return summary(data, 'Review')
    verify_images(data)
    check_index(data)
    require(approved(ref, sha) == data, 'Candidate changed')
    # The server reads one pointer. The companion stays pinned via the release index.
    tag(APP, data['index'], *STABLE_TAGS)
    tag(APP, data['index'], 'latest')
    summary(data, 'Promoted by ' + ENV['GITHUB_ACTOR'])


if __name__ == '__main__':
    main(sys.argv[1])
