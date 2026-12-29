import test from 'node:test'
import {allowedChannels,readBlocks} from './routes.mjs'
import {resolveSnapshot} from './dynamic.mjs'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {match,eligible,parseTargets,cutoff} from './policy.mjs'
import {openStore} from './store.mjs'
const e={trace:'a'.repeat(32),source:'native',time:1000,model:'test'}
const row={request_id:'front_id_1234',upstream_request_id:e.trace,channel:5,type:5,user_id:15,token_id:8,created_at:999,model_name:'test'}
const page={total:1,items:[row]}
const check=(r,ev=e)=>match(ev,{...page,items:[{...row,...r}]},[5,7],1000)
test('trace and type match exactly',()=>{
  assert.equal(check({}),'matched')
  for(const r of [{channel:9},{type:2},{token_id:0},{user_id:0},{model_name:'x'},{request_id:''},{upstream_request_id:'x'}])assert.equal(check(r),'mismatch')
  assert.equal(check({created_at:1200}),'clock_mismatch')
  assert.equal(check({}, {...e,source:'guard'}),'invalid_event')
  assert.equal(check({}, {...e,trace:' ' }),'invalid_event')
})
test('native events require a unique matching failed request',()=>{
  for(const source of ['keyword','native']){
    const event={...e,source}
    assert.equal(check({},event),'matched')
    assert.equal(check({type:2},event),'mismatch')
    assert.equal(check({channel:9},event),'mismatch')
    assert.equal(match(event,{total:2,items:[row,row]},[5],1000),'ambiguous')
  }
  assert.equal(check({}, {...e,source:'observe'}),'invalid_event')
})
test('audit reader accepts only the two native event sources',async()=>{
  const routes=mapped([
    {key_id:5,user_id:4,channels:[7]},{key_id:12,user_id:8,channels:[9]}
  ])
  const pool={async query(sql,params){
    assert.match(sql,/e\.source=ANY\(\$5::text\[\]\)/)
    assert.deepEqual(params,[5,10,[5,12],[4,8],['keyword','native']])
    return {rows:[]}
  }}
  assert.deepEqual(await readBlocks(pool,routes,5,10),[])
})
test('retry missing log, review duplicates',()=>{
  for(const [total,status] of [[0,'pending'],[2,'ambiguous']])assert.equal(match(e,{...page,total},[5],1000),status)
})
test('eligibility binds username, id, status and non-admin role',()=>{
  const list=parseTargets('15:riskcase,16:riskpeer')
  const user={id:15,username:'riskcase',role:1,status:1}
  assert.ok(eligible(user,15,list.get(15),1))
  for(const diff of [{role:10},{role:100},{status:2},{id:12},{username:'other'},{deleted_at:'yesterday'}])assert.ok(!eligible({...user,...diff},15,list.get(15),1))
  assert.throws(()=>parseTargets('15:riskcase,15:another'))
  assert.ok(!eligible(user,15,undefined,1))
  assert.equal(cutoff(100000,24),13600)
})
test('two detectors or upstream retries count once per frontend request',()=>{
  const db=openStore(':memory:')
  const insert=trace=>db.run("INSERT OR IGNORE INTO events(trace,status) VALUES(?,'pending')",trace)
  insert(e.trace)
  assert.ok(db.accept(e,row,true))
  insert(e.trace)
  assert.ok(!db.accept(e,row,true))
  const second={...e,trace:'b'.repeat(32)}
  insert(second.trace)
  assert.ok(!db.accept(second,row,true))
  assert.equal(db.one("SELECT COUNT(*) n FROM events WHERE status='strike'").n,1)
  assert.equal(db.one('SELECT status FROM events WHERE trace=?',second.trace).status,'duplicate')
  db.close()
})
test('manual release fences old delayed events and shields unrelated accounts',()=>{
  const db=openStore(':memory:')
  db.run("INSERT INTO actions(uid,kind,time,result) VALUES(15,'enable',1001,'ok')")
  for(const [id,allowed,status] of [[1,true,'archived'],[2,false,'review']]){
    const trace=String(id).repeat(32)
    db.run("INSERT INTO events(trace,status) VALUES(?,'pending')",trace)
    assert.ok(!db.accept({...e,trace},{...row,request_id:row.request_id+id},allowed))
    assert.equal(db.one('SELECT status FROM events WHERE trace=?',trace).status,status)
  }
  db.close()
})

