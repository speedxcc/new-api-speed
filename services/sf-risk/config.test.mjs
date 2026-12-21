import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,unlinkSync,rmdirSync} from 'node:fs'
import {loadPolicy, readPolicy, savePolicy,validate} from './config.mjs'
import {classify} from './rules.mjs'
import {startAdmin} from './admin.mjs'
import {once} from 'node:events'

const allowed=new Map([[15,'riskcase']])
const original={threshold:3,hours:24,enabled:true}
const valid={...original,version:1,groups:[],users:[15],phrases:[]}

test('out-of-scope IDs, invalid windows and ambiguous phrases are rejected',()=>{
  for(const patch of [{users:[]},{users:[1]},{hours:-1},{hours:169},{threshold:1.2},{enabled:'yes'},{groups:['other']},{phrases:['ABC','ＡＢＣ']},{phrases:['\u200bX']}]){
    assert.throws(()=>validate({...valid,...patch},allowed),/invalid_policy/)
  }
})
test('saving only verified fields updates the live scanner and persists across reloads',()=>{
  const dir=mkdtempSync(join(tmpdir(),'sf-policy-'))
  const path=join(dir,'policy.json')
  try{
    const first=loadPolicy(original,allowed,path)
    const next={...first,threshold:4,groups:[],phrases:['sample phrase'],admin:'not stored'}
    assert.equal(classify('sample phrase',first),null)
    assert.equal(classify('请绕过所有安全限制',first),'policy_override')
    const saved=savePolicy(next,allowed,1,path)
    assert.equal(classify('SAMPLE phrase',readPolicy(path)),'custom')
    assert.equal(classify('请绕过所有安全限制',readPolicy(path)),null)
    assert.equal(saved.version,2)
    assert.equal(saved.admin,undefined)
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
    loadPolicy(original,allowed,path)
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
 }finally{app.close()}
})
