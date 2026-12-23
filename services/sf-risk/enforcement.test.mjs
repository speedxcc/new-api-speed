import test from 'node:test'
import assert from 'node:assert/strict'
import {openStore} from './store.mjs'
import {enforcement} from './enforcement.mjs'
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
  const strike=trace=>db.run("INSERT INTO events(uid,status,time,trace,source) VALUES(15,'strike',?,?,'native')",++clock,trace)
  const deps={targets,current:()=>p,getUser:async()=>user,db,log:()=>{},reason:e=>e.message,now:()=>clock,manage:async(_,kind)=>{
    calls.push(kind)
    user.status=kind==='enable'?1:2
  }}
  return {deps,p,user,calls,advance,strike,...enforcement(deps)}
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
