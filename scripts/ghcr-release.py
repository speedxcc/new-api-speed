#!/usr/bin/env python3
"""Create a GHCR candidate or promote the exact pair approved on main."""
import hashlib
import json
import os
import secrets
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import time
from collections import Counter

from urllib.parse import quote
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'deploy/sf-risk/ops'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import ghcr_history
from release_manifest import (ANNOTATION, CONTRACT, DEV, DIGEST, MAIN, REPO, SHA,
                              DEV_TAGS, STABLE_TAGS,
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
        elif path.startswith(('deploy/sf-risk/', 'scripts/deploy-risk.sh')) or path == 'scripts/update-vps.sh':
            builds.add('tools')
        elif path.startswith(('web/', 'controller/', 'router/', 'relay/', 'model/', 'service/',
                              'common/', 'middleware/', 'pkg/', 'setting/', 'pluginkit/',
                              'relaykit/', 'tokenkit/')) or path in ('VERSION', 'go.mod', 'go.sum'):
            builds.add('app')
        else:
            builds.update(('app', 'risk'))
    return builds


def test_scope(paths):
    """Never narrow unknown changes. Treat contracts and cross-module changes as full CI."""
    result = set()
    for path in paths:
        items = classify([path])
        if not items:
            continue
        if items == {'risk'}:
            result.add('worker')
        elif items == {'tools'}:
            result.add('tools')
        elif items == {'app'} and path.startswith('web/'):
            result.add('frontend')
        elif items == {'app'}:
            result.add('backend')
        else:
            return {'backend', 'frontend', 'worker', 'tools'}
    return result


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
    scope = {'frontend', 'backend', 'tools', 'worker'}
    if base:
        paths = subprocess.check_output(['git', 'diff', '--name-only', '--no-renames', '-z',
                                         base['sha'], sha, '--']).decode().split('\0')
        builds = classify(filter(None, paths))
        scope = test_scope(filter(None, paths))
    values = dict(frontend='frontend' in scope, backend='backend' in scope,
                  publish=bool(builds.intersection({'app', 'risk'})), api=CONTRACT['api'], state=CONTRACT['state'], ops=CONTRACT['ops'])
    for key in ('app', 'risk'):
        values[key] = key in builds
        values[key + '_base'] = {} if key in builds else base[key]
    print('Baseline:', base['candidate'] if base else 'none', 'Changed:', sorted(builds), 'Tests:', sorted(scope))
    with open(ENV['GITHUB_OUTPUT'], 'a') as out:
        for name, value in values.items():
            encoded = value if isinstance(value, str) else json.dumps(value, separators=(',', ':'))
            print(name + '=' + encoded, file=out)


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


def registry_error(stderr):
    # Buildx may report a missing manifest immediately after a successful push.
    error = stderr.lower()
    if re.search(r'\b(unauthorized|denied|forbidden|unauthenticated)\b|(?:^|\s)(401|403)\b', error):
        return 'access denied', False
    if 'failed to authorize' in error or 'insufficient_scope' in error:
        return 'authorization failed', False
    if re.search(r': not found\s*$|\bmanifest[ _]unknown\b|\b404 not found\b', error):
        return 'manifest not visible', True
    if re.search(r'(?:^|\s)(429|500|502|503|504)\b|too many requests', error):
        return 'registry temporarily unavailable', True
    if re.search(r'timeout|timed out|deadline exceeded|connection reset by peer|unexpected eof', error):
        return 'network error', True
    return 'unrecognized buildx error', False


def inspect_registry(ref, *, raw=False, just_written=False):
    args = ['docker', 'buildx', 'imagetools', 'inspect']
    if raw:
        args.append('--raw')
    args.append(ref)
    if not just_written:
        return read(*args)

    # Retry only the read. Parsing, digest comparisons and all writes stay outside this loop.
    for attempt, delay in enumerate((2, 4, 8, 16, 30, 0), start=1):
        try:
            return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=15).strip()
        except subprocess.TimeoutExpired:
            reason = 'inspect timed out'
        except subprocess.CalledProcessError as error:
            reason, retryable = registry_error(error.stderr or '')
            if not retryable:
                raise SystemExit(f'GHCR inspect failed for {ref} ({reason}, not retryable)') from error
        if not delay:
            raise SystemExit(f'GHCR inspect failed for {ref} after {attempt} attempts ({reason})')
        print(f'GHCR inspect {ref} attempt {attempt}: {reason}, retrying in {delay}s', flush=True)
        time.sleep(delay)


