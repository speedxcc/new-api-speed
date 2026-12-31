#!/usr/bin/env python3
"""Single-host Compose deployment. No checkout of remote code in admin commands."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import subprocess as sp
import sys
import tarfile
import time

from release_manifest import (CHANNELS, CONTRACT, DEV, DEV_TAGS, DIGEST, OLD_DEV, SHA,
                              STABLE_TAGS, decode_index, validate, verify_component)

OPS = Path(__file__).resolve().parent
ROOT = OPS.parents[2]
EXTRAS = ['guard', 'sf-trace', 'risk']
CONFIG = Path(os.getenv('SF_RISK_CONFIG', '/etc/speedfaster/settings.json')).resolve()
STORE = CONFIG.parent / 'deployments'
DOCKER = ['docker']
SWITCH_CHECKPOINT = True
VAR = ('SF_RISK_SECRET', 'READER_PW', 'OPERATOR_PW')


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def run(*args, capture=False, timeout=120, **kwargs):
    if capture:
        kwargs['stdout']=sp.PIPE
    p = sp.run(list(map(str,args)),
               timeout=timeout, check=True, **kwargs)
    return p.stdout.decode().strip() if capture else ''


def docker(*args, **kw):
    return run(*DOCKER, *args, **kw)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(path, value):
    tmp = path.with_name(path.name + '.tmp-' + secrets.token_hex(4))
    with tmp.open('x') as f:
        json.dump(value, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp,path)
    sync_dir(path.parent)


def load(path):
    return json.loads(path.read_text())


FEED = '/run/sf-routes'


def feed_enabled(data):
    return bool(data and data.get('route_env', {}).get('SF_ROUTE_DIR') == FEED)


def check_route_capability(labels):
    require(labels.get('io.speedfaster.dynamic-routes') == '1', 'Dynamic route image required')


def verified_routes(result, *, require_full):
    if not isinstance(result, dict):
        return False
    slots, matched = result.get('slots'), result.get('matched')
    if type(slots) is not int or type(matched) is not int or not 0 < matched <= slots <= 4096:
        return False
    missing = result.get('unresolved')
    if result.get('coverage') == 'ready':
        return matched == slots and missing == []
    return (not require_full and result.get('coverage') == 'partial'
            and isinstance(missing, list) and bool(missing)
            and all(type(cid) is int and cid > 0 for cid in missing))


def route_environment(c):
    require(c.get('route_mode', 'dynamic') == 'dynamic' and
            not {'key_routes','channels','shared_user_id','shared_key_id'}.intersection(c),
            'Remove static routes and configure the dynamic resolver before updating')
    matching = c.get('secrets',{}).get('SF_ROUTE_KEY','')
    require(isinstance(matching,str) and re.fullmatch(r'[0-9a-f]{64}',matching)
            and all(matching != c['secrets'].get(k) for k in VAR),
            'A dedicated 32-byte matching secret is required')
    return dict(SF_ROUTE_DIR=FEED, TARGETS=c['targets'])


def settings():
    require(ROOT not in CONFIG.parents, 'Keep settings outside the checkout')
    require(CONFIG.parent.stat().st_uid==os.geteuid() and not CONFIG.parent.stat().st_mode & 0o022,'Unsafe settings directory')
    require(CONFIG.stat().st_uid == os.geteuid() and CONFIG.stat().st_mode & 0o077 == 0,
            'Configuration must be owned by this user and have mode 0600')
    c = load(CONFIG)
    for k in ('project','service','app_network','sub_network','sub_host','pg_host','pg_database','operator'):
        require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9_.-]*', c[k]), 'Invalid '+k)
    require(re.fullmatch('[a-z0-9][a-z0-9_-]*',c['project']) and c['service'] not in EXTRAS,'Invalid Compose project or service')
    # Legacy deployments must disconnect any external scanner before migration.
    require(c.get('guard_enabled',False) is False, 'Disconnect the old external auditor before upgrading')
    c.pop('guard_enabled',None)
    require(Path(c['compose']).is_absolute() and Path(c['compose']).is_file(),'Missing original Compose file')
    route_environment(c)
    require(all(type(c[k]) is int and 0<c[k]<65536 for k in ('pg_port','sub_port')),'Invalid port')
    users=c['targets'].split(',') if c['targets'] else []
    require(len(users)<=100 and all(re.fullmatch('[1-9][0-9]{0,8}:[A-Za-z0-9_-]{1,20}',u) for u in users) and len(set(u.split(':')[0] for u in users))==len(users),'Invalid or duplicate target')
    if c.get('health_url'):
        require(re.fullmatch(r'http://127\.0\.0\.1:[0-9]+/api/status',c['health_url']),'Invalid health URL')
    require(Path(c['compose']).name=='docker-compose.yml' and c['service']=='new-api','Expected original New API compose layout')
    s=c['secrets']
    require(all(isinstance(s[k],str) and '\n' not in s[k] and '\0' not in s[k] for k in VAR),'Bad credentials')
    require(len(s['SF_RISK_SECRET'])>=32 and s['OPERATOR_PW'] and s['READER_PW'],'Fill required secrets')
    # Whitelist the only credentials the worker needs, including on older hosts.
    c['secrets']={k:s[k] for k in VAR + ('SF_ROUTE_KEY',)}
    return c


def inspect_image(ref):
    fmt = '{{.Id}} {{json .Config.Labels}}'
    result = docker('image', 'inspect', '--format', fmt, ref, capture=True)
    image_id, labels = result.split(' ', 1)
    require(re.fullmatch(DIGEST, image_id), 'Invalid Docker image ID')
    return image_id, json.loads(labels) or {}


def channel_manifest(c, revision=None):
    base, channel = c['image_owner'], c['release_channel']
    require(base in ('ghcr.io/speedxcc', '127.0.0.1:15050/speedxcc'), 'Unknown image owner')
    require(channel in CHANNELS, 'Unknown release channel')
    if revision is not None:
        require(re.fullmatch(SHA, revision), 'Specify a full 40-character Git SHA')
    tag = 'sha-' + revision if revision and channel not in STABLE_TAGS else channel
    raw = docker('buildx', 'imagetools', 'inspect', '--raw', base + '/new-api-speed:' + tag, capture=True)
    # A fast-forward of the same SHA to main shares sha-* with the development build.
    # Only the current dev RC may resolve this collision. Keep both sources pinned.
    if channel in DEV_TAGS and revision:
        try:
            return decode_index(raw, CHANNELS[channel], revision)
        except ValueError:
            decode_index(raw, CHANNELS['staging'], revision)
            dev = channel_manifest(c)
            require(dev['sha'] == revision, 'No current dev candidate for the requested revision')
            by_rc = docker('buildx','imagetools','inspect','--raw',
                           base + '/new-api-speed:' + dev['candidate'], capture=True)
            require(decode_index(by_rc, CHANNELS[channel], revision) == dev, 'Development RC mismatch')
            return dev
    return decode_index(raw, CHANNELS[channel], revision)


def resolve_images(c, data, current=None, risk_only=False):
    if risk_only:
        require(current and current['app'] == data['app'],
                'Risk-only update requires the same approved app. Use a verified joint update first.')
    for key, name in (('app', 'new-api-speed'), ('risk', 'sf-risk')):
        if current and current[key] == data[key]:
            ref = current[key + '_id']
        else:
            ref = c['image_owner'] + '/' + name + '@' + data[key]['digest']
            docker('pull', '--quiet', ref, timeout=1200)
        image_id, labels = inspect_image(ref)
        verify_component(labels, key, data[key])
        data[key + '_id'] = image_id
    return data


def images(version):
    path = STORE / version / 'images.json' if version else None
    if not path or not path.is_file():
        return None
    data = load(path)
    if data.get('schema') != 2:
        return None  # first transition from a legacy paired release
    return validate_installed(data, DEV if data['ref'] == OLD_DEV else data['ref'])


def validate_installed(data, ref):
    # Only installed, direct pairs can cross the old development branch boundary.
    # Keep their original metadata intact for joint rollback. No registry reads use this.
    legacy = data['contract'] == {'api':'v1','state':'1','ops':'2'}
    old_branch = data['ref'] == OLD_DEV
    require(not data.get('guard_enabled') and
            (not (legacy or old_branch) or data.get('native_trace') is True),
            'Upgrade the previous release to direct native auditing first')
    checked = dict(data)
    if old_branch:
        require(ref == DEV, 'Historical development release outside development')
        checked['ref'] = DEV
    if legacy:
        checked['contract'] = CONTRACT
    validate(checked, ref)
    return data


def changed_services(service, before, after):
    changes = []
    if not before or not after or before['app_id'] != after['app_id'] or feed_enabled(before) != feed_enabled(after):
        changes.append(service)
    if (not before or not after or before['risk_id'] != after['risk_id']
            or before.get('route_env') != after.get('route_env')):
        changes.append('risk')
    return changes


def overlay(c, release, app, risk):
    # Values stored in the release metadata contain references, never the passwords.
    def secret(k):
        return '${SF_DEPLOY_'+k+'}'
    peer = c['sub_host']+':'+str(c['sub_port'])
    networks={'sfapp':{'external': True, 'name':c['app_network']}}
    sub='sfapp'
    if c['app_network']!=c['sub_network']:
        sub='sfsub'
        networks[sub]={'external':True,'name':c['sub_network']}
    both=list(networks)
    defaults={'image':risk,'restart':'unless-stopped','read_only':True,'cap_drop':['ALL'],
              'security_opt':['no-new-privileges:true'],'init':True}
    health={'interval':'15s','timeout':'6s','start_period':'25s','retries':3}
    env={k:secret(k) for k in VAR}
    env.update(SF_NEWAPI_URL='http://'+c['service']+':3000', SF_SUB_URL='http://'+peer,
               SF_OPERATOR=c['operator'], SF_PG_HOST=c['pg_host'],SF_PG_DATABASE=c['pg_database'],
               SF_PG_PORT=str(c['pg_port']), **route_environment(c),
               AUTO_DISABLE='false')
    services={
        c['service']:{'image':app,'environment':{'SF_RISK_SECRET':secret('SF_RISK_SECRET'),'ERROR_LOG_ENABLED':'true'},
                      'labels':{'com.centurylinklabs.watchtower.enable':'false'}},
        'risk':{**defaults,'environment':env,'networks':both,'volumes':['sfpolicy:/policy','sfstate:/state'],
                'healthcheck':{**health,'test':['CMD','node','ops/check.mjs','heartbeat']}},
    }
    volumes={'sfpolicy':{},'sfstate':{}}
    volumes['sfroutes']={}
    gateway=services[c['service']]
    gateway['environment'].update(SF_ROUTE_KEY=secret('SF_ROUTE_KEY'),
                                  SF_ROUTE_DIR=FEED, SF_ROUTE_ORIGIN='http://'+peer)
    gateway['volumes']=['sfroutes:'+FEED]
    services['risk']['volumes'].append('sfroutes:'+FEED+':ro')
    return {'services':services,'networks':networks,'volumes':volumes}


class Deploy:
    def __init__(self,c):
        self.c=c
        self.service=c['service']
        self.prefix=['compose','-p',c['project'],'-f',c['compose']]
        self.env={**os.environ,**{'SF_DEPLOY_'+k:c['secrets'][k] for k in VAR}}
        self.env['SF_DEPLOY_SF_ROUTE_KEY']=c['secrets']['SF_ROUTE_KEY']
        self.current=STORE/'current.json'
        self.pending=STORE/'pending.json'
        self.identity=[c[k] for k in ('compose','project','service')]
        require(not os.environ.get('DOCKER_HOST') or os.environ['DOCKER_HOST'].startswith('unix://'),'Local Docker socket only')
        endpoint=docker('context','inspect','--format','{{.Endpoints.docker.Host}}',capture=True)
        require(endpoint.startswith('unix://'),'Refusing remote Docker context')
        self.state=load(self.current) if self.current.exists() else dict(identity=self.identity,active=None,previous=None)
        require(self.state['identity']==self.identity,'Configuration targets a different stack')

    def compose(self,version,*args,**kwargs):
        files=[] if not version else ['-f',STORE/version/'overlay.json']
        return docker(*self.prefix,*files,*args,env=self.env,**kwargs)

    def preflight(self):
        names=self.compose(None,'config','--services',capture=True).splitlines()
        require(self.service in names and 'mysql' in names and not set(names).intersection(EXTRAS),'Wrong service name or reserved risk service already defined')
        # The base compose file omits services created by an older overlay.
        running=docker('ps','--filter','label=com.docker.compose.project='+self.c['project'],
                       '--format','{{.Label "com.docker.compose.service"}}',capture=True).splitlines()
        require('guard' not in running, 'Disconnect and stop the running legacy external auditor before upgrading')
        for key in ['app_network','sub_network']:
            docker('network','inspect','--format','{{.Name}}',self.c[key],capture=True)
        cid=self.compose(None,'ps','-q',self.service,capture=True)
        require(re.fullmatch('[a-f0-9]{12,64}',cid),'Expected exactly one running New API container')
        nets=json.loads(docker('inspect','-f','{{json .NetworkSettings.Networks}}',cid,capture=True))
        require(self.c['app_network'] in nets,'New API is not on app_network')
        return docker('inspect','-f','{{.Image}}',cid,capture=True)

    def init_db(self):
        c=self.c
        for k in ('pg_container','pg_owner'):
            require(re.fullmatch('[A-Za-z0-9_][A-Za-z0-9_.-]*',c[k]),'Set '+k+' before init-db')
        # Password travels over stdin, never in the command line. Refuse to change existing roles.
        pw=c['secrets']['READER_PW']
        require(re.fullmatch('[A-Za-z0-9_-]{32,128}',pw),'Use a generated base64url reader password')
        statement=(OPS.parent/'events.sql').read_text().replace('BEGIN;',"""BEGIN;
