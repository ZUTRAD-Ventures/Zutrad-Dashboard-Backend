// NFSR-SUP-015 / 016 evidence: streams a (default) 500 MB import package into the REAL importStorage + multer
// in a separate server process and reports the peak RSS growth of that process (the "worker").
// Usage: node scripts/benchmarks/import-stream-memory.mjs [MB=500]   (needs ~MB of free temp disk)
import {fork} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const here=fileURLToPath(import.meta.url);
if(process.argv[2]==='--server'){
  const {default:express}=await import('express'),{default:multer}=await import('multer');
  const {importStorage}=await import('../../services/supply/importStorage.js');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'imp-mem-')),app=express();let base=process.memoryUsage().rss,peak=base;
  setInterval(()=>{peak=Math.max(peak,process.memoryUsage().rss);},20).unref();
  app.post('/up',(req,res)=>{global.gc?.();base=peak=process.memoryUsage().rss;
    multer({storage:importStorage({dir})}).fields([{name:'sheet'},{name:'attachments'}])(req,res,async err=>{
      peak=Math.max(peak,process.memoryUsage().rss);const files=await fs.readdir(dir).catch(()=>[]);
      res.status(err?413:200).json({err:err?.code,files:files.length,growthMiB:+((peak-base)/1048576).toFixed(1)});await fs.rm(dir,{recursive:true,force:true});});});
  const s=app.listen(0,()=>process.send({port:s.address().port}));
}else{
  const MB=Number(process.argv[2]||500),child=fork(here,['--server'],{execArgv:['--expose-gc']});
  const {port}=await new Promise(r=>child.once('message',r));const B='----bench',t0=Date.now();
  const req=http.request({port,method:'POST',path:'/up',headers:{'content-type':`multipart/form-data; boundary=${B}`}});
  const done=new Promise(r=>req.on('response',res=>{let b='';res.on('data',d=>b+=d);res.on('end',()=>r({status:res.statusCode,...JSON.parse(b)}));}));
  const write=c=>new Promise(r=>req.write(c)?r():req.once('drain',r));
  await write(`--${B}\r\nContent-Disposition: form-data; name="sheet"; filename="s.csv"\r\n\r\nrow\r\n--${B}\r\nContent-Disposition: form-data; name="attachments"; filename="big.pdf"\r\n\r\n`);
  const chunk=Buffer.alloc(1024*1024,7);for(let i=0;i<MB-1;i++)await write(chunk);   // package = sheet + (MB-1) MiB < 500 MiB
  req.end(`\r\n--${B}--\r\n`);const r=await done;child.kill();
  console.log(JSON.stringify({packageMiB:MB,seconds:+((Date.now()-t0)/1000).toFixed(1),...r}));
}
