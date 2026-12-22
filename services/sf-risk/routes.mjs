// Only numeric identifiers belong here. The actual API keys stay in the gateways.
export function keyRoutes(env){
  const invalid=()=>{throw Error('invalid_key_routes')}
  const id=n=>Number.isSafeInteger(n)&&n>0
  let rows
  if(env.SF_KEY_ROUTES!==undefined){
    if(['SHARED_KEY_ID','SHARED_USER_ID','CHANNELS'].some(k=>env[k]!==undefined))invalid()
    try{rows=JSON.parse(env.SF_KEY_ROUTES)}catch{invalid()}
  }else{
    rows=[{key_id:Number(env.SHARED_KEY_ID),user_id:Number(env.SHARED_USER_ID),
      channels:(env.CHANNELS??'').split(',').map(Number)}]
  }
  if(!Array.isArray(rows)||!rows.length)invalid()
  const byKey=new Map(), channels=new Set()
  for(const row of rows){
    if(!row||Object.keys(row).sort().join(',')!=='channels,key_id,user_id')invalid()
    if(!id(row.key_id)||!id(row.user_id)||byKey.has(row.key_id))invalid()
    if(!Array.isArray(row.channels)||!row.channels.length||!row.channels.every(id)||
       new Set(row.channels).size!==row.channels.length)invalid()
    byKey.set(row.key_id,row)
    for(const channel of row.channels)channels.add(channel)
  }
  return {rows,byKey,channels:[...channels]}
}

export async function readBlocks(pool,routes,start,end,guardEnabled=false){
  // Zip the two arrays. Two independent IN filters would also admit cross-user pairs.
  const result=await pool.query(`SELECT trace,source,event_time::int8 AS time,model,
        e.api_key_id,e.user_id
    FROM sf_block_events e
    JOIN unnest($3::bigint[],$4::bigint[]) AS allowed(k,u)
      ON e.api_key_id=allowed.k AND e.user_id=allowed.u
    WHERE occurred_at >= to_timestamp($1) AND occurred_at < to_timestamp($2)
      AND e.source=ANY($5::text[])
      AND trace ~ '^[a-f0-9]{32}$' ORDER BY event_time,trace`,
    [start,end,routes.rows.map(r=>r.key_id),routes.rows.map(r=>r.user_id),
      guardEnabled===true ? ['keyword','native','guard'] : ['keyword','native']])
  return result.rows
}

export function allowedChannels(routes,event){
  const route=routes.byKey.get(event.upstream_key)
  if(!route||route.user_id!==event.upstream_user)return []
  const original=new Set(JSON.parse(event.route_channels))
  return route.channels.filter(c=>original.has(c))
}
