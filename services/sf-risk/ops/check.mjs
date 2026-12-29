// Runs inside the worker. Never log HTTP responses or database connection details.
import pg from 'pg'
import {session,logout} from '../gateway.mjs'
import {readerConfig} from '../reader.mjs'
import {DatabaseSync} from 'node:sqlite'
const env=process.env
const step=process.argv[2]
async function check(){
  if(step==='db'||step==='resolver'){
    const db=new pg.Client(readerConfig())
    await db.connect()
    try{
      const result=await db.query("SELECT current_setting('transaction_read_only') AS ro, current_user AS who")
      if(result.rows[0].ro!=='on'||result.rows[0].who!=='risk_reader')throw Error()
      await db.query('SELECT trace,source,model,event_time,api_key_id,user_id,occurred_at FROM sf_block_events LIMIT 0')
      if(step==='resolver'){
        const {rows}=await db.query(`SELECT
          has_any_column_privilege(current_user,'public.api_keys','SELECT') OR
          has_any_column_privilege(current_user,'sf_routes.config','SELECT') OR
          has_any_column_privilege(current_user,'public.content_moderation_logs','SELECT') AS unsafe`)
        if(rows[0].unsafe!==false)throw Error()
        await db.query('SELECT pos,kid,uid,expires FROM sf_routes.resolve(ARRAY[]::text[])')
      }
    }finally{await db.end()}
    return
  }
  if(step==='operator'){
    await session()
    await logout()
    return
  }
  if(step==='heartbeat'){
    const db=new DatabaseSync('/state/events.sqlite',{readOnly:true})
    const time=db.prepare("SELECT value FROM meta WHERE key='heartbeat'").get()?.value
    db.close()
    if(!time||Math.abs(Date.now()/1000-time)>60||time<Number(process.argv[3]||0))throw Error()
    return
  }
  const fetchLocal=(url,headers)=>fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(3500)})
  if(step==='app'){
    const res=await fetchLocal((env.SF_NEWAPI_URL||'http://newapi:3000')+'/api/status')
    if(!res.ok||!(await res.json()).success)throw Error()
    // Check both ends of the direct route without relaying a billable request.
    const upstream=await fetchLocal((env.SF_SUB_URL||'http://sub2api:8080')+'/health')
    if(!upstream.ok)throw Error()
    await upstream.body?.cancel()
  }else if(step==='admin'){
    const res=await fetchLocal('http://127.0.0.1:8091/health',{'X-Risk-Secret':env.SF_RISK_SECRET})
    if(!res.ok)throw Error()
  }else throw Error()
}
check().catch(()=>{console.error('check failed:',step);process.exitCode=1})
