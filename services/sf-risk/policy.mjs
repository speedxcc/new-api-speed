export const tracePattern=/^[a-f0-9]{32}$/
export const cutoff=(now,hours)=>now-hours*3600

// Keep both ID and username pinned so restoring a different DB cannot silently
// change who is eligible for account actions.
export function parseTargets(value=''){
  const result=new Map()
  for(const pair of value.split(',').filter(Boolean)){
    if(!/^[1-9]\d{0,8}:[a-zA-Z0-9_-]{1,20}$/.test(pair))throw Error('invalid_target')
    const [id,name]=pair.split(':')
    if(result.has(+id))throw Error('duplicate_target')
    result.set(+id,name)
  }
  return result
}

export function match(event,page,channels,now){
  if(!tracePattern.test(event.trace)||!['keyword','native'].includes(event.source))return 'invalid_event'
  if(page.total===0)return 'pending'
  if(page.total!==1 || page.items?.length!==1)return 'ambiguous'
  const row=page.items[0]
  if(row.type!==5 || row.upstream_request_id!==event.trace || !channels.includes(row.channel)
    || !Number.isSafeInteger(row.user_id) || row.user_id<=0 || !(row.token_id>0)
    || !/^[A-Za-z0-9_-]{10,64}$/.test(row.request_id??'') || !event.model || row.model_name!==event.model)return 'mismatch'
  if(!Number.isSafeInteger(row.created_at)||!Number.isSafeInteger(event.time)
    || Math.abs(event.time-row.created_at)>90 || event.time>now+5)return 'clock_mismatch'
  return 'matched'
}

export function inScope(p,uid){
  return Number.isSafeInteger(uid)&&uid>0&&!p.exemptUsers?.includes(uid)&&
    (p.scope==='all'||p.users.includes(uid))
}

export function eligible(user,id,name,status){
  return Number.isSafeInteger(id)&&id>0&&user?.id===id&&user.role===1&&
    user.status===status&&!user.deleted_at&&typeof name==='string'&&!!name.trim()&&user.username===name
}
