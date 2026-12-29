// The gateway owns an atomic, read-only feed.
// Never send the slot fingerprints, upstream identities or raw errors to the UI.
import {readFile} from 'node:fs/promises'
import {createHash,randomUUID} from 'node:crypto'
import {join} from 'node:path'

const id=n=>Number.isSafeInteger(n)&&n>0
const valid=ok=>{if(!ok)throw Error('invalid_route_snapshot')}
const generation=s=>typeof s==='string'&&/^[0-9a-f]{32}$/.test(s)

export function routeDirectory(env){
  if(!env.SF_ROUTE_DIR?.startsWith('/')||['SF_ROUTE_LAB','SF_ROUTE_KEY','SF_DEPLOY_SF_ROUTE_KEY',
      'SF_KEY_ROUTES','SHARED_USER_ID','SHARED_KEY_ID','CHANNELS'].some(k=>k in env))
    throw Error('invalid_dynamic_routes')
  return env.SF_ROUTE_DIR
}

export function resolveSnapshot(snapshot,rows,now){
  const {at,slots,invalid}=snapshot
  valid(id(at)&&now-at<=60&&at<=now+5&&Array.isArray(slots)&&slots.length<=4096)
  valid(Array.isArray(invalid)&&invalid.every(id))
  const seen=new Set(),matches=new Map(),byKey=new Map(),bindings=new Map()
  for(const s of slots){
    valid(id(s.channel)&&generation(s.generation)&&!seen.has(s.generation))
    valid(typeof s.fingerprint==='string'&&/^[0-9a-f]{64}$/.test(s.fingerprint))
    seen.add(s.generation)
  }
  for(const row of rows){
    const pos=Number(row.pos)
    valid(id(pos)&&pos<=slots.length)
    matches.set(pos,matches.has(pos)?null:row)
  }
  const missing=new Set(invalid)
  for(const [i,s] of slots.entries()){
    const match=matches.get(i+1)
    if(!match){missing.add(s.channel);continue}
    const key_id=Number(match.kid),user_id=Number(match.uid)
    const expires=match.expires===null?Infinity:Number(match.expires)
    valid(id(key_id)&&id(user_id))
    valid(expires===Infinity||id(expires))
    if(expires<=now){missing.add(s.channel);continue}
    const route=byKey.get(key_id)??{user_id,key_id,channels:[]}
    valid(user_id===route.user_id&&!route.channels.includes(s.channel))
    route.channels.push(s.channel)
    byKey.set(key_id,route)
    // Stable across gateway restarts. No upstream ID or raw fingerprint leaves the worker.
    const identity=createHash('sha256').update(JSON.stringify([s.channel,s.fingerprint,key_id,user_id])).digest('hex')
    bindings.set(s.generation,{key_id,user_id,channel:s.channel,identity,expires})
  }
  const channels=[...new Set([...bindings.values()].map(v=>v.channel))].sort((a,b)=>a-b)
  const status={mode:'dynamic',at,checkedAt:now,slots:slots.length,matched:bindings.size,
    unresolved:[...missing].sort((a,b)=>a-b),coverage:missing.size?'partial':slots.length?'ready':'idle'}
  return {byKey,channels,rows:[...byKey.values()],bindings,status}
}

function version(generation,b){
  return [generation,b.identity,b.expires,b.reactivation??''].join(':')
}

// The short-lived request proof was verified twice before the event became
// a strike. Recheck its saved binding for the whole policy window, even after
// the gateway has cleaned up the proof file.
export function currentStrike(routes,event,now){
  const slot=event.version?.split(':',1)[0]
  const b=routes.bindings.get(slot)
  return !!b&&routes.status.at>=now-60&&routes.status.checkedAt>=now-60&&b.expires>now&&
    b.channel===event.channel&&b.key_id===event.upstream_key&&b.user_id===event.upstream_user&&
    event.version===version(slot,b)
}

