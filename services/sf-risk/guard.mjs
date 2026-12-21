import {readPolicy} from './config.mjs'
import http from 'node:http'
import { classify } from './rules.mjs'

http.createServer(async (req,res)=>{
  if(req.method==='GET'&&req.url==='/health'){
    try{return res.end(String(readPolicy().version))}catch{return res.writeHead(503).end()}
  }
  if(req.method!=='POST'||!req.url.endsWith('/chat/completions'))return res.writeHead(404).end()
  try{
    const chunks=[]
    let size=0
    for await (const part of req){
      size+=part.length
      if(size>262144)return res.writeHead(413).end()
      chunks.push(part)
    }
    const {messages}=JSON.parse(Buffer.concat(chunks))
    const text=messages.filter(x=>x.role==='user').map(x=>typeof x.content==='string'?x.content:x.content.map(y=>y.text??'').join('\n')).join('\n')
    if(!text)return res.writeHead(400).end()
    const reason=classify(text,readPolicy())
    const content=reason?'Safety: Unsafe\nCategories: Jailbreak':'Safety: Safe\nCategories: None'
    res.writeHead(200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({object:'chat.completion',model:'local-policy',choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}]}))
    if(reason)console.log(JSON.stringify({rule:reason}))
  }catch{res.writeHead(400).end()}
}).listen(8090)
