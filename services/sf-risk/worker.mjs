import {randomInt} from 'node:crypto'
import {enforcement} from './enforcement.mjs'
import {loadPolicy,savePolicy,policyDigest} from './config.mjs'
import {startAdmin} from './admin.mjs'
import pg from 'pg'
import {readerConfig} from './reader.mjs'
import {setTimeout as sleep} from 'node:timers/promises'
import {parseTargets,inScope,match,cutoff} from './policy.mjs'
import {readBlocks,allowedChannels} from './routes.mjs'
import {dynamicSource,routeDirectory} from './dynamic.mjs'
import {openStore} from './store.mjs'
import {manage,getUser,lookup,logout} from './gateway.mjs'

const env=process.env
const targets=parseTargets(env.TARGETS)
const dir=routeDirectory(env)
let routes={channels:[]}
let policy=loadPolicy({enabled:env.AUTO_DISABLE==='true',threshold:Number(env.THRESHOLD??3),hours:Number(env.WINDOW_HOURS??24)},targets)
let {enabled,threshold,hours}=policy
if(!Number.isInteger(threshold)||threshold<2||threshold>100||!Number.isInteger(hours)||hours<1||hours>168)throw Error('invalid_policy')
const now=()=>Math.floor(Date.now()/1000)
const db=openStore('/state/events.sqlite')
const {run,one,all,tx,accept}=db
const log=(event,detail)=>console.log(JSON.stringify({event,...detail}))
const reason=e=>/^(?:api_[a-z]+_\d+|invalid_action|operator_verification|no_proof|status_unconfirmed|not_allowed|not_owned|not_eligible|no_strike|state_changed|review_required)$/.test(e.message)?e.message:'dependency_unavailable'
const pgPool=new pg.Pool({...readerConfig(env),max:1,idleTimeoutMillis:15000})
pgPool.on('error',()=>log('postgres_disconnected',{}))
const source=dynamicSource(dir,pgPool,now)
const {action,expire,enforce,warning,userWarning,progress,holds,identify,subjects,activation}=enforcement({
  db,targets,current:()=>policy,getUser,manage,now,log,reason,source
})
const count=uid=>progress(uid).strikes

async function handle(e){
  // Pre-upgrade pending rows have no trustworthy route. Never guess a binding.
  const allowedForKey=['keyword','native'].includes(e.source) ? allowedChannels(routes,e) : []
  if(!e.binding_version){
    run("UPDATE events SET status='mismatch' WHERE trace=? AND status IN ('pending','scoped_pending')",e.trace)
    return
  }
  const page=allowedForKey.length ? await lookup(e.trace) : null
  const result=page ? match(e,page,allowedForKey,now()) : 'mismatch'
  if(result==='pending')throw Error('missing_log')
  if(result!=='matched'){
    run("UPDATE events SET status=? WHERE trace=? AND status IN ('pending','scoped_pending')",result,e.trace)
    return
  }
  const row=page.items[0]
  routes=await source.refresh(true)
  const binding=await source.binding(routes,{...e,api_key_id:e.upstream_key,user_id:e.upstream_user})
  if(!binding||binding.version!==e.binding_version||binding.channel!==row.channel){
    run("UPDATE events SET status='mismatch' WHERE trace=? AND status='scoped_pending'",e.trace)
    return
  }
  const targeted=enabled&&inScope(policy,row.user_id)
  const user=targeted?await getUser(row.user_id):null
  const allowed=targeted&&identify(row,user,e.time)
  if(!accept(e,row,allowed))return
  log('strike',{uid:row.user_id,trace:e.trace,count:count(row.user_id)})
}

async function tick(){
  // Re-read an overlap to cover late commits and asynchronously written audit events.
  const start=one("SELECT value FROM meta WHERE key='since'").value
  const cursor=one("SELECT value FROM meta WHERE key='cursor'")?.value??start
  const startAt=Math.max(start,cursor-180,cutoff(now(),hours))
  const t=now()
  routes=await source.refresh()
  const rows=routes.rows.length?await readBlocks(pgPool,routes,startAt,t+1):[]
  // An unknown slot may still be synchronizing. Revisit it in the overlap
  // without committing a permanent mismatch or claiming an unrelated trace.
  const scoped=[]
  for(const event of rows){
    const proof=await source.binding(routes,event)
    if(proof)scoped.push({...event,proof})
  }
  db.enqueue(scoped,routes,t)
  for(const e of db.pending(now())){
    try{await handle(e)}
    catch(err){
      run("UPDATE events SET attempts=attempts+1,retry=?,status=? WHERE trace=? AND status IN ('pending','scoped_pending')",
        now()+Math.min(60,2**e.attempts),e.attempts>=8?'unresolved':e.status,e.trace)
      if(err.message!=='missing_log')log('lookup_error',{reason:reason(err)})
    }
  }
  if(enabled)await enforce()
  run("INSERT OR REPLACE INTO meta VALUES('heartbeat',?)",now())
}

