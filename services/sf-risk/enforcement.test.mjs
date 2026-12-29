import test from 'node:test'
import assert from 'node:assert/strict'
import {openStore} from './store.mjs'
import {enforcement} from './enforcement.mjs'
import {resolveSnapshot,proofBinding} from './dynamic.mjs'
import {validate} from './config.mjs'

const targets=new Map([[15,'riskcase']])
const defaults={version:1,tiered:true,enabled:true,threshold:3,temporaryAt:2,minutes:1440,hours:24,users:[15]}
function setup(t){
  const db=openStore(':memory:')
  t.after(()=>db.close())
  const user={id:15,role:1,username:'riskcase',status:1}
  const p={...defaults}
  let clock=10000
  const advance=seconds=>clock+=seconds
  const calls=[]
  const slot={channel:5,generation:'a'.repeat(32),fingerprint:'b'.repeat(64)}
  const match={pos:1,kid:11,uid:2,expires:null}
  const source={refresh:async()=>resolveSnapshot({at:clock,slots:[slot],invalid:[]},[match],clock)}
  const strike=trace=>{
    const row={trace,model:'test',time:++clock,source:'native',api_key_id:11,user_id:2}
    const routes=resolveSnapshot({at:clock,slots:[slot],invalid:[]},[match],clock)
    row.proof=proofBinding(routes,{...slot,at:clock},row,clock)
    db.enqueue([row],routes,clock)
    db.accept(row,{user_id:15,request_id:'front-'+trace,channel:5,token_id:2},true)
  }
  const deps={targets,source,current:()=>p,getUser:async()=>user,db,log:()=>{},reason:e=>e.message,now:()=>clock,manage:async(_,kind)=>{
    calls.push(kind)
    user.status=kind==='enable'?1:2
  }}
  return {deps,p,user,calls,advance,strike,slot,match,...enforcement(deps)}
}
test('graduated policy rejects impossible order, nonpositive durations and extreme values',()=>{
  for(const diff of [{temporaryAt:1},{threshold:2},{temporaryAt:2.4},{tiered:1},{minutes:0},{minutes:525601}]){
    assert.throws(()=>validate({...defaults,...diff},targets),/invalid_policy/)
  }
})
test('one warning, day-long hold, restart, expiry then permanent on fresh strike',async t=>{
  const s=setup(t)
  s.strike('1')
  await s.enforce()
  await s.enforce()
  assert.equal(s.warning(15),true)
  assert.equal(s.deps.db.one('SELECT count(*) n FROM actions').n,1)
  s.strike('2')
  await s.enforce()
  assert.equal(s.holds()[0].expires-s.holds()[0].started,86400)
  s.p.enabled=false
  s.advance(86399)
  const restarted=enforcement(s.deps)
  await restarted.expire()
  assert.equal(s.user.status,2)
  s.advance(1)
  await restarted.expire()
  assert.equal(s.user.status,1)
  s.p.enabled=true
  await restarted.enforce()
  assert.equal(s.holds().length,0)
  s.strike('3')
  await s.enforce()
  assert.equal(s.holds()[0].expires,null)
  s.advance(1e7)
  await restarted.expire()
  assert.deepEqual(s.calls,['disable','enable','disable'])
  await s.action(15,'enable','3',true,1)
  assert.equal(s.progress(15).strikes,0)
})
test('manual holds need a reason or verified event, honor identity and never re-enable a newer hold',async t=>{
  const s=setup(t)
  await assert.rejects(s.action(15,'disable','',true,1,1),/no_strike/)
  await assert.rejects(s.action(15,'disable','',true,1,-1,'test'),/invalid_action/)
  await s.action(15,'disable','',true,1,1,'test')
  const id=s.holds()[0].trace
  await s.action(15,'enable',id,true,1)
  await s.action(15,'disable','',true,1,1,'other')
  await assert.rejects(s.action(15,'enable',id,true,1),/not_owned/)
  s.user.role=10
  s.advance(61)
  await s.expire()
  assert.equal(s.holds()[0].stage,'review')
  assert.equal(s.user.status,2)
})
test('unknown expiry outcome never replays; manual releases discard progression',async t=>{
 const s=setup(t)
 s.strike('1')
 s.strike('2')
 await s.enforce()
 await s.action(15,'enable','2',true,1)
 assert.equal(s.progress(15).strikes,0)
 await s.action(15,'disable','',true,1,1,'test')
 s.advance(61)
 let n=0
 const service=enforcement({...s.deps,manage:async()=>{n++;throw Error('timeout')}})
 await service.expire()
 await service.expire()
 assert.equal(n,1)
 assert.equal(s.holds()[0].stage,'review')
})
test('historical non-native strikes cannot trigger a new sanction',async t=>{
  const s=setup(t)
  s.deps.db.run("INSERT INTO events(uid,status,time,trace,source) VALUES(15,'strike',?,'old','guard')",s.deps.now())
  assert.equal(s.progress(15).strikes,0)
  await assert.rejects(s.action(15,'disable','old',true,1),/no_strike/)
  assert.equal(s.calls.length,0)
})

