import http from 'node:http'
import {timingSafeEqual} from 'node:crypto'
import {validate} from './config.mjs'
import {classify} from './rules.mjs'

export function startAdmin({secret,report,update,targets,decide,warning,keywords,port=8091,host}){
  if(!secret||secret.length<32)throw Error('invalid_admin_key')
  const expected=Buffer.from(secret)
  const server=http.createServer(async(req,res)=>{
    const reply=body=>res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(body))
    const key=Buffer.from(req.headers['x-risk-secret']??'')
    if(req.method==='GET'&&req.url==='/health'&&key.length===expected.length&&timingSafeEqual(key,expected))return reply({success:true})
    const actor=Number(req.headers['x-risk-actor'])
    if(!Number.isSafeInteger(actor)||actor<1||key.length!==expected.length||!timingSafeEqual(key,expected))return res.writeHead(403).end()
    try{
      const route=req.method+' '+req.url
      if(route==='GET /warning')return reply({success:true,data:{warning:warning(actor)}})
      if(route==='GET /report')return reply({success:true,data:await report()})
      if(route==='GET /keywords')return reply({success:true,data:await keywords.read()})
      if(req.headers['content-type']!=='application/json')return res.writeHead(415).end()
      let size=0
      const parts=[]
      for await(const part of req){
        size+=part.length
        if(size>(route==='PUT /keywords'?9*1024*1024:32768))return res.writeHead(413).end()
        parts.push(part)
      }
      const body=JSON.parse(Buffer.concat(parts))
      if(route==='POST /preview'){
        if(typeof body?.text!=='string'||body.text.length>4000||!body.text.trim())throw Error('invalid_policy')
        return reply({success:true,data:{match:classify(body.text,validate(body.policy,targets))}})
      }
      if(route==='PUT /keywords')return reply({success:true,data:await keywords.save(body,actor)})
      if(route==='PUT /config')return reply({success:true,data:update(body,actor)})
      if(route==='POST /action'){
        await decide(body,actor)
        return reply({success:true})
      }
      return res.writeHead(404).end()
    }catch(err){
      const code=['invalid_keywords','invalid_policy','stale_policy','not_allowed','not_eligible','no_strike','review_required','not_owned','state_changed'].includes(err.message)?err.message:'unavailable'
      return reply({success:false,code})
    }
  })
  server.requestTimeout=20000
  server.headersTimeout=10000
  return server.listen(port,host)
}
