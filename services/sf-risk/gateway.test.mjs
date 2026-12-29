import test from 'node:test'
import assert from 'node:assert/strict'
import {session,lookup,logout} from './gateway.mjs'

test('one operator session across concurrent lookups, rotation and shutdown', async t=>{
  const clock=Date.now()
  let now=clock
  t.mock.method(Date,'now',()=>now)
  const calls=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const path=new URL(url).pathname.slice(5)
    calls.push(path)
    const headers=new Headers()
    const data={user:{role:10},access_token:'test-'+calls.length}
    if(path==='user/login'){
      assert.equal(opts.headers.Cookie,undefined)
      headers.append('set-cookie','new_api_refresh=first; HttpOnly')
    }else if(path==='user/auth/refresh'){
      assert.equal(opts.headers.Origin,new URL(url).origin)
      assert.equal(opts.headers.Cookie,'new_api_refresh=first')
      headers.append('set-cookie','irrelevant=ignore; HttpOnly')
      headers.append('set-cookie','new_api_refresh=second; HttpOnly')
    }else if(path==='user/auth/logout'){
      assert.equal(opts.headers.Cookie,'new_api_refresh=second')
    }else{
      assert.equal(path,'log/')
      assert.equal(opts.headers.Cookie,undefined)
    }
    return Response.json({success:true,data},{headers})
  })
  await Promise.all([session(),session()])
  await lookup('a'.repeat(32))
  now+=9*60000
  await Promise.all([session(),session()])
  await logout()
  await logout()
  assert.deepEqual(calls,['user/login','log/','user/auth/refresh','user/auth/logout'])
})

test('an empty login rate-limit response retains the HTTP status without the payload',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:429}))
  await assert.rejects(session(),{message:'api_user_429'})
})