function update(body,actor){
  const next=savePolicy(body,targets,actor,undefined,value=>activation(policy,value,now()))
  policy=next
  enabled=next.enabled
  threshold=next.threshold
  hours=next.hours
  return policy
}

function dismiss(trace,actor){
  tx(()=>{
    const e=one("SELECT * FROM events WHERE trace=? AND status IN ('review','strike','unresolved','pending','scoped_pending','mismatch','ambiguous','clock_mismatch')",trace)
    if(!e||one('SELECT 1 FROM holds WHERE uid=?',e.uid))throw Error('review_required')
    run("UPDATE events SET status='dismissed' WHERE trace=?",trace)
    const id=run("INSERT INTO actions(uid,kind,time,trace,result) VALUES(?,'dismiss',?,?,'ok')",e.uid,now(),trace).lastInsertRowid
    run('INSERT INTO operators VALUES(?,?)',id,actor)
  })
}

async function decide({action:kind,uid,trace,minutes,note},actor){
  if(kind==='dismiss')return dismiss(trace,actor)
  if(kind==='release')return action(uid,'enable',trace,true,actor)
  if(kind==='ban')return action(uid,'disable',trace,true,actor,minutes,note)
  throw Error('not_allowed')
}

async function report(){
  return {policy,now:now(),heartbeat:one("SELECT value FROM meta WHERE key='heartbeat'")?.value??0,
    targets:[...subjects()].map(([uid,name])=>({uid,name,selectable:targets.has(uid),...progress(uid),warning:warning(uid)})),
    holds:holds(),channels:routes.channels,routing:source.report(),
    actions:all('SELECT a.*,o.actor,d.minutes,d.note,d.automatic FROM actions a LEFT JOIN operators o ON a.id=o.action_id LEFT JOIN action_details d ON a.id=d.id ORDER BY a.id DESC LIMIT 100'),
    events:all('SELECT * FROM events ORDER BY time DESC,rowid DESC LIMIT 500')
      .map(e=>e.status==='scoped_pending'?{...e,status:'pending'}:e),
    stats:one("SELECT COUNT(*) total, COUNT(DISTINCT uid) users FROM events WHERE time>=?",cutoff(now(),24))}
}

async function main(){
  const [cmd='watch',arg]=process.argv.slice(2)
  if(cmd==='watch'){
    run("INSERT OR IGNORE INTO meta VALUES('since',?)",now())
    run("INSERT OR IGNORE INTO meta VALUES('state_id',?)",randomInt(1,2**48-1))
    const stateId=one("SELECT value FROM meta WHERE key='state_id'").value
    const routing=()=>({...source.evidence(),enforcing:enabled,stateId,policy:policyDigest(policy,targets)})
    const server=env.SF_RISK_SECRET&&startAdmin({secret:env.SF_RISK_SECRET,report,routing,update,decide,warning:userWarning})
    log('policy',{enabled,threshold,hours,targets:[...targets.keys()]})
    const stop=new AbortController()
    const shutdown=()=>stop.abort()
    process.once('SIGTERM',shutdown)
    process.once('SIGINT',shutdown)
    while(!stop.signal.aborted){
      let delay=1500
      try{await expire()}catch(err){log('expiry_error',{reason:reason(err)})}
      try{await tick()}catch(err){log('poll_error',{reason:reason(err)});delay+=4000}
      await sleep(delay,undefined,{signal:stop.signal}).catch(err=>{if(!stop.signal.aborted)throw err})
    }
    if(server)await new Promise(resolve=>server.close(resolve))
    return
  }
  if(cmd==='health'){
    const last=one("SELECT value FROM meta WHERE key='heartbeat'")?.value
    if(!last||now()-last>60)process.exitCode=1
    return
  }
  if(cmd==='report'){
    console.log(JSON.stringify({enabled,threshold,hours,heartbeat:one("SELECT value FROM meta WHERE key='heartbeat'")?.value,
      counts:[...subjects().keys()].map(uid=>({uid,strikes:count(uid)})),holds:all("SELECT * FROM holds"),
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
finally{
  try{await logout()}catch{log('operator_logout_failed',{})}
  await pgPool.end()
  db.close()
}
