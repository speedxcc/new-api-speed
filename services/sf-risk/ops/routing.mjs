// Local docker exec only. Never return the matching material or upstream IDs.
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {policyDigest,readPolicy} from '../config.mjs'
import {parseTargets} from '../policy.mjs'
import pg from 'pg'
import {readerConfig} from '../reader.mjs'
import {dynamicSource,compareEvidence,routeDirectory} from '../dynamic.mjs'

const pool=new pg.Pool({...readerConfig(),max:1})
const now=()=>Math.floor(Date.now()/1000)
try{
  const env=process.env
  const dir=routeDirectory(env)
  if(!env.SF_RISK_SECRET)throw Error()
  const res=await fetch('http://127.0.0.1:8091/routing',{headers:{'X-Risk-Secret':env.SF_RISK_SECRET},
    redirect:'error',signal:AbortSignal.timeout(3500)})
  if(!res.ok)throw Error()
  const live=await res.json()
  const release=process.argv[2]==='--bindings'
  if(live.mode!=='dynamic'||live.coverage==='unavailable'||typeof live.enforcing!=='boolean')throw Error()
  const fresh=await dynamicSource(dir,pool,now).refresh()
  const result=compareEvidence(live,fresh,now(),release)
  const policy=readPolicy()
  const digest=policyDigest(policy,parseTargets(env.TARGETS))
  if(digest!==live.policy||policy.enabled!==live.enforcing)throw Error()
  if(release){
    if(live.enforcing&&result.coverage!=='ready')throw Error()
    const db=new DatabaseSync('/state/events.sqlite',{readOnly:true})
    const state=db.prepare("SELECT value FROM meta WHERE key='state_id'").get()?.value
    db.close()
    if(!Number.isSafeInteger(state)||state<=0||state!==live.stateId)throw Error()
    result.enforcing=live.enforcing
    result.continuity=createHash('sha256').update(digest+':'+state).digest('hex')
  }
  console.log(JSON.stringify(result))
}catch{
  console.log(JSON.stringify({coverage:'unavailable'}))
  process.exitCode=1
}finally{await pool.end()}