def inspect_digest(ref, *, just_written=False):
    info = inspect_registry(ref, just_written=just_written)
    match = re.search(r'^Digest:\s+(sha256:[0-9a-f]{64})\s*$', info, re.M)
    require(match, 'No digest for ' + ref)
    return match[1]


def tag(image, digest, *aliases):
    args = ['docker', 'buildx', 'imagetools', 'create', '--prefer-index=false']
    for alias in aliases:
        args.extend(['-t', image + ':' + alias])
    subprocess.run(args + [image + '@' + digest], check=True)
    for alias in aliases:
        require(inspect_digest(image + ':' + alias, just_written=True) == digest, 'Digest changed for ' + alias)


def check_index(data, *, just_written=False):
    raw = inspect_registry(APP + '@' + data['index'], raw=True, just_written=just_written)
    manifest = decode_index(raw, data['ref'], data['sha'])
    require(manifest == {k: v for k, v in data.items() if k != 'index'}, 'Index and artifact differ')


def create_index(data):
    ref = APP + ':' + data['candidate']
    annotation = 'index:' + ANNOTATION + '=' + json.dumps(data, separators=(',', ':'), sort_keys=True)
    subprocess.run(['docker', 'buildx', 'imagetools', 'create', '--annotation', annotation,
                    '-t', ref, APP + '@' + data['app']['digest']], check=True)
    data['index'] = inspect_digest(ref, just_written=True)
    check_index(data, just_written=True)