SET LOCAL search_path=public,pg_catalog;
CREATE ROLE risk_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '"""+pw+"""';""",1)
        docker('exec','-i',c['pg_container'],'psql','-Xq','-v','ON_ERROR_STOP=1','-U',c['pg_owner'],'-d',c['pg_database'],
               input=statement.encode(),capture=True,stderr=sp.DEVNULL)
        print('Created read-only view and role. No original table changed.')

    def health(self,v,check_operator=True,require_full_routes=False):
        def check(step,*args):
            self.compose(v,'exec','-T','risk','node','ops/check.mjs',step,*args,capture=True,
                         stderr=sp.DEVNULL,timeout=16)
        start=int(time.time())
        steps=['heartbeat','db','app','admin']
        for step in steps:
            for attempt in range(16):
                try:
                    check(step,*([str(start)] if step=='heartbeat' else []))
                    break
                except sp.CalledProcessError:
                    require(attempt<15,'Failed component check: '+step)
                    time.sleep(2)
        if self.c.get('health_url'):
            for attempt in range(36):
                try:
                    raw=run('curl','--noproxy','*','-fsS','--max-time','5',self.c['health_url'],capture=True)
                    if json.loads(raw).get('success') is True:
                        break
                except (sp.CalledProcessError,ValueError):
                    pass
                require(attempt<35,'New API host health check failed')
                time.sleep(5)
        if feed_enabled(images(v)):
            check('resolver')
            for attempt in range(16):
                try:
                    raw=self.compose(v,'exec','-T','risk','node','ops/routing.mjs',capture=True,
                                     stderr=sp.DEVNULL,timeout=16)
                    result=json.loads(raw)
                    if verified_routes(result, require_full=require_full_routes):
                        if result['coverage']=='partial':
                            print('Warning: partial route coverage',flush=True)
                        break
                except (sp.CalledProcessError,ValueError,sp.TimeoutExpired):
                    pass
                require(attempt<15,'Dynamic route coverage unavailable')
                time.sleep(2)
        if check_operator:
            check('operator')
        print('Healthy:',v,flush=True)

    def mysql_backup(self):
        output = run('bash', OPS/'server.sh', 'mysql-backup', capture=True, timeout=3600)
        path = Path(output.rpartition('\n')[2])
        require(path.parent == Path(self.c['compose']).parent/'backups'
                and path.match('new-api_*.sql.gz') and path.is_file() and not path.is_symlink(),
                'Invalid MySQL backup')
        print('Backup:', path, flush=True)
        return path

    def backup(self,v):
        require(v,'No active risk release')
        dest=STORE/'backups'
        dest.mkdir(exist_ok=True)
        token='snapshot-'+secrets.token_hex(8)
        tmp=dest/(token+'.partial')
        path=dest/(time.strftime('%Y%m%dT%H%M%SZ',time.gmtime())+'-'+v+'-'+token+'.tar.gz')
        def execute(*args,**kw):
            return self.compose(v,'exec','-T','risk',*args,**kw)
        folder='/state/'+token
        try:
            execute('node','ops/backup.mjs',folder,timeout=900)
            with tmp.open('xb') as f:
                execute('tar','-czf','-','-C',folder,'events.sqlite','settings.json',stdout=f,timeout=900)
                f.flush()
                os.fsync(f.fileno())
            with tarfile.open(tmp) as archive:
                require(sorted(archive.getnames())==['events.sqlite','settings.json'],'Incomplete backup')
                for item in archive:
                    require(item.isreg() and item.size>0,'Invalid backup')
                    with archive.extractfile(item) as stream:
                        while stream.read(1<<20):
                            pass
            os.replace(tmp,path)
            sync_dir(dest)
            # Only prune complete snapshots created by this tool.
            snapshots=sorted(dest.glob('*-snapshot-*.tar.gz'))
            for older in snapshots[:-14]:
                if re.fullmatch(r'\d{8}T\d{6}Z-[0-9a-f]{12}-[0-9a-f]{8}-snapshot-[0-9a-f]{16}\.tar\.gz',older.name):
                    older.unlink()
            print('Backup:',path,flush=True)
            return path
        finally:
            tmp.unlink(missing_ok=True)
            execute('node','-e',"require('fs').rmSync(process.argv[1],{recursive:true,force:true})",folder,timeout=60)

    def verify_active(self, active, current, old_image):
        if not current:
            return
        require(current['app_id'] == old_image, 'Running app differs from the recorded release')
        for service, field in (('risk', 'risk_id'), ('sf-trace', 'proxy_id')):
            if field not in current:
                continue
            cid = self.compose(active, 'ps', '-q', service, capture=True)
            require(re.fullmatch('[a-f0-9]{12,64}', cid), 'Expected one running ' + service)
            require(docker('inspect', '-f', '{{.Image}}', cid, capture=True) == current[field],
                    'Unexpected running image: ' + service)

    def stage(self, old_image, revision=None, risk_only=False, rollback_risk=False):
        active = self.state['active']
        current = images(active)
        self.verify_active(active, current, old_image)
        if risk_only:
            require(current and current['contract']==CONTRACT,'Use a joint update to migrate the API contract')
            require(current['ref']==CHANNELS[self.c['release_channel']], 'Use a joint update to migrate the branch')
        if current and not current.get('native_trace'):
            require(not risk_only, 'First native trace deployment requires a joint update')
            require(self.c.get('direct_channels_ready') is True, 'Point legacy channels directly to Sub2API and confirm direct_channels_ready')
        if rollback_risk:
            previous = images(self.state.get('risk_previous'))
            require(current and previous and previous['contract']==CONTRACT and previous.get('native_trace'), 'No earlier compatible risk release')
            require(previous['ref'] == current['ref'] == CHANNELS[self.c['release_channel']],
                    'Cannot mix release channels')
            # This local combination was not published as a candidate. Preserve both sources.
            data = {**current, 'risk': previous['risk'], 'risk_id': previous['risk_id'],
                    'risk_rollback_from': self.state['risk_previous']}
            for key in ('app', 'risk'):
                _, labels = inspect_image(data[key + '_id'])
                verify_component(labels, key, data[key])
        else:
            data = channel_manifest(self.c, revision)
            if current:
                require(current['ref'] == data['ref'] or not risk_only, 'Cannot mix release channels')
            resolve_images(self.c, data, current, risk_only)

        version = data['sha'][:12] + '-' + secrets.token_hex(4)
        prefix = self.c['project'] + '-sf'
        release = STORE/version
        for key in ('app','risk'):
            _, labels = inspect_image(data[key+'_id'])
            check_route_capability(labels)
            require(labels.get('io.speedfaster.native-trace') == '1', 'Native trace image required: '+key)
        data['native_trace'] = True
        old = load(STORE/active/'overlay.json') if current else None
        data['route_env'] = route_environment(self.c)
        if risk_only:
            require(feed_enabled(current), 'First dynamic deployment requires a joint update')
            if rollback_risk:
                require(previous.get('route_env') == data['route_env'],
                        'Previous worker requires a different deployment configuration')
        changes = changed_services(self.service, current, data)
        if not changes:
            print('Already running the selected images. No containers changed.')
            return None
        print('Staging', version, 'services:', ', '.join(changes), flush=True)
        release.mkdir()
        manifest = overlay(self.c,release,'','')
        if risk_only:
            # An isolated update must not replace application or network settings.
            manifest['networks'] = old['networks']
            manifest['services']['risk'] = old['services']['risk']
            env = manifest['services']['risk']['environment']
            env.update(data['route_env'])
        services = manifest['services']
        for name, key, suffix in [(self.service, 'app_id', 'newapi'), ('risk', 'risk_id', 'risk')]:
            if name not in changes:
                services[name] = old['services'][name]
                continue
            local = prefix + '-' + suffix + ':' + version
            docker('image', 'tag', data[key], local)
            services[name]['image'] = local
        save(release/'images.json', data)
        save(release/'overlay.json', manifest)
        risk = services['risk']['image']
        docker('run', '--rm', '--network', 'none', risk, 'node', '--test', timeout=90)
        # Before touching New API, verify the reader's actual access to the audit view.
        docker('run','--rm','--network',self.c['sub_network'],'-e','READER_PW',
               '-e','SF_PG_DATABASE='+self.c['pg_database'],'-e','SF_PG_HOST='+self.c['pg_host'],
               '-e','SF_PG_PORT='+str(self.c['pg_port']),risk,'node','ops/check.mjs','resolver',
               env={**os.environ,'READER_PW':self.c['secrets']['READER_PW']})
        self.compose(version,'config','--quiet')
        if not self.state['active']:
            # Tag the exact image in use, even if the base compose uses a moving tag.
            fallback=prefix+'-before:'+version
            docker('image','tag',old_image,fallback)
            save(release/'original.json',{'services':{self.service:{'image':fallback}}})
        return version

    def activate(self,v,changes):
        target = load(STORE/v/'overlay.json')['services']
        require('guard' not in target, 'Refusing legacy external auditor')
        selected = [name for name in changes if name in target and name in (self.service,'risk')]
        require(selected, 'No applicable services')
        self.compose(v,'up','-d','--no-build','--no-deps','--pull','never',*selected,timeout=300)
        pending = load(self.pending)
        other = pending['active'] if pending['candidate']==v else pending['candidate']
        # First activation must prove full coverage. Later releases also compare
        # individual bindings before and after the switch in production_pull.
        self.health(v,require_full_routes=not feed_enabled(images(other)))
        # Remove only explicitly retired services of this project, never unrelated orphans.
        if other:
            prior = load(STORE/other/'overlay.json')['services']
            retired = [k for k in ('guard','sf-trace') if k in prior and k not in target]
            if retired:
                self.compose(other,'rm','-s','-f',*retired,timeout=90)

    def recover(self):
        old=load(self.pending)
        require(old['identity']==self.identity,'Unexpected deployment target')
        changes=old.pop('services', [self.service, 'risk'])
        prev=old['active']
        if prev:
            self.activate(prev,changes)
        else:
            # Only reverse the new services. Never tear down the whole stack or delete volumes.
            v=old['candidate']
            self.compose(v,'stop','risk')
            docker(*self.prefix,'-f',STORE/v/'original.json','up','-d','--no-build','--no-deps','--pull','never',self.service,env=self.env)
            for attempt in range(36):
                try:
                    status=self.compose(None,'exec','-T',self.service,'wget','-qO','-','http://127.0.0.1:3000/api/status',capture=True,stderr=sp.DEVNULL,timeout=8)
                    if json.loads(status).get('success'):
                        break
                except (sp.CalledProcessError,ValueError,sp.TimeoutExpired):
                    pass
                require(attempt<35,'Original app failed health check')
                time.sleep(5)
        old.pop('candidate')
        save(self.current,old)
        self.pending.unlink()
        sync_dir(self.pending.parent)
        print('Previous configuration restored')

    def switch(self, v, risk_only=False, *, before_activate=None):
        if v is None:
            return
        old = self.state['active']
        before, after = images(old), images(v)
        if after:
            require(after.get('native_trace'), 'Cannot select a legacy proxy release')
        require(feed_enabled(after), 'Refusing deployment with stale static routes')
        require(after['route_env'] == route_environment(self.c), 'Selected deployment does not match settings')
        changes = changed_services(self.service, before, after)
        require(changes, 'No service changes to activate')
        require(not risk_only or changes == ['risk'], 'Unexpected non-risk changes')
        ticket = {**self.state, 'candidate': v, 'services': changes}
        if before_activate is not None:
            # Always produce fresh rolling snapshots. Production archives these same files
            # and commits the verified journal before we create pending or change services.
            require(old and not self.pending.exists() and load(self.current) == self.state,
                    'Deployment state changed before checkpoint')
            before_activate(ticket, self.mysql_backup(), self.backup(old))
            require(not self.pending.exists() and load(self.current) == self.state,
                    'Deployment state changed during checkpoint')
        else:
            if self.service in changes:
                self.mysql_backup()
            if old:
                self.backup(old)
        previous_risk = self.state.get('risk_previous')
        if 'risk' in changes:
            previous_risk = old if before and after and before['ref'] == after['ref'] and before.get('contract') == after.get('contract') == CONTRACT else None
        save(self.pending, ticket)
        try:
            self.activate(v, changes)
            previous = old if before and before.get('native_trace') else None
            save(self.current, dict(identity=self.identity, active=v, previous=previous,
                                    risk_previous=previous_risk if previous else None))
            self.pending.unlink()
        except (Exception, KeyboardInterrupt):
            print('Activation failed; restoring previous release', file=sys.stderr)
            self.recover()
            raise
        sync_dir(self.pending.parent)
        print('Active:', v)

    def execute(self,cmd,revision=None,risk_only=False):
        if cmd=='init-db':
            return self.init_db()
        if self.pending.exists():
            require(cmd=='rollback','Interrupted release. Use rollback before another operation.')
            if risk_only:
                pending = load(self.pending)
                require(pending.get('active') and pending.get('services') == ['risk'],
                        'Interrupted joint update. Use rollback without a component.')
            return self.recover()
        active=self.state['active']
        if cmd=='backup':
            self.mysql_backup()
            if active:
                self.backup(active)
            return
        if cmd=='healthcheck':
            require(active,'Not installed')
            return self.health(active)
        img=self.preflight()
        if cmd=='plan':
            print('Native trace, Sub2API audit, penalty worker')
            if images(active):
                data=images(active)
                print('Running:', data['app']['revision'], 'risk:', data['risk']['revision'],
                      'previous risk release:', self.state.get('risk_previous'))
                print('App digest:', data['app']['digest'], 'risk digest:', data['risk']['digest'])
                if data.get('risk_rollback_from'):
                    print('Local risk rollback from:', data['risk_rollback_from'])
                else:
                    print('Candidate:', data['candidate'])
            print('Images:', self.c['image_owner'], self.c['release_channel'])
            print('Target:',self.identity,'active:',active,'previous:',self.state['previous'])
            return
        if risk_only:
            require(active and cmd in ('update','rollback'), 'Install a v2 release first')
            return self.switch(self.stage(img,revision,True,cmd=='rollback'),True)
        if cmd=='rollback':
            prev=self.state['previous']
            if not prev and active and (STORE/active/'original.json').is_file():
                require(not feed_enabled(images(active)), 'No compatible dynamic rollback')
                self.mysql_backup()
                self.backup(active)
                save(self.pending,dict(identity=self.identity,active=None,previous=None,candidate=active))
                return self.recover()
            require(prev,'No earlier managed release')
            return self.switch(prev)
        require((cmd=='install')==(not active),'Use install once, then update')
        self.switch(self.stage(img,revision))


LEGACY_SIGNATURE='21129986d9b9a09e9f5ad8f7f685664864574eaa597e97901932008cac87a19e'

def integrate(cmd,c):
    """Recognize the user's update script, without storing its secrets in the checkout."""
    import shlex
    import stat
    target=Path(c['compose']).parent/'deploy.sh'
    require(target.is_file() and not target.is_symlink(),'Expected regular deploy.sh next to Compose')
    info=target.stat()
    require(info.st_uid==os.geteuid() and not info.st_mode & 0o022,'Unsafe deploy.sh owner or permissions')
    original=target.read_bytes()
    backup=STORE/'legacy-deploy.sh'
    if cmd=='attach':
        require(not backup.exists() and b'SF_MANAGED_DEPLOY' not in original,'Entry already attached')
        # Compare the executable body, excluding only the private assignment.
        require(script_signature(original)==LEGACY_SIGNATURE,'Unexpected deploy.sh revision; review before adapting')
        header='#!/bin/bash\n# SF_MANAGED_DEPLOY\nexport SF_RISK_CONFIG='+shlex.quote(str(CONFIG))
        header+='\nexport SF_REPO='+shlex.quote(str(ROOT))+'\n'
        new=(header+'exec bash "$SF_REPO/deploy/sf-risk/ops/server.sh" "$@"\n').encode()
        with backup.open('xb') as f:
            f.write(original)
    else:
        require(b'SF_MANAGED_DEPLOY' in original and backup.exists(),'No installed dispatcher')
        require(not (STORE/'pending.json').exists() and not ((STORE/'current.json').exists() and load(STORE/'current.json')['active']),
                'Rollback the managed stack first')
        new=backup.read_bytes()
    temp=target.with_name('.sf-dispatch-'+secrets.token_hex(6))
    try:
        with temp.open('xb') as out:
            out.write(new)
        os.chown(temp,info.st_uid,info.st_gid)
        os.chmod(temp,stat.S_IMODE(info.st_mode))
        run('bash','-n',temp,stderr=sp.DEVNULL)
        require(target.read_bytes()==original,'deploy.sh changed')
        os.replace(temp,target)
    finally:
        temp.unlink(missing_ok=True)
    if cmd=='detach':
        backup.rename(STORE/('legacy-'+secrets.token_hex(6)+'.sh'))
    print('Dispatcher:',cmd,'at',target)


