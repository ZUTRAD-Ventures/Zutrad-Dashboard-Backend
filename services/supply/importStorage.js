// Streaming, size-capped multer storage for import packages (NFSR-SUP-015, 016).
// Bytes go request -> counter -> private staging file; nothing is buffered in memory, and the 500 MB package
// limit (spreadsheet + all attachments) is enforced WHILE streaming, so an oversize upload is cut off early.
import fs from 'node:fs';
import path from 'node:path';
import {pipeline,Transform} from 'node:stream';
import {randomUUID} from 'node:crypto';
export const IMPORT_PACKAGE_LIMIT=500*1024*1024;
export const IMPORT_TOO_LARGE_TEXT='The import package is larger than 500 MB. Split it into smaller imports.';
export class ImportTooLarge extends Error{constructor(){super(IMPORT_TOO_LARGE_TEXT);this.code='IMPORT_TOO_LARGE';this.status=413;}}
export const importStorage=({dir,limit=IMPORT_PACKAGE_LIMIT})=>{
  const budget=new WeakMap();   // request -> bytes received so far
  return {
    _handleFile(req,file,cb){
      const dest=path.join(dir,randomUUID());
      const count=new Transform({transform(chunk,_enc,next){
        const total=(budget.get(req)??0)+chunk.length;budget.set(req,total);
        total>limit?next(new ImportTooLarge()):next(null,chunk);}});
      const out=fs.createWriteStream(dest,{flags:'wx',mode:0o600});
      pipeline(file.stream,count,out,err=>{
        if(err){fs.unlink(dest,()=>{});file.stream.resume?.();return cb(err);}
        cb(null,{path:dest,filename:path.basename(dest),destination:dir,size:out.bytesWritten});
      });
    },
    _removeFile(_req,file,cb){if(!file||typeof file.path!=='string'||!file.path)return cb(null);try{fs.unlink(file.path,e=>cb(e&&e.code!=='ENOENT'?e:null));}catch(e){cb(null);}},
  };
};
