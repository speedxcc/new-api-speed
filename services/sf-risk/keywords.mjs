import { createHash } from 'node:crypto'

// Only the worker authenticates to a configured service. Never proxy a client URL or header.
export function labClient(env, send = fetch) {
  let session, login, retryAt = 0
  async function request(path, method, body, token) {
    const res = await send((env.SF_SUB_URL||'http://sub2api:8080')+'/api/v1/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(3500),
      headers: {'Content-Type':'application/json', ...(token ? {Authorization:'Bearer ' + token} : {})},
      body: body && JSON.stringify(body),
    })
    if (res.status === 401) session = undefined
    if (!res.ok) throw Error('unavailable')
    const json = await res.json()
    if (json?.code !== 0 || !json.data) throw Error('unavailable')
    return json.data
  }
  async function signIn() {
    const password=env.SF_SUB_ADMIN_PASSWORD||env.SF_LAB_SUB_PASSWORD
    const email=env.SF_SUB_ADMIN_EMAIL||(env.SF_LAB_SUB_PASSWORD?'admin@sflab.test':'')
    if (!password || !email || Date.now() < retryAt) throw Error('unavailable')
    retryAt = Date.now() + 60000
    const auth = await request('auth/login','POST',{email,password})
    if (typeof auth.access_token !== 'string' || !auth.access_token) throw Error('unavailable')
    session = auth.access_token
  }
  return async (path, words) => {
    if (!session) {
      login ??= signIn().finally(() => { login = undefined })
      await login
    }
    return request('admin/risk-control/' + path, words ? 'PUT' : 'GET',
      words ? {blocked_keywords:words} : undefined, session)
  }
}

export function checkWords(words) {
  if (!Array.isArray(words) || words.length > 10000) throw Error('invalid_keywords')
  const seen = new Set()
  for (const w of words) {
    if (typeof w !== 'string' || !w || w !== w.trim() || !w.isWellFormed() ||
        /[\r\n\0]/u.test(w) || [...w].length > 200 || seen.has(w.toLowerCase())) throw Error('invalid_keywords')
    seen.add(w.toLowerCase())
  }
}

export function keywordService(api, db) {
  let writing = false
  async function read() {
    const [cfg,status] = await Promise.all([api('config'),api('status')])
    const words = cfg.blocked_keywords ?? []
    checkWords(words)
    if (typeof cfg.auto_ban_enabled !== 'boolean' || typeof status.risk_control_enabled !== 'boolean' ||
        !['keyword_only','keyword_and_api','api_only'].includes(cfg.keyword_blocking_mode) ||
        !['observe','off','pre_block'].includes(cfg.mode)) throw Error('unavailable')
    const view = {words,mode:cfg.keyword_blocking_mode,enabled:status.risk_control_enabled && cfg.enabled === true &&
      cfg.mode === 'pre_block' && cfg.keyword_blocking_mode !== 'api_only',autoBan:cfg.auto_ban_enabled,
      allGroups:cfg.all_groups === true, sample:cfg.sample_rate}
    const revision = createHash('sha256').update(JSON.stringify([view,cfg.mode,cfg.group_ids,cfg.model_filter,cfg.excluded_account_ids])).digest('hex')
    return {...view, revision}
  }
  async function save(body,actor) {
    if (!body || Object.keys(body).sort().join(',') !== 'revision,words' || typeof body.revision !== 'string')
      throw Error('invalid_keywords')
    checkWords(body.words)
    if (writing) throw Error('stale_policy')
    writing = true
    try {
      const current = await read()
      if (current.revision !== body.revision) throw Error('stale_policy')
      if (current.autoBan) throw Error('not_allowed')
      if (JSON.stringify(current.words) === JSON.stringify(body.words)) return current
      const id = db.run("INSERT INTO keyword_changes(actor,time,previous,total,result) VALUES(?,unixepoch(),?,?,'unknown')",
        actor,current.words.length,body.words.length).lastInsertRowid
      // A write timeout has an unknown outcome. Do not automatically replay it.
      await api('config',body.words)
      const fresh = await read()
      if (JSON.stringify(fresh.words) !== JSON.stringify(body.words)) throw Error('stale_policy')
      db.run("UPDATE keyword_changes SET result='ok' WHERE id=?",id)
      return fresh
    } finally { writing = false }
  }
  return {read,save}
}
