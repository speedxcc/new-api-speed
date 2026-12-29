import net from 'node:net'
for(const [host,port] of [['sub2api',8080],['newapi',3000]])net.createServer(s=>{
 const t=net.connect(port,host);t.on('error',()=>s.destroy());s.on('error',()=>t.destroy());s.pipe(t).pipe(s)
}).listen(port)