export function proofBinding(routes,proof,event,now){
  if(!proof||!generation(proof.generation)||!id(proof.at)||Math.abs(proof.at-Number(event.time))>90||proof.at>now+5)return null
  const b=routes.bindings.get(proof.generation)
  if(!b||b.expires<=now||routes.status.at<now-60||b.channel!==proof.channel||
     b.user_id!==Number(event.user_id)||b.key_id!==Number(event.api_key_id))return null
  if(proof.at<(b.since??0))return null
  return {channel:b.channel,version:version(proof.generation,b)}
}

export function dynamicSource(dir,pool,now){
  let current,failed=false,reading
  async function refresh(force=false){
    if(reading)return reading
    reading=read(force).finally(()=>{reading=undefined})
    return reading
  }
  async function read(force){
    if(!force&&!failed&&current&&now()-current.status.checkedAt<5&&now()-current.status.at<60)return current
    try{
      const path=join(dir,'routes.json')
      const raw=await readFile(path,'utf8')
      const snapshot=JSON.parse(raw)
      valid(Array.isArray(snapshot.slots)&&snapshot.slots.length<=4096)
      valid(!current||snapshot.at>=current.status.at)
      const result=await pool.query('SELECT * FROM sf_routes.resolve($1::text[])',[snapshot.slots.map(s=>s.fingerprint)])
      valid(raw===await readFile(path,'utf8'))
      const next=resolveSnapshot(snapshot,result.rows,now())
      // A sampled revocation fences old proofs. Keep this process-local fence
      // out of revision(), which an independent read must be able to reproduce.
      if(current)for(const [generation,b] of next.bindings){
        const prior=current.bindings.get(generation)
        if(prior?.identity===b.identity&&prior.expires===b.expires){
          b.since=prior.since
          b.reactivation=prior.reactivation
        }else if(failed||current.known.has(generation)){
          b.since=now()
          b.reactivation=randomUUID()
        }
      }
      next.known=new Set(snapshot.slots.map(slot=>slot.generation))
      current=next
      failed=false
      return current
    }catch{
      failed=true
      throw Error('route_source_unavailable')
    }
  }
  async function binding(routes,event){
    if(!/^[a-f0-9]{32}$/.test(event.trace))return null
    try{
      const proof=JSON.parse(await readFile(join(dir,'attempts',event.trace),'utf8'))
      return proofBinding(routes,proof,event,now())
    }catch(err){
      if(err.code==='ENOENT')return null
      throw Error('invalid_attempt_proof')
    }
  }
  function report(){
    if(failed||!current||now()-current.status.at>60||now()-current.status.checkedAt>60)
      return {mode:'dynamic',coverage:'unavailable',checkedAt:current?.status.checkedAt??0}
    return current.status
  }
  function evidence(){
    const status=report()
    if(status.coverage==='unavailable')return status
    return {...status,revision:revision(current)}
  }
  return {refresh,binding,report,evidence}
}

// This digest never leaves the local check. Compare the live process against
// a fresh, independent resolver read, including same-count key rotations.
export function revision(routes){
  const entries=[...routes.bindings].map(([generation,b])=>[generation,b.identity,b.expires])
  return createHash('sha256').update(JSON.stringify(entries.sort(([a],[b])=>a.localeCompare(b)))).digest('hex')
}

export function compareEvidence(live,fresh,now,includeBindings=false){
  valid(live.mode==='dynamic'&&[live.at,live.checkedAt].every(t=>id(t)&&now-t<=60&&t<=now+5))
  const {slots,matched,unresolved,coverage}=fresh.status
  const aligned=live.revision===revision(fresh)&&live.coverage===coverage&&live.slots===slots&&
    live.matched===matched&&JSON.stringify(live.unresolved)===JSON.stringify(unresolved)
  return {coverage:aligned?coverage:'syncing',slots,matched,unresolved,
    channels:fresh.channels,at:live.at,checkedAt:live.checkedAt,
    ...(includeBindings&&aligned?{bindings:[...fresh.bindings.values()].map(b=>b.identity).sort()}:{})}
}
