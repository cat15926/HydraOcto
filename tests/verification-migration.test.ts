import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import {Store,AppError} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';

function rows(owner:Store){return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' AND name!='cc_schema' ORDER BY name").all().map(r=>{
  const name=String(r.name);assert.match(name,/^cc_[a-z_]+$/);return [name,owner.db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()];
}));}
test('verification schema22 retains old row values without upgrading old sources or conclusions',()=>{
  const directory=mkdtempSync(join(tmpdir(),'hydra-r3-schema-')),path=join(directory,'synthetic.sqlite');let owner=new Store(path);
  try{
    const store=new CollaborationStore(owner,{atomicFollowup:false});const room=store.create({requestId:'synthetic-create',title:'legacy public fixture',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
    store.send(room.id,{requestId:'synthetic-send',content:'@Codex 普通问题。'});store.admitNext();
    const before=rows(owner);owner.db.exec('UPDATE cc_schema SET version=19');owner.close();owner=new Store(path);new CollaborationStore(owner,{atomicFollowup:true});
    assert.equal(owner.db.prepare('SELECT version FROM cc_schema').get()!.version,22);assert.deepEqual(rows(owner),before);
    const source=JSON.parse(String(owner.db.prepare('SELECT value FROM cc_sources LIMIT 1').get()!.value));assert.equal(source.verificationPolicy,undefined);
  }finally{owner.close();rmSync(directory,{recursive:true,force:true});}
});

test('verification code refuses a newer database instead of ignoring future safety gates',()=>{
  const owner=new Store(':memory:');try{new CollaborationStore(owner);owner.db.exec('UPDATE cc_schema SET version=23');
    assert.throws(()=>new CollaborationStore(owner),(error:unknown)=>error instanceof AppError&&error.code==='schema_not_supported');
    assert.equal(owner.db.prepare('SELECT version FROM cc_schema').get()!.version,23);
  }finally{owner.close();}
});

// Release check opts into the actual immutable previous source. No production DB,
// copied credentials, fake old guard, or hidden dependency on local archives.
const historical=process.env.HYDRA_VERIFICATION_BASELINE;
if(historical)test('actual frozen prior program refuses the schema22 verification database without modifying rows',()=>{
  const directory=mkdtempSync(join(tmpdir(),'hydra-r3-old-binary-')),path=join(directory,'synthetic.sqlite');let owner=new Store(path);
  try{
    const store=new CollaborationStore(owner,{atomicFollowup:true});store.create({requestId:'synthetic-r3',title:'R3 downgrade guard',memberIds:['codex','claude'],defaultMemberId:'codex'});
    const before=rows(owner);owner.close();
    const script=`import {pathToFileURL} from 'node:url';import {join} from 'node:path';const [base,db]=process.argv.slice(1);const {Store}=await import(pathToFileURL(join(base,'server/store.ts')));const {CollaborationStore}=await import(pathToFileURL(join(base,'server/collaboration/store.ts')));const owner=new Store(db);try{new CollaborationStore(owner);throw Error('Old program accepted new safety fields');}catch(e){if(e.code!=='schema_not_supported')throw e;process.stdout.write(JSON.stringify({code:e.code,version:owner.db.prepare('SELECT version FROM cc_schema').get().version}));}finally{owner.close();}`;
    const result=JSON.parse(execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',script,resolve(historical),path],{cwd:resolve(historical),encoding:'utf8'}));
    assert.deepEqual(result,{code:'schema_not_supported',version:22});owner=new Store(path);assert.deepEqual(rows(owner),before);
  }finally{owner.close();rmSync(directory,{recursive:true,force:true});}
});
