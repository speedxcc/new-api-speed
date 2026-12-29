import {currentStrike} from './dynamic.mjs'
import {randomUUID} from 'node:crypto'
import {eligible,cutoff,inScope} from './policy.mjs'

// A confirmed hold always points to the original disable operation. Legacy holds
// have no schedule and can only be released manually.
export function enforcement({db,targets,current,getUser,manage,now,log,reason,source}){
  const {one,all,run,tx}=db
  db.run(`CREATE TABLE IF NOT EXISTS sanctions(
    id INTEGER PRIMARY KEY,uid INTEGER UNIQUE,started INTEGER,expires INTEGER,
    note TEXT,manual INTEGER,points INTEGER,window INTEGER)`)
  db.run('CREATE TABLE IF NOT EXISTS progression(uid INTEGER PRIMARY KEY,points INTEGER,until_at INTEGER)')
  db.run('CREATE TABLE IF NOT EXISTS action_details(id INTEGER PRIMARY KEY,minutes INTEGER,note TEXT,automatic INTEGER)')
  db.run('CREATE TABLE IF NOT EXISTS subjects(uid INTEGER PRIMARY KEY,name TEXT NOT NULL)')
  const pinned=uid=>one('SELECT name FROM subjects WHERE uid=?',uid)?.name??targets.get(uid)
  const identity=(uid,user,status)=>eligible(user,uid,pinned(uid),status)
  function activation(previous,next,time){
    if(!next.enabled)return
    tx(()=>{
      const fence=id=>run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",'enabled:'+id,time+1)
      if(!previous.enabled||(previous.scope!=='all'&&next.scope==='all'))return fence('*')
      for(const uid of new Set([...next.users,...previous.exemptUsers])){
        if(!inScope(previous,uid)&&inScope(next,uid))fence(uid)
      }
    })
  }
  function identify(row,user,time){
    const since=one("SELECT MAX(value) t FROM meta WHERE key IN ('enabled:*',?)",'enabled:'+row.user_id).t
    if(!Number.isSafeInteger(time)||time<since)return false
    const uid=row.user_id
    if(!current().enabled||!inScope(current(),uid)||!eligible(user,uid,row.username,1))return false
    const known=pinned(uid)
    if(known!==undefined&&known!==row.username)return false
    run('INSERT OR IGNORE INTO subjects VALUES(?,?)',uid,row.username)
    return pinned(uid)===row.username
  }
  function subjects(){
    const result=new Map(targets)
    for(const {uid,name} of all(`SELECT uid,name FROM subjects WHERE uid IN
      (SELECT uid FROM events WHERE uid IS NOT NULL ORDER BY time DESC LIMIT 500)
      OR uid IN (SELECT uid FROM holds) OR uid IN (SELECT uid FROM progression WHERE until_at>?)`,now()))
      result.set(uid,name)
    return result
  }
  const holds=()=>all(`SELECT h.*,s.started,s.expires,s.manual,s.note,s.points,s.id,
    e.source,e.front,e.model,e.channel FROM holds h LEFT JOIN sanctions s ON s.uid=h.uid
    LEFT JOIN events e ON e.trace=h.trace ORDER BY s.started DESC`)
  // Only previously verified strikes with a still-current binding can
  // contribute to a new action. A failed refresh leaves the ledger untouched.
  function reviewStale(uid,routes){
    const time=now()
    const rows=all(`SELECT e.trace,e.channel,b.version,r.upstream_key,r.upstream_user
      FROM events e LEFT JOIN event_routes r USING(trace) LEFT JOIN binding_versions b USING(trace)
      WHERE e.uid=? AND e.status='strike' AND e.source IN ('keyword','native') AND e.time>=?`,
      uid,cutoff(time,current().hours))
    for(const row of rows)if(!currentStrike(routes,row,time))
      run("UPDATE events SET status='review' WHERE trace=? AND status='strike'",row.trace)
  }
  function progress(uid){
    const p=current()
    const latest=one("SELECT trace,count(*) OVER() n FROM events WHERE uid=? AND status='strike' AND source IN ('keyword','native') AND time>=? ORDER BY time DESC,rowid DESC LIMIT 1",uid,cutoff(now(),p.hours))
    const carry=p.tiered ? one('SELECT points FROM progression WHERE uid=? AND until_at>?',uid,now())?.points??0 : 0
    return {strikes:(latest?.n??0)+carry,carry,trace:latest?.trace}
  }
  function plan(uid){
    const p=current()
    const state=progress(uid)
    if(!p.enabled||!inScope(p,uid)||!state.trace||one('SELECT uid FROM holds WHERE uid=?',uid))return null
    if(state.strikes>=p.threshold)return {...state,minutes:0}
    if(!p.tiered)return null
    if(state.strikes>=p.temporaryAt)return {...state,minutes:p.minutes}
    return {...state,warn:true}
  }
  function warning(uid){
    if(!inScope(current(),uid))return false
    const state=plan(uid)
    return !!state?.warn && !!one("SELECT 1 FROM actions WHERE uid=? AND kind='warn' AND trace=? AND result='ok'",uid,state.trace)
  }
  async function action(uid,kind,trace,manual,actor=0,minutes=0,note=''){
    if(!Number.isSafeInteger(uid)||uid<1||!pinned(uid))throw Error('not_allowed')
    if(!Number.isInteger(minutes)||minutes<0||minutes>525600||typeof note!=='string'||note.length>160||/[\p{Cc}]/u.test(note))throw Error('invalid_action')
    const disable=kind==='disable'
    if(!disable&&kind!=='enable')throw Error('invalid_action')
    note=note.trim()
    if(disable&&!inScope(current(),uid))throw Error('not_allowed')
    const user=await getUser(uid)
    if(!identity(uid,user,disable?1:2))throw Error('not_eligible')
    if(disable&&trace){
      const routes=await source.refresh(true)
      reviewStale(uid,routes)
    }
    const id=tx(()=>{
      const p=current()
      if(disable){
        if(!inScope(p,uid))throw Error('not_allowed')
        if(trace){
          if(!one("SELECT 1 FROM events WHERE uid=? AND trace=? AND status='strike' AND source IN ('keyword','native') AND time>=?",uid,trace,cutoff(now(),p.hours)))throw Error('no_strike')
        }else{
          if(!manual||!actor||!note)throw Error('no_strike')
          trace=randomUUID()
        }
        if(!manual){
          const expected=plan(uid)
          if(expected?.trace!==trace||expected.minutes!==minutes)throw Error('state_changed')
        }
        if(!run("INSERT OR IGNORE INTO holds VALUES(?,?,'disabling')",uid,trace).changes)throw Error('review_required')
      }else{
        const hold=one("SELECT h.trace,s.expires FROM holds h LEFT JOIN sanctions s ON s.uid=h.uid WHERE h.uid=? AND h.stage='disabled'",uid)
        if(!hold||(trace&&trace!==hold.trace)||(!manual&&(!hold.expires||hold.expires>now())))throw Error('not_owned')
        trace=hold.trace
        run("UPDATE holds SET stage='enabling' WHERE uid=?",uid)
      }
      const id=run("INSERT INTO actions(uid,kind,time,trace,result) VALUES(?,?,?,?,'pending')",uid,kind,now(),trace).lastInsertRowid
      run('INSERT INTO operators VALUES(?,?)',id,actor)
      run('INSERT INTO action_details VALUES(?,?,?,?)',id,minutes,note,Number(!manual))
      if(disable)run('INSERT INTO sanctions VALUES(?,?,?,?,?,?,?,?)',id,uid,now(),null,note,Number(manual),progress(uid).strikes,p.hours)
      return id
    })
    try{
      await manage(uid,kind)
      tx(()=>{
        if(disable){
          const start=now()
          run("UPDATE holds SET stage='disabled' WHERE uid=?",uid)
          run('UPDATE sanctions SET started=?,expires=? WHERE uid=?',start,minutes?start+minutes*60:null,uid)
        }else{
          const s=one('SELECT * FROM sanctions WHERE uid=?',uid)
          run('DELETE FROM progression WHERE uid=?',uid)
          if(!manual&&s&&!s.manual&&s.points>0){
            run('INSERT INTO progression VALUES(?,?,?)',uid,s.points,now()+s.window*3600)
          }
          run("UPDATE events SET status='archived' WHERE uid=? AND status='strike'",uid)
          run('DELETE FROM holds WHERE uid=?',uid)
          run('DELETE FROM sanctions WHERE uid=?',uid)
        }
        run("UPDATE actions SET result='ok',time=? WHERE id=?",now(),id)
      })
      log('action',{uid,kind,result:'ok'})
    }catch(err){
      tx(()=>{
        run("UPDATE holds SET stage='review' WHERE uid=?",uid)
        run("UPDATE actions SET result=? WHERE id=?",reason(err),id)
      })
      throw err
    }
  }
  async function expire(){
    const due=all("SELECT h.uid,h.trace FROM holds h JOIN sanctions s ON s.uid=h.uid WHERE h.stage='disabled' AND s.expires<=?",now())
    for(const row of due){
      try{await action(row.uid,'enable',row.trace,false)}
      catch(err){
        if(err.message==='not_eligible')run("UPDATE holds SET stage='review' WHERE uid=? AND trace=? AND stage='disabled'",row.uid,row.trace)
        log('expiry_error',{uid:row.uid,reason:reason(err)})
      }
    }
  }
  async function enforce(){
    const candidates=all(`SELECT DISTINCT uid FROM events WHERE status='strike'
      AND source IN ('keyword','native') AND time>=?`,cutoff(now(),current().hours))
    for(const {uid} of candidates){
      if(!plan(uid))continue
      reviewStale(uid,await source.refresh())
      const next=plan(uid)
      if(!next)continue
      if(next.warn){
        if(warning(uid))continue
        try{
          const user=await getUser(uid)
          const latest=plan(uid)
          if(identity(uid,user,1)&&latest?.warn&&latest.trace===next.trace)
            run("INSERT INTO actions(uid,kind,time,trace,result) VALUES(?,'warn',?,?,'ok')",uid,now(),next.trace)
        }catch(err){log('manual_review',{uid,reason:reason(err)})}
        continue
      }
      try{await action(uid,'disable',next.trace,false,0,next.minutes)}
      catch(err){log('manual_review',{uid,reason:reason(err)})}
    }
  }
  async function userWarning(uid){
    return warning(uid)&&identity(uid,await getUser(uid),1)&&warning(uid)
  }
  return {action,expire,enforce,warning,userWarning,progress,holds,identify,subjects,activation}
}
