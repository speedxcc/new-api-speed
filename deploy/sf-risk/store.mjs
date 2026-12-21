import {DatabaseSync} from 'node:sqlite'
export function openStore(path){
  const db=new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  db.exec("CREATE TABLE IF NOT EXISTS events(trace TEXT PRIMARY KEY,source TEXT,time INTEGER,model TEXT,front TEXT UNIQUE,uid INTEGER,token INTEGER,channel INTEGER,status TEXT,attempts INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);"+
    "CREATE INDEX IF NOT EXISTS owner ON events(uid,status,time);"+
    "CREATE TABLE IF NOT EXISTS actions(id INTEGER PRIMARY KEY,uid INTEGER,kind TEXT,time INTEGER,trace TEXT,result TEXT);"+
    "CREATE TABLE IF NOT EXISTS holds(uid INTEGER PRIMARY KEY,trace TEXT,stage TEXT);"+
    "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value INTEGER);")
  db.exec("CREATE TABLE IF NOT EXISTS operators(action_id INTEGER PRIMARY KEY, actor INTEGER NOT NULL)")
  db.exec("CREATE TABLE IF NOT EXISTS keyword_changes(id INTEGER PRIMARY KEY,actor INTEGER,time INTEGER,previous INTEGER,total INTEGER,result TEXT)")
  const run=(q,...args)=>db.prepare(q).run(...args)
  const one=(q,...args)=>db.prepare(q).get(...args)
  const all=(q,...args)=>db.prepare(q).all(...args)
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE')
    try{const result=fn();db.exec('COMMIT');return result}
    catch(e){db.exec('ROLLBACK');throw e}
  }
  function accept(e,row,allowed){
    return tx(()=>{
      if(one('SELECT trace FROM events WHERE front=? AND trace<>?',row.request_id,e.trace)){
        run("UPDATE events SET status='duplicate' WHERE trace=? AND status='pending'",e.trace)
        return false
      }
      const reset=one("SELECT max(time) t FROM actions WHERE uid=? AND kind='enable' AND result='ok'",row.user_id)
      const status=!allowed?'review':reset.t && reset.t>=e.time?'archived':'strike'
      const changed=run("UPDATE events SET status=?,uid=?,front=?,channel=?,token=? WHERE trace=? AND status='pending'",
        status,row.user_id,row.request_id,row.channel,row.token_id,e.trace).changes
      return changed===1&&status==='strike'
    })
  }
  return {run,one,all,tx,accept,close:()=>db.close()}
}