def script_signature(raw):
    import hashlib
    # Hash only non-secret lines. Accept LF/CRLF and an optional trailing newline.
    public=[line for line in raw.splitlines() if not line.startswith(b'MYSQL_ROOT_PW=')]
    return hashlib.sha256(b'\n'.join(public)).hexdigest()


def main():
    os.umask(0o077)
    arg=argparse.ArgumentParser()
    arg.add_argument('command',choices=['init','attach','detach','init-db','plan','install','update','backup','rollback','healthcheck'])
    arg.add_argument('selection',nargs='?')
    arg.add_argument('sha',nargs='?')
    args=arg.parse_args()
    cmd=args.command
    risk_only=args.selection=='risk'
    require(not risk_only or cmd in ('update','rollback'),'Unsupported component command')
    require(not args.sha or risk_only,'Unexpected argument')
    revision=args.sha if risk_only else args.selection
    require(revision is None or (cmd in ('install','update') and re.fullmatch(SHA,revision)),'Unexpected revision')
    if cmd=='init':
        require(ROOT not in CONFIG.parents and not CONFIG.exists(),'Choose a new file outside the checkout')
        CONFIG.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        sample=load(OPS/'settings.example.json')
        for k in ('SF_RISK_SECRET','READER_PW'):
            sample['secrets'][k]=secrets.token_urlsafe(40)
        sample['secrets']['SF_ROUTE_KEY']=secrets.token_hex(32)
        with CONFIG.open('x') as out:
            json.dump(sample,out,indent=2)
        print('Edit the private file before installation:',CONFIG)
        return
    cfg=settings()
    STORE.mkdir(mode=0o700,exist_ok=True)
    with (STORE/'lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if cmd in ('attach','detach'):
            return integrate(cmd,cfg)
        Deploy(cfg).execute(cmd,revision,risk_only)


if __name__=='__main__':
    try:
        main()
    except (RuntimeError,OSError,ValueError,KeyError,TypeError,sp.SubprocessError,tarfile.TarError) as error:
        sys.exit('Deployment stopped: '+str(error))
