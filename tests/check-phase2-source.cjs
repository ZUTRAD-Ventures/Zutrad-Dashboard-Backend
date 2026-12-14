// Check resolved source without booting the incomplete backend. Exactly the
// all original conflicts are resolved; no working source excluded.
const { readdirSync, readFileSync, existsSync } = require('node:fs');
const { resolve, relative, dirname } = require('node:path');
const ts = require('typescript');
const root = resolve(__dirname,'..');
const pending = new Set();
const files = [];
function walk(dir) { for (const e of readdirSync(dir,{withFileTypes:true})) {if(['node_modules','.git','legacy-reference'].includes(e.name))continue;const path=resolve(dir,e.name);if(e.isDirectory())walk(path);else if(/\.(?:js|mjs|cjs)$/.test(e.name))files.push(path);}}
walk(root);
let checked=0, refs=0;const errors=[];const seen=new Set();
for(const file of files){const name=relative(root,file).split(require('node:path').sep).join('/');const source=readFileSync(file,'utf8');const conflict=/^(<<<<<<< |=======\s*$|>>>>>>> )/m.test(source);if(pending.has(name)){seen.add(name);if(!conflict)errors.push(`Expected unresolved conflict: ${name}`);continue;}if(conflict)errors.push(`Unexpected conflict: ${name}`);const parsed=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);for(const d of parsed.parseDiagnostics)errors.push(`${name}: ${ts.flattenDiagnosticMessageText(d.messageText,' ')}`);checked++;
// Static ESM relative import/export targets (not an external-package or binding check).
for(const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*)(['"])(\.{1,2}\/[^'"\n]+)\1/g)){refs++;if(!existsSync(resolve(dirname(file),m[2])))errors.push(`${name}: missing ${m[2]}`);}}
for(const f of pending)if(!seen.has(f))errors.push(`Missing pending file ${f}`);
console.log(`${checked} resolved JS/MJS/CJS files syntax checked; ${refs} static relative import/export targets checked; ${seen.size} explicitly unresolved files excluded.`);
for(const e of errors)console.error(e);if(errors.length)process.exitCode=1;else console.log('PASS: resolved source syntax and relative paths. No runtime or named-binding validation.');
