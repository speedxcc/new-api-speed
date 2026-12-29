import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs'
import {loadPolicy, readPolicy, savePolicy,validate,policyDigest} from './config.mjs'
import {startAdmin} from './admin.mjs'
import {once} from 'node:events'

const allowed=new Map([[15,'riskcase']])
const original={threshold:3,hours:24,enabled:true}
const valid={...original,version:1,users:[15]}

test('out-of-scope IDs, invalid windows and invalid types are rejected',()=>{
  for(const patch of [{users:[]},{users:[1]},{hours:-1},{hours:169},{threshold:1.2},{enabled:'yes'}]){
    assert.throws(()=>validate({...valid,...patch},allowed),/invalid_policy/)
  }
})
test('only penalty fields are editable and persisted across reloads',()=>{
  const dir=mkdtempSync(join(tmpdir(),'sf-policy-'))
  const path=join(dir,'policy.json')
  try{
    const first=loadPolicy(original,allowed,path)
    const next={...first,threshold:4}
    for(const extra of [{admin:true},{phrases:['sample phrase']},{groups:[]}]){
      assert.throws(()=>savePolicy({...next,...extra},allowed,1,path),/invalid_policy/)
    }
    const saved=savePolicy(next,allowed,1,path)
    assert.equal(saved.version,2)
    assert.equal(readPolicy(path).threshold,4)
    assert.equal(saved.history[0].actor,1)
    assert.equal(JSON.stringify(saved.history).includes('sample phrase'),false)
    assert.throws(()=>savePolicy(first,allowed,1,path),/stale_policy/)
    assert.deepEqual(loadPolicy(original,allowed,path),saved)
  }finally{unlinkSync(path);rmdirSync(dir)}
})
test('an older admin client can edit a policy without resetting graduated penalties',()=>{
  const dir=mkdtempSync(join(tmpdir(),'sf-policy-'))
  const path=join(dir,'policy.json')
  try{
    writeFileSync(path,JSON.stringify({...valid,groups:[],phrases:['legacy']}))
    const migrated=loadPolicy(original,allowed,path)
    assert.equal('phrases' in migrated,false)
    assert.equal('groups' in migrated,false)
    const penalties={tiered:true,temporaryAt:3,minutes:60}
    const saved=savePolicy({...valid,...penalties,threshold:5},allowed,1,path)
    const legacyEdit={...valid,threshold:5,hours:48,version:saved.version}
    savePolicy(legacyEdit,allowed,1,path)
    const live=loadPolicy(original,allowed,path)
    assert.equal(live.hours,48)
    assert.equal(live.tiered,true)
    assert.equal(live.temporaryAt,3)
    assert.equal(live.minutes,60)
  }finally{unlinkSync(path);rmdirSync(dir)}
})
test('private control endpoint refuses missing or wrong service identity',async()=>{
 const secret='a'.repeat(64)
 const app=startAdmin({secret,report:async()=>({ok:true}),targets:allowed,port:0,host:'127.0.0.1'})
 await once(app,'listening')
 try{
   const url='http://127.0.0.1:'+app.address().port+'/report'
   for(const headers of [{},{'x-risk-secret':secret},{'x-risk-actor':'1','x-risk-secret':'b'.repeat(64)}]){
     assert.equal((await fetch(url,{headers})).status,403)
   }
   const result=await fetch(url,{headers:{'x-risk-actor':'1','x-risk-secret':secret}})
   assert.equal((await result.json()).data.ok,true)
    for(const [method,path] of [['GET','keywords'],['PUT','keywords'],['POST','preview']]){
      assert.equal((await fetch(new URL('/'+path,url),{method,headers:{'x-risk-actor':'1','x-risk-secret':secret}})).status,404)
    }
 }finally{app.close()}
})

test('local routing evidence needs the service secret and is read-only',async()=>{
 const secret='a'.repeat(64)
 const app=startAdmin({secret,routing:()=>({coverage:'ready'}),port:0,host:'127.0.0.1'})
 await once(app,'listening')
 try{
   const url='http://127.0.0.1:'+app.address().port+'/routing'
   const headers={'x-risk-secret':secret}
   assert.equal((await fetch(url)).status,403)
   assert.equal((await fetch(url,{headers:{'x-risk-secret':'b'.repeat(64)}})).status,403)
   assert.equal((await fetch(url,{headers,method:'PUT'})).status,403)
   assert.deepEqual(await (await fetch(url,{headers})).json(),{coverage:'ready'})
 }finally{app.close()}
})

test('scope migration, exemptions and policy evidence survive legacy edits',()=>{
  const dir=mkdtempSync(join(tmpdir(),'sf-policy-'))
  const path=join(dir,'policy.json')
  try{
    const first=loadPolicy({...original,enabled:false},allowed,path)
    assert.equal(first.scope,'all')
    assert.deepEqual(first.users,[])
    assert.deepEqual(first.exemptUsers,[])
    assert.equal(validate(valid,allowed).scope,'selected')
    const saved=savePolicy({...first,enabled:true,exemptUsers:[42]},allowed,1,path)
    assert.equal(policyDigest(readPolicy(path),allowed),policyDigest(saved,allowed))
    for(const diff of [{enabled:false},{version:3},{threshold:6},{exemptUsers:[]}]){
      assert.notEqual(policyDigest({...saved,...diff},allowed),policyDigest(saved,allowed))
    }
    const edited=savePolicy({...valid,users:[],version:saved.version,hours:2},allowed,1,path)
    assert.equal(edited.scope,'all')
    assert.deepEqual(edited.exemptUsers,[42])
    assert.deepEqual(edited.history[0].edited,['hours'])
    for(const diff of [{scope:'typo'},{scope:'selected'},...[null,0,[-1],[0],[1.5],[1,1],['3'],[2**53],
      Array.from({length:501},(_,i)=>i+1)].map(exemptUsers=>({exemptUsers}))]){
      assert.throws(()=>validate({...saved,...diff},allowed),/invalid_policy/)
    }
  }finally{unlinkSync(path);rmdirSync(dir)}
})
