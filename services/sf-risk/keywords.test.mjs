import test from 'node:test'
import assert from 'node:assert/strict'
import {keywordService,checkWords,labClient} from './keywords.mjs'
import {openStore} from './store.mjs'

test('native word limits preserve inner spaces and count Unicode code points',()=>{
  checkWords(['a b','ab','⭐'.repeat(200),'🦊'.repeat(200)])
  checkWords([])
  for(const words of [null,['a','A'],[' x'],['x\nfoo'],['x'.repeat(201)],[''],[1],new Array(10001).fill('x')]){
    assert.throws(()=>checkWords(words), /invalid_keywords/)
  }
})
test('fixed login destination; no redirects or transfer of privileged fields',async()=>{
  const calls=[]
  const api=labClient({SF_LAB_SUB_PASSWORD:'test-only'},async(url,options)=>{
    calls.push({url,options})
    return Response.json({code:0,data:{access_token:'test'}})
  })
  await Promise.all([api('status'),api('config')])
  await api('config',[])
  assert.equal(calls.length,4)
  assert.ok(calls.every(c=>c.options.redirect==='error'&&c.url.startsWith('http://sub2api:8080/api/v1/')))
  assert.deepEqual(JSON.parse(calls[3].options.body),{blocked_keywords:[]})
  assert.equal(calls[3].options.method,'PUT')
})
test('only write list, reject changed snapshots or auto-ban and record unresolved writes',async t=>{
 const db=openStore(':memory:')
 t.after(()=>db.close())
 let cfg={blocked_keywords:['lab'],keyword_blocking_mode:'keyword_only',mode:'pre_block',enabled:true,auto_ban_enabled:false,api_key:'secret'}
 let writes=0,fail=false
 const service=keywordService(async(path,words)=>{
   if(path==='status')return {risk_control_enabled:true}
   if(words){ writes++; if(fail)throw Error('timeout');cfg.blocked_keywords=words }
   return cfg
 },db)
 const orig=await service.read()
 assert.equal(orig.enabled,true)
 assert.ok(!JSON.stringify(orig).includes('secret'))
 const body={revision:orig.revision,words:[]}
 await assert.rejects(service.save({...body,auto_ban_enabled:true},1),/invalid_keywords/)
 cfg.blocked_keywords=['external']
 await assert.rejects(service.save(body,1),/stale_policy/)
 cfg.auto_ban_enabled=true
 await assert.rejects(service.save({...body,revision:(await service.read()).revision},1),/not_allowed/)
 cfg.auto_ban_enabled=false
 cfg.blocked_keywords=['lab']
 const [yes,no]=await Promise.allSettled([service.save(body,1),service.save(body,2)])
 assert.deepEqual(yes.value.words,[])
 assert.equal(no.reason.message,'stale_policy')
 assert.equal(writes,1)
 fail=true
 await assert.rejects(service.save({words:['new'],revision:yes.value.revision},2),/timeout/)
 assert.equal(writes,2)
 assert.deepEqual(db.all('select * from keyword_changes order by id').map(r=>[r.actor,r.result]),[[1,'ok'],[2,'unknown']])
})