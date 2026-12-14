// Only the isolated local test server; never initialize the original on 27017.
const { mongo } = require('mongoose');
const client = new mongo.MongoClient('mongodb://127.0.0.1:27018/admin?directConnection=true', {serverSelectionTimeoutMS:5000});
(async()=>{try {
  await client.connect(); const db=client.db('admin');
  const opts=await db.command({getCmdLineOpts:1});
  const p=opts.parsed??{}, argv=opts.argv??[];
  const arg=(name)=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:argv.find(x=>x.startsWith(name+'='))?.slice(name.length+1);};
  const name=p.replication?.replSetName??p.replication?.replSet??arg('--replSet');
  const port=Number(p.net?.port??arg('--port'));
  if(name!=='zutradTest'||port!==27018) throw Error(`Unexpected server configuration: replica=${name??'unknown'}, port=${port||'unknown'}. Expected zutradTest on 27018.`);
  let status; try {status=await db.command({replSetGetStatus:1});} catch(e){if(e.code!==94&&e.codeName!=='NotYetInitialized')throw e;}
  if(!status){try {await db.command({replSetInitiate:{_id:'zutradTest',members:[{_id:0,host:'localhost:27018'}]}});}catch(e){if(e.codeName!=='AlreadyInitialized')throw e;}}
  else if(status.set!=='zutradTest'||status.members?.length!==1||status.members[0].name!=='localhost:27018')throw Error('Refusing to modify an unexpected replica-set topology.');
  for(let i=0;i<45;i++){const h=await db.command({hello:1});if(h.setName==='zutradTest'&&h.isWritablePrimary){console.log('Test replica set ready on port 27018.');return;}await new Promise(r=>setTimeout(r,1000));}
  throw Error('No primary elected. Check the mongod terminal.');
}finally{await client.close();}})().catch(e=>{console.error(e.message);process.exitCode=1;});
