import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {routeDirectory,dynamicSource,proofBinding,resolveSnapshot,revision,compareEvidence} from './dynamic.mjs'
import {openStore} from './store.mjs'

const slots=[5,8,8].map((channel,i)=>({channel,generation:String(i).repeat(32),fingerprint:(i===2?'b':'a').repeat(64)}))
const feed={at:100,slots,invalid:[]}
const hits=[11,11,12].map((kid,i)=>({pos:i+1,kid,uid:1,expires:null}))
const event={trace:'a'.repeat(32),time:100,user_id:1,api_key_id:11,source:'keyword',model:'mock'}
const proof={at:100,generation:slots[1].generation,channel:8}

test('a shared key is scoped to the actual channel, key and account',()=>{
 const r=resolveSnapshot(feed,hits,100)
 assert.deepEqual(r.channels,[5,8])
 assert.deepEqual(r.rows.map(x=>x.channels),[[5,8],[8]])
 const b=proofBinding(r,proof,event,100)
 assert.equal(b.channel,8)
 for(const diff of [{user_id:2},{api_key_id:12},{time:9}])assert.equal(proofBinding(r,proof,{...event,...diff},100),null)
 for(const diff of [{channel:5},{generation:'f'.repeat(32)},{at:106}])assert.equal(proofBinding(r,{...proof,...diff},event,100),null)
 assert.equal(proofBinding(r,proof,event,161),null)
 const db=openStore(':memory:')
 db.enqueue([{...event,proof:b}],r,100)
 const pending=db.pending(101)[0]
 assert.equal(pending.binding_version,b.version)
 assert.deepEqual(JSON.parse(pending.route_channels),[8])
 db.close()
 const changed=resolveSnapshot(feed,hits.map(x=>({...x,expires:200})),101)
 assert.notEqual(proofBinding(changed,proof,event,101).version,b.version)
})

test('isolate revoked, ambiguous, expired and unknown slots; empty is distinct',()=>{
 for(const rows of [hits.slice(0,2),[...hits,hits[2]],[hits[0],hits[1],{...hits[2],expires:100}]]){
  const r=resolveSnapshot(feed,rows,100)
  assert.equal(r.status.coverage,'partial')
  assert.equal(r.status.matched,2)
  assert.deepEqual(r.status.unresolved,[8])
  assert.equal(r.byKey.has(12),false)
 }
 assert.equal(resolveSnapshot({...feed,slots:[]},[],100).status.coverage,'idle')
 assert.throws(()=>resolveSnapshot({...feed,slots:[slots[0],slots[0]]},[],100))
 assert.throws(()=>resolveSnapshot(feed,hits,161))
 assert.throws(()=>resolveSnapshot(feed,[hits[0],{...hits[1],uid:2}],100))
 assert.throws(()=>resolveSnapshot(feed,[{...hits[0],kid:'9007199254740992'}],100))
})

test('unavailable or rolled back feeds never become valid empty snapshots',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'sf-feed-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const write=s=>writeFileSync(join(dir,'routes.json'),JSON.stringify(s))
 let time=100
 const pool={query:async()=>({rows:hits})}
 const src=dynamicSource(dir,pool,()=>time)
 write(feed)
 await src.refresh()
 assert.equal(src.report().coverage,'ready')
 assert.ok(!JSON.stringify(src.report()).includes(slots[0].fingerprint))
 write({...feed,at:99})
 await assert.rejects(src.refresh(true))
 assert.equal(src.report().coverage,'unavailable')
 write(feed)
 pool.query=async()=>{throw Error('connection unavailable')}
 await assert.rejects(src.refresh())
 assert.equal(src.report().coverage,'unavailable')
 pool.query=async()=>({rows:hits})
 await src.refresh()
 time=161
 assert.equal(src.report().coverage,'unavailable')
 await assert.rejects(src.refresh())
})

test('the local check compares active generations even at equal counts and never exports identities',()=>{
 const r=resolveSnapshot(feed,hits,100)
 const live={...r.status,revision:revision(r)}
 assert.deepEqual(compareEvidence(live,r,101),{coverage:'ready',slots:3,matched:3,unresolved:[],
   channels:[5,8],at:100,checkedAt:100})
 for(const change of [{mode:'dynamic-lab'},{at:40},{checkedAt:107}])
   assert.throws(()=>compareEvidence({...live,...change},r,101))
 for(const change of [{kid:19},{uid:3},{expires:200}]){
   const rotated=resolveSnapshot(feed,[hits[0],hits[1],{...hits[2],...change}],101)
   assert.equal(compareEvidence(live,rotated,101).coverage,'syncing')
 }
})

test('only a dynamic feed is accepted, independent of automatic enforcement',()=>{
 const env={SF_ROUTE_DIR:'/run/sf-routes',TARGETS:'3:alpha',AUTO_DISABLE:'true'}
 assert.equal(routeDirectory(env),env.SF_ROUTE_DIR)
 assert.throws(()=>routeDirectory({}))
 for(const k of ['SF_ROUTE_LAB','SF_KEY_ROUTES','SHARED_USER_ID','SHARED_KEY_ID','CHANNELS','SF_ROUTE_KEY'])
   assert.throws(()=>routeDirectory({...env,[k]:'value'}))
})

test('a sampled revocation fences an old proof and internal checks ignore gateway restart IDs',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'sf-revoke-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const write=snapshot=>writeFileSync(join(dir,'routes.json'),JSON.stringify(snapshot))
 let time=100,rows=hits
 const source=dynamicSource(dir,{query:async()=>({rows})},()=>time)
 write(feed)
 const before=await source.refresh()
 const ids=r=>compareEvidence({...r.status,revision:revision(r)},r,time,true).bindings
 const original=ids(before)
 assert.equal(new Set(original).size,3)
 assert.ok(original.every(v=>/^[a-f0-9]{64}$/.test(v)&&!slots.some(s=>s.fingerprint===v)))
 rows=[hits[0],hits[2]]
 time++
 const partial=await source.refresh(true)
 assert.equal(partial.status.coverage,'partial')
 assert.equal(ids(partial).length,2)
 assert.equal(proofBinding(partial,proof,event,time),null)
 rows=hits
 time++
 const restored=await source.refresh(true)
 assert.equal(proofBinding(restored,proof,event,time),null)
 assert.ok(proofBinding(restored,{...proof,at:time},event,time))
 assert.deepEqual(ids(restored),original)
 assert.equal(revision(restored),revision(resolveSnapshot(feed,hits,time)))
 write({...feed,slots:slots.map((s,i)=>({...s,generation:String(i+4).repeat(32)}))})
 const restarted=await source.refresh(true)
 assert.notEqual(revision(restarted),revision(restored))
 assert.deepEqual(ids(restarted),original)
})
