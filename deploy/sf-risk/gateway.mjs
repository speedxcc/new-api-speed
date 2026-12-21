const api=(process.env.SF_NEWAPI_URL||'http://newapi:3000')+'/api/'
let token,loginAt=0

async function request(path,data,proof){
  const headers={'Content-Type':'application/json'}
  if(token)headers.Authorization='Bearer '+token
  if(proof)headers['X-Security-Proof']=proof
  const res=await fetch(api+path,{redirect:'error',headers,method:data?'POST':'GET',
    body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(6000)})
  const body=await res.json()
  if(!res.ok||!body.success){
    if(res.status===401||res.status===403)token=null
    throw Error('api_'+path.split(/[/?]/)[0]+'_'+res.status)
  }
  return body.data
}

export async function session(){
  if(token&&Date.now()-loginAt<8*60*1000)return
  token=null
  const data=await request('user/login',{username:process.env.SF_OPERATOR||'riskoperator',password:process.env.OPERATOR_PW})
  if(data.user?.role!==10||!data.access_token)throw Error('operator_verification')
  token=data.access_token
  loginAt=Date.now()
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
