import http from 'node:http'
http.createServer(async(req,res)=>{
 let input=''
 for await(const b of req)input+=b
 const {stream,model}=JSON.parse(input)
 const data={id:'resp_local_test',object:'response',created_at:Math.floor(Date.now()/1000),model,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'SF_LAB_OK'}]}],usage:{input_tokens:3,output_tokens:2,total_tokens:5}}
 if(!stream){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(data));return}
 res.writeHead(200,{'Content-Type':'text/event-stream'})
 for(const type of ['response.created','response.output_text.delta','response.completed'])res.write('event: '+type+'\ndata: '+JSON.stringify({type,delta:'SF_LAB_OK',response:data})+'\n\n')
 res.end()
}).listen(8081)