def summary(data, title):
    with open(ENV['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as out:
        print('###', title, data['candidate'], file=out)
        print('- Commit', data['sha'], '· release index', data['index'], file=out)
        for image, key in [(APP, 'app'), (RISK, 'risk')]:
            print('-', image + '@' + data[key]['digest'], 'from', data[key]['revision'], file=out)
        print('- Tools speedfaster-ops-' + data.get('source', data)['candidate'], file=out)
        print('- Deployment tools SHA-256', data['tools'], file=out)
        if data.get('e2e') == 'n100-native-v1':
            print('- N100 will report six checks to the SpeedFaster / N100 E2E commit status after deployment.', file=out)


def candidate(ref, sha):
    rc = 'rc-' + ENV['GITHUB_RUN_ID'] + '-' + ENV['GITHUB_RUN_ATTEMPT']
    data = dict(schema=2, repository=REPO, ref=ref, sha=sha, candidate=rc, contract=CONTRACT)
    require(ref == DEV, 'Only develop builds candidates')
    data.update(tools=tools_hash(), parent=ENV['BEFORE'], e2e='n100-native-v1', promotion='reuse-v1')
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
    require(ref == DEV, 'Only publish dev here')
    tag(APP, data['index'], *DEV_TAGS)


OWNER = 'speedxcc'
DEV_CHECK = 'SpeedFaster / N100 E2E'


def tool_files(base):
    files = [base / 'scripts/deploy-risk.sh', base / 'deploy/sf-risk/events.sql']
    ops = base / 'deploy/sf-risk/ops'
    excluded = {'README.md', 'test_deploy.py'}
    files.extend(sorted((p for p in ops.rglob('*') if p.is_file() and '__pycache__' not in p.parts
                         and p.relative_to(ops).as_posix() not in excluded), key=lambda p: p.relative_to(ops).as_posix()))
    for p in files:
        require(p.resolve() == p, 'Unexpected deployment tool path')
    return files


def tools_hash(base=None):
    base = base or Path(__file__).resolve().parents[1]
    h = hashlib.sha256()
    for p in tool_files(base):
        h.update(p.relative_to(base).as_posix().encode() + b'\0' + hashlib.sha256(p.read_bytes()).digest())
    return h.hexdigest()


def package_tools(base, output):
    """Use the same inputs as the N100/VPS pin. Only ship committed bytes."""
    files = {p.relative_to(base).as_posix(): p for p in tool_files(base)}
    subprocess.run(['git', '--literal-pathspecs', 'archive', '--format=tar.gz', '-o', output,
                    'HEAD', '--', *files], cwd=base, check=True)
    with tarfile.open(output, 'r:gz') as archive:
        for member in archive:
            if member.isdir():
                continue
            require(member.isfile() and member.name in files, 'Unexpected deployment archive entry')
            require(archive.extractfile(member).read() == files.pop(member.name).read_bytes(),
                    'Deployment archive differs from checkout')
    require(not files, 'Incomplete deployment archive')


def current_status(sha, context):
    rows = api('commits/' + sha + '/statuses?per_page=100')
    return next((row for row in rows if row['context'] == context), {})


def run_url(rc):
    _, run, attempt = rc.split('-')
    return f'https://github.com/{REPO}/actions/runs/{run}/attempts/{attempt}'


def verify_pr_ci(runs, pr, before):
    # The merge lookup in review_merge binds the PR to the actual main commit.
    # Preserve the CI event identity separately, since pull_requests is live data.
    number = pr['number']
    eligible = [r for r in runs if r['head_sha'] == pr['head']['sha'] and r['head_branch'] == 'develop'
                and r['head_repository']['full_name'] == REPO and r['event'] == 'pull_request'
                and r['path'] == '.github/workflows/ci.yml'
                and pr['created_at'] <= r['created_at'] < pr['merged_at']]
    require(eligible, 'Missing pre-merge PR CI')
    run = max(eligible, key=lambda r: (r['created_at'], r['id']))
    titles = {f'CI PR #{number} {action} main@{before}' for action in ('opened', 'synchronize', 'reopened', 'edited')}
    links = run.get('pull_requests') or []
    require(run['display_title'] in titles and (not links or any(p['number'] == number for p in links)),
            'PR CI must identify the exact PR and tested main base')
    require(run['conclusion'] == 'success' and run['status'] == 'completed'
            and run['updated_at'] <= pr['merged_at'], 'Successful pre-merge PR CI required')


def review_changes(before, sha, *, source=None):
    require(re.fullmatch(SHA, before) and re.fullmatch(SHA, sha), 'Invalid release range')
    # GitHub's test merge and the owner's merge have different SHAs. Both
    # must have exactly the authorized parents and the tested develop tree.
    if source is not None:
        require(re.fullmatch(SHA, source), 'Invalid develop revision')
        require(read('git', 'show', '-s', '--format=%P', sha).split() == [before, source]
                and read('git', 'rev-parse', sha + '^{tree}') == read('git', 'rev-parse', source + '^{tree}'),
                'Use Create a merge commit with the tested tree')
    issues = []
    cumulative = ghcr_history.CUMULATIVE_BASES.get(before)
    if cumulative:
        issues.extend(review_range(cumulative, sha))
    # Check the PR itself too, even if it reverts a change from the failed release.
    issues.extend(review_range(before, sha))
    if not issues:
        return

    issues = list(dict.fromkeys(issues))
    counts = Counter(kind for kind, _ in issues)
    messages = [message for _, message in issues]
    # Never apply a single-release override to the historical cumulative review.
    if set(counts) == {'model'} and source and not cumulative:
        expected = f'{before}:{source}'
        if ENV.get('MODEL_REVIEW_OVERRIDE') == expected:
            print(f'MODEL_REVIEW_OVERRIDE matched {expected} ({len(issues)} files)')
            print('\n'.join(messages))
            return
        messages.extend([
            '确认数据库迁移和回滚方案后，将以下值填入仓库 Actions 变量 MODEL_REVIEW_OVERRIDE。',
            '重新运行失败的检查，保留该变量至生产晋级完成。',
            expected,
        ])
    elif source:
        messages.append('包含必须单独审核的变更，不能用 Model 授权放行。')
    summary = (f"Model 变更 {counts['model']}，SQL 脚本 {counts['sql']}，显式迁移 {counts['migration']}，"
               f"Worker 持久化 {counts['worker']}，其他受保护变更 {counts['other']}")
    raise SystemExit('\n'.join([summary, *messages]))


def regular_files(entries):
    # An absent side is valid for an addition or deletion, never for a type change.
    return any(entries) and all(not entry or entry.startswith('100644 blob ') for entry in entries)


def option_defaults_only(base, sha):
    # Compare the complete files except literal option defaults inside InitOptionMap.
    # Never ignore type declarations, validation, DB access or computed expressions.
    def without_defaults(rev):
        source = subprocess.check_output(['git', 'show', rev + ':model/option.go'])
        start = b'\nfunc InitOptionMap() {\n'
        if source.count(start) != 1:
            return None
        prefix, _, body = source.partition(start)
        init, end, rest = body.partition(b'\n}\n')
        if not end:
            return None
        init = re.sub(rb'(?m)^\tcommon\.OptionMap\["[A-Za-z][A-Za-z0-9_]*"\] = "[^"\\\r\n]*"\n',
                      b'', init + b'\n')
        return prefix, init, rest

    old = without_defaults(base)
    return old is not None and old == without_defaults(sha)


def compatible_store(base, sha, path):
    entries = [read('git', '--literal-pathspecs', 'ls-tree', rev, '--', path) for rev in (base, sha)]
    if not regular_files(entries) or not all(entries):
        return False
    old, new = [entry.split()[2] for entry in entries]
    if base == '5b7bc1d8c8251b9ff98a1ba4be34568b5c2227df' and new == '1f0089444a703c66a48eca6a5f32110509121ffd':
        return True
    # The binding change also updates INSERT/SELECT logic. Only this exact
    # old/new pair is covered by the old-worker reopen regression.
    if (old, new) == ('1f0089444a703c66a48eca6a5f32110509121ffd', '245b0706d11a4a964d5a6e57720118468934e07d'):
        return True
    if old == new:
        return False
    before, after = [subprocess.check_output(['git', 'show', rev + ':' + path]) for rev in (base, sha)]
    return additive_store(before, after)


def additive_store(before, after):
    # Accept literal CREATE statements only at the schema boundary. Any other
    # byte change (including an edit to existing DDL or JS) needs review.
    boundary = b'\n  const run=(q,...args)=>db.prepare(q).run(...args)\n'
    if before.count(boundary) != 1 or after.count(boundary) != 1:
        return False
    old, tail = before.split(boundary)
    new, rest = after.split(boundary)
    if tail != rest or not new.startswith(old + b'\n'):
        return False
    name = rb'[a-z][a-z0-9_]{0,62}'
    column = name + rb' (?:INTEGER|REAL|BLOB|TEXT)(?: PRIMARY KEY| NOT NULL)?'
    table = rb'TABLE IF NOT EXISTS ' + name + rb'\(' + column + rb'(?:, ?' + column + rb')*\)'
    index = rb'INDEX IF NOT EXISTS ' + name + rb' ON ' + name + rb'\(' + name + rb'(?:, ?' + name + rb')*\)'
    statement = rb"  db\.exec\('CREATE (?:" + table + b'|' + index + rb")'\)"
    return all(re.fullmatch(statement, line) for line in new[len(old)+1:].split(b'\n'))


def review_range(base, sha):
    changes = read('git', 'diff', '--name-only', '--no-renames', '-z', base, sha, '--')
    for p in changes.split('\0'):
        if p == 'services/sf-risk/store.mjs':
            if not compatible_store(base, sha, p):
                yield 'worker', f'Review worker migration: {p!r} (Worker 持久化状态和回退兼容性)'
            continue
        if re.fullmatch(r'services/sf-risk/lab/[A-Za-z0-9_-]+[.]sql', p):
            entries = [read('git', '--literal-pathspecs', 'ls-tree', rev, '--', p) for rev in (base, sha)]
            if regular_files(entries):
                continue
        if p.lower().endswith('.sql'):
            kind = 'sql'
            reason = '审计视图、权限和部署工具摘要' if p == 'deploy/sf-risk/events.sql' else 'SQL 脚本'
        elif p.startswith('model/') or 'migration' in p.lower():
            kind = 'migration' if 'migrat' in p.lower() else 'other'
            doc = (p.startswith(('docs/', 'model/')) and p.endswith('.md')) or p.endswith('/README.md')
            if p.endswith('.go') or doc:
                entries = [read('git', '--literal-pathspecs', 'ls-tree', rev, '--', p) for rev in (base, sha)]
                if regular_files(entries):
                    if doc or p.endswith('_test.go'):
                        continue
                    if p == 'model/option.go':
                        if ghcr_history.reviewed_option(base, entries):
                            continue
                        if all(entries) and option_defaults_only(base, sha):
                            continue
                    if entries[1] and kind != 'migration' and p.startswith('model/'):
                        kind = 'model'
            reason = '数据模型或持久化逻辑' if p.startswith('model/') else '迁移路径'
        else:
            continue
        yield kind, f'Review DB migration: {p!r} ({reason}，需核对迁移与回滚方案)'


def review_merge(sha, before):
    require(re.fullmatch(SHA, before) and re.fullmatch(SHA, sha), 'Invalid merge')
    require(api('git/ref/heads/main')['object']['sha'] == sha, 'main moved')
    pulls = [x for x in api('commits/' + sha + '/pulls?per_page=100')
             if x.get('merge_commit_sha') == sha and x.get('merged_at')]
    require(len(pulls) == 1, 'Expected one merged release PR')
    pr = api('pulls/' + str(pulls[0]['number']))
    head = pr['head']['sha']
    require(pr['merged'] and pr['merged_by']['login'] == OWNER and pr['merge_commit_sha'] == sha
            and pr['head']['repo']['full_name'] == pr['base']['repo']['full_name'] == REPO
            and pr['head']['ref'] == 'develop' and pr['base']['ref'] == 'main'
            and re.fullmatch(SHA, head), 'Owner merge of develop into main required')
    review_changes(before, sha, source=head)
    runs = api('actions/workflows/ci.yml/runs?event=pull_request&head_sha=' + head + '&per_page=30')
    verify_pr_ci(runs['workflow_runs'], pr, before)
    return pr['number'], head, *verify_development(head, current_status(head, DEV_CHECK), pr['merged_at'])


def verify_development(head, dev, merged_at=None):
    match = re.fullmatch(r'(rc-[1-9][0-9]*-[1-9][0-9]*) · N100 6/6 通过 · (sha256:[0-9a-f]{64})', dev.get('description') or '')
    require(match and dev['state'] == 'success' and dev['creator']['login'] == OWNER
            and dev['target_url'] == run_url(match[1]) and (merged_at is None or dev['updated_at'] <= merged_at),
            'Successful pre-merge N100 development E2E required')
    run = api('actions/runs/' + match[1].split('-')[1])
    require(run['head_sha'] == head and run['head_branch'] == 'develop'
            and run['head_repository']['full_name'] == REPO and run['event'] == 'push'
            and run['path'] == '.github/workflows/release-ghcr.yml' and run['conclusion'] == 'success'
            and match[1] == f"rc-{run['id']}-{run['run_attempt']}", 'Unverified development workflow')
    return match[1], match[2]


def review_development(head, base):
    require(re.fullmatch(SHA, head) and re.fullmatch(SHA, base), 'Invalid PR revisions')
    # An open PR moves to the new commit before the build and N100 finish.
    for attempt in range(51):
        status = current_status(head, DEV_CHECK)
        if status and status.get('state') != 'pending':
            break
        require(attempt < 50, 'No N100 result for this commit. Check that develop published a candidate and rerun CI.')
        if not attempt:
            print('Waiting for the current development build and N100 6/6', flush=True)
        time.sleep(30)
    rc, index = verify_development(head, status)
    require(api('git/ref/heads/develop')['object']['sha'] == head, 'develop moved')
    require(api('git/ref/heads/main')['object']['sha'] == base, 'main moved')
    print('Verified development build and N100 6/6', rc, index)


def approved_source(ref, sha):
    """Read the exact successful dev run; never rebuild or resolve a moving dev tag."""
    require(ref == MAIN and ENV['GITHUB_EVENT_NAME'] == 'push'
            and ENV['GITHUB_ACTOR'] == ENV['GITHUB_TRIGGERING_ACTOR'] == OWNER,
            'Owner merge on main required')
    number, head, dev_rc, expected = review_merge(sha, ENV['BEFORE'])
    data = download(dev_rc.split('-')[1], dev_rc)
    verify_manifest(data, dev_rc, DEV, head)
    require(data.get('e2e') == 'n100-native-v1' and data.get('promotion') == 'reuse-v1'
            and data['index'] == expected and data.get('tools') == tools_hash(), 'Unverified dev artifact')
    check_index(data)
    require(inspect_digest(APP + ':' + dev_rc) == expected
            and inspect_digest(RISK + ':' + dev_rc) == data['risk']['digest'], 'Retagged dev candidate')
    return number, data


def promote_pair(ref, sha):
    number, source = approved_source(ref, sha)
    rc = 'rc-' + ENV['GITHUB_RUN_ID'] + '-' + ENV['GITHUB_RUN_ATTEMPT']
    data = dict(schema=2, repository=REPO, ref=MAIN, sha=sha, candidate=rc, contract=CONTRACT,
                tools=source['tools'], parent=ENV['BEFORE'], app=source['app'], risk=source['risk'],
                source=dict(pr=number, sha=source['sha'], candidate=source['candidate'], index=source['index']))
    validate(data, MAIN, sha, rc)
    # Rewrap only the index metadata. Both component descriptors are byte-for-byte identical.
    create_index(data)
    verify_manifest(data, rc, MAIN, sha)
    require(approved_source(ref, sha) == (number, source), 'Release evidence changed')
    tag(RISK, data['risk']['digest'], rc, 'sha-' + sha)
    tag(APP, data['index'], 'sha-' + sha)
    tag(APP, data['index'], *STABLE_TAGS, 'latest')
    require(api('git/ref/heads/main')['object']['sha'] == sha, 'Superseded release')
    tag(APP, data['index'], 'auto-approved')
    (Path(ENV['RUNNER_TEMP']) / 'candidate.json').write_text(json.dumps(data, indent=2))
    summary(data, f"Promoted {source['candidate']} from PR #{number} without rebuilding")


def main(command):
    require(ENV['GITHUB_REPOSITORY'] == REPO, 'Wrong repository')
    ref, sha = ENV['GITHUB_REF'], ENV['GITHUB_SHA']
    if command in ('review-changes', 'review-development'):
        require(ENV['GITHUB_EVENT_NAME'] == 'pull_request' and ENV['GITHUB_BASE_REF'] == 'main'
                and ENV['GITHUB_HEAD_REF'] == 'develop', 'Expected a develop to main PR')
        if command == 'review-changes':
            return review_changes(ENV['TARGET'], sha, source=ENV['SOURCE'])
        return review_development(ENV['SOURCE'], ENV['TARGET'])
    if command == 'promote-pair':
        return promote_pair(ref, sha)
    require(ref == DEV and ENV['GITHUB_EVENT_NAME'] == 'push', 'Only develop pushes may build')
    if command == 'package-tools':
        return package_tools(Path(__file__).resolve().parents[1], Path(ENV['RUNNER_TEMP']) / 'speedfaster-ops.tar.gz')
    require(command in ('plan', 'publish', 'candidate'), 'Unknown command')
    return {'plan': plan, 'publish': publish, 'candidate': candidate}[command](ref, sha)


if __name__ == '__main__':
    main(sys.argv[1])
