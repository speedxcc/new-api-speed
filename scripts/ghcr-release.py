#!/usr/bin/env python3
"""Create a GHCR candidate or promote the exact pair approved on main."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

REPO = 'speedxcc/new-api-speed'
BASE = 'ghcr.io/speedxcc/'
APP = BASE + 'new-api-speed'
RISK = BASE + 'sf-risk'
MAIN = 'refs/heads/main'
DEV = 'refs/heads/feature/sub2api-risk-control'
ENV = os.environ


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def read(*args):
    return subprocess.check_output(args, text=True).strip()


def api(path):
    return json.loads(read('gh', 'api', 'repos/' + REPO + '/' + path))


def verify_manifest(data, rc, ref, sha):
    require(ref in (MAIN, DEV) and re.fullmatch('[a-f0-9]{40}', sha), 'Invalid source')
    require(re.fullmatch('rc-[1-9][0-9]*-[1-9][0-9]*', rc), 'Invalid release ID')
    require(data['candidate'] == rc and data['repository'] == REPO and
            data['ref'] == ref and data['sha'] == sha, 'Wrong candidate, branch or commit')
    for key in ('app', 'risk'):
        require(re.fullmatch('sha256:[0-9a-f]{64}', data[key]), 'Invalid image digest')


def verify_run(run, run_id, attempt, sha):
    require(run['repository']['full_name'] == REPO and run['head_repository']['full_name'] == REPO
            and run['path'] == '.github/workflows/release-ghcr.yml'
            and str(run['id']) == run_id and str(run['run_attempt']) == attempt
            and run['head_branch'] == 'main' and run['head_sha'] == sha
            and run['event'] in ('push', 'workflow_dispatch') and run['status'] == 'completed'
            and run['conclusion'] == 'success', 'Expected a successful candidate build on current main')


def verify_images(data):
    for image, key in [(RISK, 'risk'), (APP, 'app')]:
        ref = image + '@' + data[key]
        subprocess.run(['docker', 'pull', '--quiet', ref], check=True)
        labels = json.loads(read('docker', 'image', 'inspect', '-f', '{{json .Config.Labels}}', ref))
        require(labels['org.opencontainers.image.revision'] == data['sha'] and
                labels['org.opencontainers.image.source'] == 'https://github.com/' + REPO,
                'Incorrect image source or revision')
        if image == APP:
            require(labels['io.speedfaster.risk.digest'] == data['risk'] and
                    labels['io.speedfaster.ops.version'] == '1', 'Incompatible risk image or tools')


def tag(image, digest, alias):
    dest = image + ':' + alias
    subprocess.run(['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false',
                    '-t', dest, image + '@' + digest], check=True)
    info = read('docker', 'buildx', 'imagetools', 'inspect', dest)
    match = re.search(r'^Digest:\s+(sha256:[0-9a-f]{64})\s*$', info, re.M)
    require(match and match[1] == digest, 'Digest changed for ' + dest)
    print('Verified', dest, digest, flush=True)


def summary(data, title):
    with open(ENV['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as out:
        print('###', title, data['candidate'], file=out)
        print('- Commit', data['sha'], file=out)
        print('-', APP + '@' + data['app'], file=out)
        print('-', RISK + '@' + data['risk'], file=out)
        print('- Tools speedfaster-ops-' + data['candidate'], file=out)


def candidate(ref, sha):
    rc = 'rc-' + ENV['GITHUB_RUN_ID'] + '-' + ENV['GITHUB_RUN_ATTEMPT']
    data = dict(repository=REPO, ref=ref, sha=sha, candidate=rc,
                app=ENV['APP_DIGEST'], risk=ENV['RISK_DIGEST'])
    verify_manifest(data, rc, ref, sha)
    verify_images(data)
    channel = 'risk-staging' if ref == MAIN else 'risk-dev'
    for image, key in [(RISK, 'risk'), (APP, 'app')]:
        tag(image, data[key], rc)
    require(read('git', 'ls-remote', '--exit-code', 'origin', ref).split()[0] == sha,
            'Branch moved during build')
    tag(APP, data['app'], channel)
    (Path(ENV['RUNNER_TEMP']) / 'candidate.json').write_text(json.dumps(data, indent=2))
    summary(data, channel)


def approved(ref, sha):
    require(ref == MAIN and ENV['GITHUB_EVENT_NAME'] == 'workflow_dispatch' and
            ENV['GITHUB_ACTOR'] == ENV['GITHUB_TRIGGERING_ACTOR'] == 'speedxcc' and
            ENV['GITHUB_RUN_ATTEMPT'] == '1' and ENV['CONFIRMATION'] == 'APPROVE ' + sha,
            'Owner approval for this main commit required')
    run_id, attempt = ENV['RUN_ID'], ENV['ATTEMPT']
    require(all(re.fullmatch('[1-9][0-9]*', x) for x in (run_id, attempt)), 'Invalid run')
    rc = 'rc-' + run_id + '-' + attempt
    verify_run(api('actions/runs/' + run_id), run_id, attempt, sha)
    with tempfile.TemporaryDirectory() as dest:
        read('gh', 'run', 'download', run_id, '--repo', REPO, '--name', 'manifest-' + rc, '--dir', dest)
        data = json.loads((Path(dest) / 'candidate.json').read_text())
    verify_manifest(data, rc, MAIN, sha)
    require(api('git/ref/heads/main')['object']['sha'] == sha, 'main changed; approval expired')
    return data


def main(command):
    require(ENV['GITHUB_REPOSITORY'] == REPO, 'Wrong repository')
    ref, sha = ENV['GITHUB_REF'], ENV['GITHUB_SHA']
    if command == 'candidate':
        return candidate(ref, sha)
    require(command in ('check', 'promote'), 'Unknown command')
    data = approved(ref, sha)
    if command == 'check':
        return summary(data, 'Review')
    verify_images(data)
    require(approved(ref, sha) == data, 'Candidate changed')
    # The server reads one pointer. The companion stays pinned via the app label.
    tag(APP, data['app'], 'risk-stable')
    tag(APP, data['app'], 'latest')
    summary(data, 'Promoted by ' + ENV['GITHUB_ACTOR'])


if __name__ == '__main__':
    main(sys.argv[1])
