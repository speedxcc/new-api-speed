import {loadPolicy,savePolicy} from './config.mjs'
import {startAdmin} from './admin.mjs'
import {labClient,keywordService} from './keywords.mjs'
import pg from 'pg'
import {setTimeout as sleep} from 'node:timers/promises'
import {parseTargets,eligible,match,cutoff} from './policy.mjs'
import {openStore} from './store.mjs'
import {manage,getUser,lookup} from './gateway.mjs'

const env=process.env
const targets=parseTargets(env.TARGETS)
const channels=(env.CHANNELS??'').split(',').map(Number).filter(x=>Number.isSafeInteger(x)&&x>0)
let policy=loadPolicy({enabled:env.AUTO_DISABLE==='true',threshold:Number(env.THRESHOLD??3),hours:Number(env.WINDOW_HOURS??24)},targets)
let {enabled,threshold,hours}=policy
if(!Number.isInteger(threshold)||threshold<2||threshold>100||!Number.isInteger(hours)||hours<1||hours>168)throw Error('invalid_policy')
const now=()=>Math.floor(Date.now()/1000)
const db=openStore('/state/events.sqlite')
const {run,one,all,tx,accept}=db
const log=(event,detail)=>console.log(JSON.stringify({event,...detail}))
const reason=e=>/^(?:api_[a-z]+_\d+|invalid_action|operator_verification|no_proof|status_unconfirmed|not_allowed|not_owned|not_eligible|no_strike|state_changed|review_required)$/.test(e.message)?e.message:'dependency_unavailable'
const pgPool=new pg.Pool({host:'db',database:'sublab',user:'risk_reader',password:env.READER_PW,max:1,
  connectionTimeoutMillis:4000,statement_timeout:5000,idleTimeoutMillis:15000})
pgPool.on('error',()=>log('postgres_disconnected',{}))
const count=uid=>one("SELECT COUNT(*) n FROM events WHERE uid=? AND status='strike' AND time>=?",uid,cutoff(now(),hours)).n

async function action(uid,kind,trace,manual,actor=0){
  if(!targets.has(uid))throw Error('not_allowed')
  const user=await getUser(uid)
  const disable=kind==='disable'
  if(user.id!==uid||!eligible(user,targets)||user.status!==(disable?1:2))throw Error('not_eligible')
  const id=tx(()=>{
    if(disable){
      if(!policy.users.includes(uid))throw Error('not_allowed')
      if(!one("SELECT 1 FROM events WHERE uid=? AND trace=? AND status='strike' AND time>=?",uid,trace,cutoff(now(),hours)))throw Error('no_strike')
      if(!manual&&(!enabled||count(uid)<threshold))throw Error('state_changed')
      if(!run("INSERT OR IGNORE INTO holds VALUES(?,?,'disabling')",uid,trace).changes)throw Error('review_required')
    }else{
      if(!run("UPDATE holds SET stage='enabling' WHERE uid=? AND stage='disabled'",uid).changes)throw Error('not_owned')
    }
    const actionID=run("INSERT INTO actions(uid,kind,time,trace,result) VALUES(?,?,?,?,'pending')",uid,kind,now(),trace).lastInsertRowid
    run('INSERT INTO operators VALUES(?,?)',actionID,actor)
    return actionID
  })
  try{
    await manage(uid,kind)
    tx(()=>{
      if(disable)run("UPDATE holds SET stage='disabled' WHERE uid=?",uid)
      else{
        run("UPDATE events SET status='archived' WHERE uid=? AND status='strike'",uid)
        run('DELETE FROM holds WHERE uid=?',uid)
      }
      run("UPDATE actions SET result='ok',time=? WHERE id=?",now(),id)
    })
    log('action',{uid,kind,result:'ok'})
  }catch(err){
    // A timeout can occur after the server commits. Never replay an uncertain operation.
    tx(()=>{
      run("UPDATE holds SET stage='review' WHERE uid=?",uid)
      run('UPDATE actions SET result=? WHERE id=?',reason(err),id)
    })
    throw err
  }
}

async function handle(e){
  const page=await lookup(e.trace)
  const result=match(e,page,channels,now())
  if(result==='pending')throw Error('missing_log')
  if(result!=='matched'){
    run("UPDATE events SET status=? WHERE trace=? AND status='pending'",result,e.trace)
    return
  }
  const row=page.items[0]
  const targeted=targets.has(row.user_id)&&targets.get(row.user_id)===row.username
  const user=targeted?await getUser(row.user_id):null
  const allowed=enabled&&policy.users.includes(row.user_id)&&eligible(user,targets)&&user.id===row.user_id&&user.status===1
  if(!accept(e,row,allowed))return
  log('strike',{uid:row.user_id,trace:e.trace,count:count(row.user_id)})
}

