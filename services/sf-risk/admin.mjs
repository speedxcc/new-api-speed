import http from 'node:http'
import {timingSafeEqual} from 'node:crypto'

export function startAdmin({secret,report,routing,update,decide,warning,port=8091,host}){
  if(!secret||secret.length<32)throw Error('invalid_admin_key')
  const expected=Buffer.from(secret)
  const server=http.createServer(async(req,res)=>{
    const reply=body=>res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(body))
    const key=Buffer.from(req.headers['x-risk-secret']??'')
    if(req.method==='GET'&&req.url==='/health'&&key.length===expected.length&&timingSafeEqual(key,expected))return reply({success:true})
    if(req.method==='GET'&&req.url==='/routing'&&routing&&['127.0.0.1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)&&
      key.length===expected.length&&timingSafeEqual(key,expected))return reply(routing())
    const actor=Number(req.headers['x-risk-actor'])
    if(!Number.isSafeInteger(actor)||actor<1||key.length!==expected.length||!timingSafeEqual(key,expected))return res.writeHead(403).end()
    try{
      const route=req.method+' '+req.url
      if(route==='GET /warning')return reply({success:true,data:{warning:await warning(actor)}})
      if(route==='GET /report')return reply({success:true,data:await report()})
      if(route!=='PUT /config'&&route!=='POST /action')return res.writeHead(404).end()
      if(req.headers['content-type']!=='application/json')return res.writeHead(415).end()
      let size=0
      const parts=[]
      for await(const part of req){
        size+=part.length
        if(size>32768)return res.writeHead(413).end()
        parts.push(part)
      }
      const body=JSON.parse(Buffer.concat(parts))
      if(route==='PUT /config')return reply({success:true,data:update(body,actor)})
      if(route==='POST /action'){
        await decide(body,actor)
        return reply({success:true})
      }
      return res.writeHead(404).end()
    }catch(err){
      const code=['invalid_policy','stale_policy','not_allowed','not_eligible','no_strike','review_required','not_owned','state_changed'].includes(err.message)?err.message:'unavailable'
      return reply({success:false,code})
    }
  })
  server.requestTimeout=20000
  server.headersTimeout=10000
  return server.listen(port,host)
}
