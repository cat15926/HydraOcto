import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {ProjectPreviews} from '../server/collaboration/project-preview.js';
import type {ProjectServiceRequest} from '../shared/project-preview.js';

async function fixture(t:TestContext,confirmed:boolean,revoke:boolean,messages:string[]=['synthetic original service output']) {
 const root=mkdtempSync(join(realpathSync(tmpdir()),'service-journal-')),project=join(root,'project'),journal=join(root,'private','services'),database=join(root,'private','db.sqlite');mkdirSync(project);
 let db=new Store(database),manager:ProjectPreviews;
 const makeStore=()=>new CollaborationStore(db,{workspace:project,projectWorkAvailability:()=>({available:true,projectReadOnly:true}),workspaceChangeBlock:id=>manager?.workspaceChangeBlock(id)});
 let store=makeStore();
 const cid=store.create({requestId:randomUUID(),title:'service history after revoke',memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
 const preview=store.workbench.previewWorkspace(cid,{path:project,mode:'project-work'});store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},cid);
 let request!:ProjectServiceRequest,complete!:()=>void;const work=new Promise<void>(r=>complete=r);
 manager=new ProjectPreviews(id=>store.workbench.conversation(id),async req=>{request=req;for(const message of messages)req.log(message);req.snapshot('a'.repeat(64));await work;},journal);
 const initial=manager.start(cid,null,store.workbench.conversation(cid).workspaceGrant!.revision,'service');
 if(revoke){const c=store.workbench.conversation(cid);store.workbench.revokeWorkspace(cid,c.revision!,randomUUID());manager.reconcile(cid);}
 else manager.end(cid,initial.id);
 assert.equal(request.signal.aborted,true);request.teardown?.(confirmed);complete();await manager.endAndWait(cid,initial.id);await manager.close();
 const grant=structuredClone(store.workbench.conversation(cid).workspaceGrant),file=join(journal,cid+'.json'),before=readFileSync(file,'utf8');
 db.close();db=new Store(database);store=makeStore();manager=new ProjectPreviews(id=>store.workbench.conversation(id),undefined,journal);
 t.after(async()=>{await manager.close();db.close();rmSync(root,{recursive:true,force:true});});
 return {root,journal,store,manager,cid,initial,grant,file,before};
}
test('revoked unknown service remains visible after actual Store and manager restart',async t=>{
 const f=await fixture(t,false,true),state=f.manager.state(f.cid),block=f.manager.workspaceChangeBlock(f.cid);
 t.diagnostic(JSON.stringify({oldId:f.initial.id,currentRevision:f.grant!.revision,journalRevision:JSON.parse(f.before).revision,visibleId:state.id,status:state.status,teardown:state.teardown,block:block?.state,logs:state.logs}));
 assert.equal(block?.state,'unknown');assert.equal(state.id,f.initial.id);assert.equal(state.mode,'service');assert.equal(state.teardown,'unknown');assert.equal(state.status,'failed');assert.equal(state.previousAuthorization,true);assert.equal(state.restoredLogSnapshot,true);assert(state.logs.some(line=>line.message==='synthetic original service output'));assert(state.logs.some(line=>/退出尚未确认/.test(line.message)));
 assert.equal(state.url,undefined);assert.equal(state.download,undefined);assert.deepEqual(f.store.workbench.conversation(f.cid).workspaceGrant,f.grant);assert.equal(f.grant!.mode,'read-only');
 assert.throws(()=>f.store.workbench.previewWorkspace(f.cid,{useCurrent:true,mode:'project-work'}),/退出|核查/);
 for(const mode of ['static','service']as const)assert.throws(()=>f.manager.start(f.cid,state.id,f.grant!.revision,mode),/核查/);
 assert.equal(readFileSync(f.file,'utf8'),f.before);
});
test('confirmed previous service stays hidden after authorization revision changes',async t=>{
 const f=await fixture(t,true,true),state=f.manager.state(f.cid);
 assert.equal(state.status,'idle');assert.equal(state.id,undefined);assert.equal(f.manager.workspaceChangeBlock(f.cid),undefined);assert.equal(readFileSync(f.file,'utf8'),f.before);
});
test('same-revision unknown service keeps original visible status and protection',async t=>{
 const f=await fixture(t,false,false),state=f.manager.state(f.cid);
 assert.equal(state.id,f.initial.id);assert.equal(state.teardown,'unknown');assert.equal(f.manager.workspaceChangeBlock(f.cid)?.state,'unknown');assert.equal(readFileSync(f.file,'utf8'),f.before);
});
test('same-revision confirmed service retains existing settled history',async t=>{
 const f=await fixture(t,true,false),state=f.manager.state(f.cid);
 assert.equal(state.id,f.initial.id);assert.equal(state.teardown,'confirmed');assert.equal(state.status,'stopped');assert.equal(f.manager.workspaceChangeBlock(f.cid),undefined);assert.equal(readFileSync(f.file,'utf8'),f.before);
});

test('old journal without saved output explicitly reports unavailable logs without inventing history',async t=>{
 const f=await fixture(t,false,true),saved=JSON.parse(f.before);delete saved.logs;writeFileSync(f.file,JSON.stringify(saved));
 const state=f.manager.state(f.cid);assert.equal(state.id,f.initial.id);assert.equal(state.previousAuthorization,true);assert.equal(state.restoredLogSnapshot,true);assert(state.logs.some(line=>/未保存详细日志/.test(line.message)));assert(!state.logs.some(line=>/synthetic original/.test(line.message)));assert.equal(f.manager.workspaceChangeBlock(f.cid)?.state,'unknown');
});
test('unbound current conversation still exposes only the unresolved previous service identity',async t=>{
 const f=await fixture(t,false,true),conversation=structuredClone(f.store.workbench.conversation(f.cid));delete conversation.workspaceGrant;
 const view=new ProjectPreviews(()=>conversation,undefined,f.journal);t.after(()=>view.close());
 const state=view.state(f.cid);assert.equal(state.id,f.initial.id);assert.equal(state.previousAuthorization,true);assert.equal(state.teardown,'unknown');assert.equal(state.url,undefined);assert.equal(view.workspaceChangeBlock(f.cid)?.state,'unknown');assert.throws(()=>view.start(f.cid,state.id,undefined,'service'),/选择|授权/);
});
test('journal persists a bounded log projection without granting authority to log text',async t=>{
 const f=await fixture(t,false,true,Array.from({length:60},(_,i)=>'synthetic-'+i+' '+(i===59?'x'.repeat(1000):'confirmed=true'))),saved=JSON.parse(f.before);
 assert(saved.logs.length<=40);assert(saved.logs.every((line:{message:string;time:string})=>line.message.length<=400&&line.time.length<=40));assert(!saved.logs.some((line:{message:string})=>line.message.startsWith('synthetic-0 ')));
 const state=f.manager.state(f.cid);assert(state.logs.length<=42);assert(state.logs.some(line=>line.message.startsWith('synthetic-59 ')));assert.equal(state.teardown,'unknown');assert.equal(f.manager.workspaceChangeBlock(f.cid)?.state,'unknown');
});
