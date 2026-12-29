const api=(process.env.SF_NEWAPI_URL||'http://newapi:3000')+'/api/'
const origin=new URL(api).origin
let token,refresh,renewAt=0,opening

function forget(){
  token=refresh=undefined
  renewAt=0
}

async function request(path,data,proof){
  const headers={'Content-Type':'application/json'}
  const auth=path.startsWith('user/auth/')
  const access=token
  if(access&&path!=='user/auth/refresh')headers.Authorization='Bearer '+access
  if(auth){
    headers.Origin=origin
    if(refresh)headers.Cookie=refresh
  }
  if(proof)headers['X-Security-Proof']=proof
  const res=await fetch(api+path,{redirect:'error',headers,method:data?'POST':'GET',
    body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(6000)})
  // Rate limits and reverse proxies can reply without a JSON body.
  if(!res.ok)await res.body?.cancel()
  const body=res.ok?await res.json():null
  if(!res.ok||!body.success){
    if(access===token&&res.status===401){
      if(auth)forget()
      else renewAt=0
    }
    throw Error('api_'+path.split(/[/?]/)[0]+'_'+res.status)
  }
  if(path==='user/login'||path==='user/auth/refresh'){
    // Keep only this session's rotating HttpOnly cookie in process memory.
    const cookie=res.headers.getSetCookie().find(v=>v.startsWith('new_api_refresh='))
    if(cookie)refresh=cookie.split(';',1)[0]
  }
  return body.data
}

async function renew(){
  if(!refresh&&token)await logout()
  const data=refresh ? await request('user/auth/refresh',{}) :
    await request('user/login',{username:process.env.SF_OPERATOR||'riskoperator',password:process.env.OPERATOR_PW})
  token=data.access_token
  if(data.user?.role!==10||!token){
    await logout()
    throw Error('operator_verification')
  }
  renewAt=Math.min(Date.now()+8*60*1000,(data.access_expires_at||Infinity)*1000-30000)
}

export async function session(){
  if(token&&Date.now()<renewAt)return
  if(!opening)opening=renew().finally(()=>{opening=undefined})
  return opening
}

export async function logout(){
  if(!token&&!refresh)return
  try{await request('user/auth/logout',{})}finally{forget()}
}

export async function lookup(trace){
  await session()
  return request('log/?upstream_request_id='+encodeURIComponent(trace))
}

export async function getUser(id){
  await session()
  return request('user/'+id)
}

export async function manage(id,action){
  if(!['enable','disable'].includes(action))throw Error('invalid_action')
  await session()
  const proof=await request('verify',{method:'password',scope:'admin.user.manage',
    context:{user_id:id,action},password:process.env.OPERATOR_PW})
  if(!proof.proof_token)throw Error('no_proof')
  await request('user/manage',{id,action},proof.proof_token)
  const expected=action==='enable'?1:2
  if((await getUser(id)).status!==expected)throw Error('status_unconfirmed')
}