const bindings=[
  {key_id:11,user_id:2,channels:[5,7]},
  {key_id:12,user_id:2,channels:[7]},
  {key_id:13,user_id:3,channels:[9]},
]
function mapped(keys){
  const rows=[],slots=[]
  for(const {key_id,user_id,channels} of keys)for(const channel of channels){
    slots.push({channel,generation:String(slots.length).padStart(32,'0'),fingerprint:String(key_id).padStart(64,'0')})
    rows.push({pos:slots.length,kid:key_id,uid:user_id,expires:null})
  }
  return resolveSnapshot({at:1000,invalid:[],slots},rows,1000)
}

test('multiple keys share one strike counter, never each other’s channels or ownership',()=>{
  const db=openStore(':memory:'),routes=mapped(bindings)
  const rows=bindings.map(({key_id,user_id},i)=>({...e,api_key_id:key_id,user_id,trace:String(i).repeat(32)}))
  db.enqueue([...rows,{...rows[0],trace:'d'.repeat(32),user_id:3}],routes,1001)
  db.enqueue(rows,routes,1002)
  const pending=db.pending(1002)
  assert.equal(pending.length,3)
  for(const [i,event] of pending.entries()){
    const channels=allowedChannels(routes,event)
    assert.deepEqual(channels,bindings[i].channels)
    const log={...row,request_id:row.request_id+i,upstream_request_id:event.trace,channel:channels[0]}
    assert.equal(match(event,{...page,items:[log]},channels,1002),'matched')
    assert.equal(match(event,{...page,items:[{...log,channel:i===2?5:9}]},channels,1002),'mismatch')
    assert.ok(db.accept(event,log,true))
  }
  assert.equal(db.one("SELECT count(*) n FROM events WHERE status='strike' AND uid=15").n,3)
  db.enqueue([{...rows[0],trace:e.trace},{...rows[1],trace:e.trace}],routes,1003)
  assert.equal(db.one('SELECT status FROM events WHERE trace=?',e.trace).status,'ambiguous')
  assert.equal(db.pending(1003).length,0)
  db.close()
})

test('old database and restarts keep counts and fail closed on pending route changes',t=>{
  const dir=mkdtempSync(join(tmpdir(),'sf-routes-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'events.sqlite')
  const old=new DatabaseSync(file)
  old.exec(`CREATE TABLE events(trace TEXT PRIMARY KEY,source TEXT,time INTEGER,model TEXT,front TEXT UNIQUE,
    uid INTEGER,token INTEGER,channel INTEGER,status TEXT,attempts INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);
    INSERT INTO events(trace,status,uid) VALUES('old','strike',15),('late','pending',NULL)`)
  old.close()
  let db=openStore(file)
  db.enqueue([{...e,api_key_id:11,user_id:2}],mapped(bindings),1001)
  db.close()
  db=openStore(file)
  const [legacy,fresh]=db.pending(1002)
  assert.equal(db.one("SELECT uid FROM events WHERE trace='old'").uid,15)
  assert.deepEqual(allowedChannels(mapped(bindings),legacy),[])
  assert.deepEqual(allowedChannels(mapped([{...bindings[0],channels:[7,9]}]),fresh),[7])
  assert.deepEqual(allowedChannels(mapped([{...bindings[0],user_id:3}]),fresh),[])
  assert.deepEqual(allowedChannels(mapped(bindings.slice(1)),fresh),[])
  db.close()
})
