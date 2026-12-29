export async function readBlocks(pool,routes,start,end){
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
      ['keyword','native']])
  return result.rows
}

export function allowedChannels(routes,event){
  const route=routes.byKey.get(event.upstream_key)
  if(!route||route.user_id!==event.upstream_user)return []
  const original=new Set(JSON.parse(event.route_channels))
  return route.channels.filter(c=>original.has(c))
}