test('refresh fails closed and a rotated key cannot contribute a previous strike',async t=>{
  const s=setup(t)
  s.strike('first')
  s.slot.fingerprint='c'.repeat(64)
  s.strike('second')
  await s.enforce()
  assert.equal(s.deps.db.one("SELECT status FROM events WHERE trace='first'").status,'review')
  assert.equal(s.warning(15),true)
  assert.deepEqual(s.calls,[])
  s.strike('third')
  const read=s.deps.source.refresh
  s.deps.source.refresh=force=>{if(force)throw Error('offline');return read()}
  await s.enforce()
  assert.deepEqual(s.calls,[])
  assert.equal(s.progress(15).strikes,2)
  s.deps.source.refresh=read
  await s.enforce()
  assert.deepEqual(s.calls,['disable'])
})

test('fresh decision rechecks policy and the exact binding after user lookup',async t=>{
  const s=setup(t)
  s.strike('first')
  s.strike('second')
  const read=s.deps.source.refresh
  s.deps.source.refresh=force=>{if(force)s.p.enabled=false;return read()}
  await s.enforce()
  assert.deepEqual(s.calls,[])
  s.p.enabled=true
  s.deps.source.refresh=force=>{if(force)s.match.kid=12;return read()}
  await s.enforce()
  assert.deepEqual(s.calls,[])
  assert.equal(s.progress(15).strikes,0)
})

test('a strike survives proof cleanup, expired holds release during a resolver outage',async t=>{
  const s=setup(t)
  s.strike('first')
  s.advance(3600)
  s.strike('second')
  await s.enforce()
  assert.equal(s.holds().length,1)
  s.p.enabled=false
  s.deps.source.refresh=()=>{throw Error('offline')}
  s.advance(86401)
  await s.expire()
  assert.deepEqual(s.calls,['disable','enable'])
})

test('non-tiered automatic policy supports permanent holds and ignores legacy strikes',async t=>{
  const s=setup(t)
  Object.assign(s.p,{tiered:false,threshold:2})
  s.deps.db.run("INSERT INTO events(uid,status,time,trace,source) VALUES(15,'strike',?,'old','native')",s.deps.now())
  s.strike('first')
  await s.enforce()
  assert.equal(s.calls.length,0)
  s.strike('second')
  await s.enforce()
  assert.equal(s.holds()[0].expires,null)
  assert.deepEqual(s.calls,['disable'])
})

test('all users needs no targets, rechecks role, and can release an exempt account after restart',async t=>{
  const s=setup(t)
  const deps={...s.deps,targets:new Map()}
  const service=enforcement(deps)
  Object.assign(s.p,{scope:'all',users:[],exemptUsers:[]})
  const row={user_id:15,username:'riskcase'}
  for(const diff of [{id:16},{role:10},{role:100},{deleted_at:'today'},{status:2},{username:'different'}])
    assert.equal(service.identify(row,{...s.user,...diff},10000),false)
  assert.equal(service.identify(row,s.user,10000),true)
  assert.equal(service.identify({...row,username:'changed'},{...s.user,username:'changed'},10001),false)
  s.strike('first')
  await service.enforce()
  assert.ok(await service.userWarning(15))
  s.user.role=10
  assert.equal(await service.userWarning(15),false)
  s.strike('second')
  await service.enforce()
  assert.deepEqual(s.calls,[])
  s.user.role=1
  await service.enforce()
  assert.deepEqual(s.calls,['disable'])
  s.p.exemptUsers=[15]
  s.advance(86401)
  const restarted=enforcement(deps)
  assert.equal(restarted.subjects().get(15),'riskcase')
  await restarted.expire()
  assert.deepEqual(s.calls,['disable','enable'])
  await assert.rejects(restarted.action(15,'disable','',true,1,10,'test'),/not_allowed/)
})

test('changes in scope do not backfill delayed events from observation or exemption',t=>{
  const s=setup(t)
  const row={user_id:15,username:'riskcase'}
  const identify=time=>s.identify(row,s.user,time)
  Object.assign(s.p,{scope:'all',users:[],exemptUsers:[]})
  s.activation({...s.p,enabled:false},s.p,100)
  assert.equal(identify(100),false)
  assert.equal(identify(101),true)
  s.p.exemptUsers=[15]
  assert.equal(identify(200),false)
  s.activation(s.p,{...s.p,exemptUsers:[]},300)
  s.p.exemptUsers=[]
  assert.equal(identify(299),false)
  assert.equal(identify(301),true)
  s.activation({...s.p,scope:'selected',users:[16]},s.p,400)
  assert.equal(identify(399),false)
  assert.equal(identify(401),true)
})

test('an exemption set during identity checks stops a pending warning or ban',async t=>{
  const s=setup(t)
  const service=enforcement({...s.deps,getUser:async()=>{s.p.exemptUsers=[15];return s.user}})
  s.strike('first')
  await service.enforce()
  assert.equal(s.deps.db.one('SELECT COUNT(*) n FROM actions').n,0)
  s.p.exemptUsers=[]
  s.strike('second')
  await service.enforce()
  assert.deepEqual(s.calls,[])
})
