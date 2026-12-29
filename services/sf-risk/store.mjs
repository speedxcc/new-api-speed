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
  // Keep upstream IDs out of the dashboard's SELECT * FROM events. Old workers
  // ignore scoped_pending on rollback instead of attributing it to their single key.
  db.exec('CREATE TABLE IF NOT EXISTS event_routes(trace TEXT PRIMARY KEY,upstream_key INTEGER NOT NULL,upstream_user INTEGER NOT NULL,route_channels TEXT NOT NULL)')
  db.exec('CREATE TABLE IF NOT EXISTS binding_versions(trace TEXT PRIMARY KEY,version TEXT NOT NULL)')
  const run=(q,...args)=>db.prepare(q).run(...args)
  const one=(q,...args)=>db.prepare(q).get(...args)
  const all=(q,...args)=>db.prepare(q).all(...args)
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE')
    try{const result=fn();db.exec('COMMIT');return result}
    catch(e){db.exec('ROLLBACK');throw e}
  }
  function enqueue(rows,routes,cursor){
    tx(()=>{
      for(const e of rows){
        const key=Number(e.api_key_id),user=Number(e.user_id)
        const route=routes.byKey.get(key)
        if(!route||route.user_id!==user)continue
        const created=run("INSERT OR IGNORE INTO events(trace,source,time,model,status) VALUES(?,?,?,?,'scoped_pending')",
          e.trace,e.source,Number(e.time),e.model)
        if(created.changes){
          run('INSERT INTO event_routes VALUES(?,?,?,?)',e.trace,key,user,JSON.stringify(e.proof?[e.proof.channel]:route.channels))
          if(e.proof)run('INSERT INTO binding_versions VALUES(?,?)',e.trace,e.proof.version)
        }else{
          run(`UPDATE events SET status='ambiguous' WHERE trace=? AND status='scoped_pending'
            AND EXISTS(SELECT 1 FROM event_routes WHERE trace=? AND (upstream_key<>? OR upstream_user<>?))`,
            e.trace,e.trace,key,user)
        }
      }
      run("INSERT OR REPLACE INTO meta VALUES('cursor',?)",cursor)
    })
  }
  function pending(time){
    return all(`SELECT e.*,r.upstream_key,r.upstream_user,r.route_channels,b.version AS binding_version
      FROM events e LEFT JOIN event_routes r USING(trace) LEFT JOIN binding_versions b USING(trace)
      WHERE e.status IN ('pending','scoped_pending') AND e.retry<=? ORDER BY e.time,e.trace LIMIT 25`,time)
  }
  function accept(e,row,allowed){
    return tx(()=>{
      if(one('SELECT trace FROM events WHERE front=? AND trace<>?',row.request_id,e.trace)){
        run("UPDATE events SET status='duplicate' WHERE trace=? AND status IN ('pending','scoped_pending')",e.trace)
        return false
      }
      const reset=one("SELECT max(time) t FROM actions WHERE uid=? AND kind='enable' AND result='ok'",row.user_id)
      const status=!allowed?'review':reset.t && reset.t>=e.time?'archived':'strike'
      const changed=run("UPDATE events SET status=?,uid=?,front=?,channel=?,token=? WHERE trace=? AND status IN ('pending','scoped_pending')",
        status,row.user_id,row.request_id,row.channel,row.token_id,e.trace).changes
      return changed===1&&status==='strike'
    })
  }
  return {run,one,all,tx,enqueue,pending,accept,close:()=>db.close()}
}
