// CP026: locate the frontend source without assuming one folder layout.
// Order: $FRONTEND_SRC, then the usual spots around this backend (checkpoint layout, or backend and frontend side by side).
// PowerShell:  $env:FRONTEND_SRC="C:\path\to\frontend\src"
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));
const up=n=>path.resolve(here,...Array(n).fill('..'));
const probe='utils/uploadTransfer.js';
const roots=[process.env.FRONTEND_SRC].filter(Boolean);
for(const base of [up(4),up(3),up(2),up(5)]){
  roots.push(path.join(base,'frontend','src'));
  try{for(const d of fs.readdirSync(base,{withFileTypes:true})){if(d.isDirectory()&&!/^(node_modules|\.git)$/.test(d.name)){roots.push(path.join(base,d.name,'src'));roots.push(path.join(base,d.name,'frontend','src'));}}}catch{}
}
export const FRONTEND_SRC=roots.find(r=>fs.existsSync(path.join(r,probe)));
export const frontendModule=async rel=>{
  if(!FRONTEND_SRC)throw new Error(`Frontend source not found (looked for src/${probe}). Set FRONTEND_SRC to your frontend "src" folder, e.g. $env:FRONTEND_SRC="C:\\path\\to\\frontend\\src". If that folder has no ${probe}, your frontend is older than this checkpoint: copy frontend/src from the checkpoint ZIP over it.`);
  return import(pathToFileURL(path.join(FRONTEND_SRC,rel)).href);
};