async function tick(){
  // Re-read an overlap to cover late commits and asynchronously written audit events.
  const start=one("SELECT value FROM meta WHERE key='since'").value
  const cursor=one("SELECT value FROM meta WHERE key='cursor'")?.value??start
  const startAt=Math.max(start,cursor-180,cutoff(now(),hours))
  const t=now()
  const {rows}=await pgPool.query("SELECT trace,source,event_time::int8 AS time,model FROM sf_block_events WHERE occurred_at >= to_timestamp($1) AND occurred_at < to_timestamp($2) AND api_key_id=$3 AND user_id=$4 AND trace ~ '^[a-f0-9]{32}$' ORDER BY event_time,trace",
    [startAt,t+1,Number(env.SHARED_KEY_ID),Number(env.SHARED_USER_ID)])
  tx(()=>{
    for(const e of rows)run("INSERT OR IGNORE INTO events(trace,source,time,model,status) VALUES(?,?,?,?,'pending')",e.trace,e.source,Number(e.time),e.model)
    run("INSERT OR REPLACE INTO meta VALUES('cursor',?)",t)
  })
  for(const e of all("SELECT * FROM events WHERE status='pending' AND retry<=? ORDER BY time,trace LIMIT 25",now())){
    try{await handle(e)}
    catch(err){
      run("UPDATE events SET attempts=attempts+1,retry=?,status=? WHERE trace=? AND status='pending'",
        now()+Math.min(60,2**e.attempts),e.attempts>=8?'unresolved':'pending',e.trace)
      if(err.message!=='missing_log')log('lookup_error',{reason:reason(err)})
    }
  }
  if(enabled)for(const uid of policy.users){
    if(count(uid)<threshold||one("SELECT 1 FROM holds WHERE uid=?",uid))continue
    const last=one("SELECT trace FROM events WHERE uid=? AND status='strike' ORDER BY time DESC LIMIT 1",uid)
    try{await action(uid,'disable',last.trace,false)}
    catch(err){log('manual_review',{uid,reason:reason(err)})}
  }
  run("INSERT OR REPLACE INTO meta VALUES('heartbeat',?)",now())
}

function update(body,actor){
  const next=savePolicy(body,targets,actor)
  policy=next
  enabled=next.enabled
  threshold=next.threshold
  hours=next.hours
  return policy
}

function dismiss(trace,actor){
  tx(()=>{
    const e=one("SELECT * FROM events WHERE trace=? AND status IN ('review','strike','unresolved','pending','mismatch','ambiguous','clock_mismatch')",trace)
    if(!e||one('SELECT 1 FROM holds WHERE uid=?',e.uid))throw Error('review_required')
    run("UPDATE events SET status='dismissed' WHERE trace=?",trace)
    const id=run("INSERT INTO actions(uid,kind,time,trace,result) VALUES(?,'dismiss',?,?,'ok')",e.uid,now(),trace).lastInsertRowid
    run('INSERT INTO operators VALUES(?,?)',id,actor)
  })
}

async function decide({action:kind,uid,trace},actor){
  if(kind==='dismiss')return dismiss(trace,actor)
  if(!targets.has(uid))throw Error('not_allowed')
  if(kind==='release')return action(uid,'enable',null,true,actor)
  if(kind==='ban')return action(uid,'disable',trace,true,actor)
  throw Error('not_allowed')
}

async function report(){
  let guardVersion=0
  try{
    const res=await fetch('http://guard:8090/health',{signal:AbortSignal.timeout(1600),redirect:'error'})
    if(res.ok)guardVersion=Number(await res.text())
  }catch{/* dashboard still works when the scanner is unavailable */}
  return {policy,guardVersion,now:now(),heartbeat:one("SELECT value FROM meta WHERE key='heartbeat'")?.value??0,
    targets:[...targets].map(([uid,name])=>({uid,name,strikes:count(uid)})),
    holds:all('SELECT * FROM holds'),channels,
    keywordChanges:all('SELECT * FROM keyword_changes ORDER BY id DESC LIMIT 30'),
    actions:all('SELECT a.*,o.actor FROM actions a LEFT JOIN operators o ON a.id=o.action_id ORDER BY a.id DESC LIMIT 100'),
    events:all('SELECT * FROM events ORDER BY time DESC,rowid DESC LIMIT 500'),
    stats:one("SELECT COUNT(*) total, COUNT(DISTINCT uid) users, COUNT(CASE WHEN source='guard' THEN 1 END) guard FROM events WHERE time>=?",cutoff(now(),24))}
}

async function main(){
  const [cmd='watch',arg]=process.argv.slice(2)
  if(cmd==='watch'){
    run("INSERT OR IGNORE INTO meta VALUES('since',?)",now())
    if(env.SF_RISK_SECRET)startAdmin({secret:env.SF_RISK_SECRET,report,update,targets,decide,keywords:keywordService(labClient(env),db)})
    log('policy',{enabled,threshold,hours,targets:[...targets.keys()]})
    for(;;){
      try{await tick()}catch(err){log('poll_error',{reason:reason(err)}); await sleep(4000)}
      await sleep(1500)
    }
  }
  if(cmd==='health'){
    const last=one("SELECT value FROM meta WHERE key='heartbeat'")?.value
    if(!last||now()-last>60)process.exitCode=1
    return
  }
  if(cmd==='report'){
    console.log(JSON.stringify({enabled,threshold,hours,heartbeat:one("SELECT value FROM meta WHERE key='heartbeat'")?.value,
      counts:[...targets.keys()].map(uid=>({uid,strikes:count(uid)})),holds:all("SELECT * FROM holds"),
      actions:all("SELECT * FROM actions ORDER BY id DESC LIMIT 40"),
      events:all("SELECT * FROM events ORDER BY time DESC,rowid DESC LIMIT 100")},null,2))
    return
  }
  if(cmd==='release')return action(Number(arg),'enable',null,true)
  if(cmd==='ban'){
    const e=one("SELECT * FROM events WHERE trace=? AND status='strike'",arg)
    if(!e)throw Error('no_strike')
    return action(e.uid,'disable',arg,true)
  }
  if(cmd==='dismiss')return dismiss(arg,0)
  throw Error('invalid_action')
}
try{await main()}catch(err){log('refused',{reason:reason(err)});process.exitCode=1}
finally{await pgPool.end();db.close()}
