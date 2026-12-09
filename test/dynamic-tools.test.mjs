import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {Orchestrator} from '../src/orchestrator.mjs';
import {mutateGraph} from '../src/dynamic-graph.mjs';
import {openTools} from '../src/runtime-tools.mjs';
import {Host,loadSettings} from '../src/host.mjs';
import {runners} from '../src/agents.mjs';
function kernel(t){const s=new Orchestrator(join(mkdtempSync(join(tmpdir(),'bridge-dynamic-')),'db.sqlite'));t.after(()=>s.close());const run=s.submit('base',{objective:'dynamic',tasks:[{id:'lead',backend:'a',prompt:'lead'},{id:'old',backend:'a',prompt:'old',dependsOn:['lead']},{id:'review',backend:'a',prompt:'review',dependsOn:['lead']}]});s.schedule(1);return {s,run,d:s.claim(),agents:new Map([['a',{}]])};}

test('atomic dynamic DAG add, update, cancellation, cycle rollback, and caller fencing',t=>{
 const {s,run,d,agents}=kernel(t);
 const patch={add:[{id:'child',backend:'a',prompt:'child'}],update:[{id:'review',dependsOn:['child']}],remove:['old']};
 const result=mutateGraph(s,d,'one',patch,agents);assert.deepEqual(result.added,['child']);assert.deepEqual(mutateGraph(s,d,'one',patch,agents),result);
 assert.throws(()=>mutateGraph(s,d,'one',{remove:['review']},agents),/conflict/);
 assert.throws(()=>mutateGraph(s,d,'cycle',{update:[{id:'child',dependsOn:['review']}]},agents),/cyclic/);
 assert.deepEqual(s.db.prepare('SELECT dependency FROM deps WHERE run=? AND task=?').all(run,'child').map(d=>d.dependency),['lead']);
 assert.throws(()=>mutateGraph(s,d,'running',{remove:['lead']},agents),/pending/);
 assert.throws(()=>mutateGraph(s,d,'unknown',{add:[{id:'bad',backend:'evil',prompt:'bad'}]},agents),/invalid/);
 assert.equal(s.tasks(run).find(t=>t.id==='old').state,'cancelled');
 s.finish(d,'succeeded','done');assert.throws(()=>mutateGraph(s,d,'late',patch,agents),/stale/);
 s.schedule(1);assert.equal(s.claim().task,'child');
});

test('MCP stdio subprocess exposes and invokes scoped tools; unauthenticated HTTP denied',{timeout:10000},async t=>{
 const {s,d,agents}=kernel(t);const tools=await openTools(s,d,agents,new AbortController().signal);t.after(()=>tools.close());
 const denied=await fetch(tools.mcp.env.AGENT_BRIDGE_TOOLS_URL,{method:'POST'});assert.equal(denied.status,403);
 const child=spawn(tools.mcp.command,tools.mcp.args,{env:{...process.env,...tools.mcp.env},stdio:['pipe','pipe','pipe']});t.after(()=>child.kill());
 const pending=new Map();let id=0;const lines=createInterface({input:child.stdout});t.after(()=>lines.close());
 lines.on('line',line=>{const r=JSON.parse(line);pending.get(r.id)?.(r);});
 const request=(method,params)=>new Promise(resolve=>{const n=++id;pending.set(n,resolve);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n');});
 assert.equal((await request('initialize',{})).result.serverInfo.name,'agent-bridge-tools');
 assert.ok((await request('tools/list',{})).result.tools.some(t=>t.name==='bridge_delegate_task'));
 const response=await request('tools/call',{name:'bridge_delegate_task',arguments:{requestId:'mcp',task:{id:'child',backend:'a',prompt:'child'}}});assert.equal(response.result.isError,false);
 s.finish(d,'succeeded','done');const stale=await request('tools/call',{name:'bridge_tasks',arguments:{}});assert.equal(stale.result.isError,true);
});

test('executing worker delegates child and rewires review; Host automatically runs new DAG',{timeout:10000},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bridge-live-dag-'));const settings=loadSettings({projects:{sample:'.'},agents:{a:{protocol:'codex',command:['mock']}},defaultAgent:'a'},dir);
 const called=[];const host=new Host(settings,{codex:async(_,turn)=>{
   const snapshot=turn.tools.call('bridge_tasks',{});const task=snapshot.tasks.find(t=>t.state==='running');called.push(task.id);
   if(task.id==='lead'){
     assert.deepEqual(turn.tools.call('bridge_delegate_task',{requestId:'child',task:{id:'child',backend:'a',prompt:'additional work'}}).added,['child']);
     turn.tools.call('bridge_mutate_graph',{requestId:'rewire',update:[{id:'review',dependsOn:['child']}],remove:['old']});
   }
   if(task.id==='review')assert.match(turn.prompt,/result-child/);
   return 'result-'+task.id;
 }});t.after(()=>host.close());const send=async()=>{};
 await host.message('owner','/new sample live',send);await host.message('owner','/plan '+JSON.stringify({objective:'live',tasks:[{id:'lead',backend:'a',prompt:'discover work'},{id:'old',backend:'a',prompt:'obsolete',dependsOn:['lead']},{id:'review',backend:'a',prompt:'review',dependsOn:['lead']}]}),send);
 await host.message('owner','/run',send);await host.active?.done;
 assert.deepEqual(called,['lead','child','review']);const run=host.runs.current(host.current('owner').id);assert.equal(host.kernel.tasks(run).find(t=>t.id==='old').state,'cancelled');assert.equal(host.kernel.tasks(run).find(t=>t.id==='review').state,'succeeded');
});

test('Codex native dynamic tool call is dispatched and returned to the same execution',{timeout:10000},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bridge-codex-tools-'));const script=join(dir,'codex.mjs');
 writeFileSync(script,`import {createInterface} from 'node:readline';import assert from 'node:assert/strict';
const emit=x=>console.log(JSON.stringify(x));
for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);
if(m.method==='initialize')emit({id:m.id,result:{}});
if(m.method==='thread/start'){assert.equal(m.params.dynamicTools[0].type,'function');emit({id:m.id,result:{thread:{id:'t'}}});}
if(m.method==='turn/start'){emit({id:m.id,result:{turn:{id:'u'}}});emit({id:'tool',method:'item/tool/call',params:{threadId:'t',turnId:'u',callId:'call',tool:'bridge_tasks',arguments:{}}});}
if(m.id==='tool'){assert.equal(m.result.success,true);emit({method:'item/completed',params:{threadId:'t',item:{type:'agentMessage',text:'native tools worked'}}});emit({method:'turn/completed',params:{threadId:'t',turn:{id:'u',status:'completed'}}});}
}`);
 let called=false;const out=await runners.codex({command:[process.execPath,script]},{cwd:dir,signal:AbortSignal.timeout(5000),prompt:'use tool',saveNative(){},tools:{definitions:[{name:'bridge_tasks',description:'tasks',inputSchema:{type:'object'}}],call(name){assert.equal(name,'bridge_tasks');called=true;return {tasks:[]};}}});
 assert.equal(called,true);assert.equal(out,'native tools worked');
});

test('ACP receives scoped stdio MCP configuration and can call its real subprocess',{timeout:10000},async t=>{
 const {s,d,agents}=kernel(t);const tools=await openTools(s,d,agents,new AbortController().signal);t.after(()=>tools.close());
 const dir=mkdtempSync(join(tmpdir(),'bridge-acp-tools-')),script=join(dir,'acp.mjs');
 writeFileSync(script,`import {createInterface} from 'node:readline';import {spawn} from 'node:child_process';import assert from 'node:assert/strict';
const emit=x=>console.log(JSON.stringify(x));let mcp;
for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);
 if(m.method==='initialize')emit({id:m.id,result:{agentCapabilities:{mcpCapabilities:{stdio:true}}}});
 if(m.method==='session/new'){mcp=m.params.mcpServers[0];assert.equal(mcp.name,'bridge-runtime');assert.ok(mcp.env.some(e=>e.name==='AGENT_BRIDGE_TOOLS_TOKEN'));emit({id:m.id,result:{sessionId:'s'}});}
 if(m.method==='session/prompt'){
  const child=spawn(mcp.command,mcp.args,{env:{...process.env,...Object.fromEntries(mcp.env.map(e=>[e.name,e.value]))},stdio:['pipe','pipe','inherit']});
  const lines=createInterface({input:child.stdout});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'bridge_tasks',arguments:{}}})+String.fromCharCode(10));
  for await(const line of lines){const r=JSON.parse(line);assert.equal(r.result.isError,false);lines.close();child.kill();break;}
  emit({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'MCP reached'}}}});emit({id:m.id,result:{stopReason:'end_turn'}});
 }
}`);
 const out=await runners.acp({command:[process.execPath,script]},{cwd:dir,signal:AbortSignal.timeout(5000),prompt:'tools',saveNative(){},tools});assert.equal(out,'MCP reached');
});

test('removing a pending dependency blocks descendants and budget is enforced',t=>{
 const {s,run,d,agents}=kernel(t);
 mutateGraph(s,d,'cancel',{add:[{id:'extra',backend:'a',prompt:'extra',dependsOn:['old']}],remove:['old']},agents);
 assert.equal(s.tasks(run).find(t=>t.id==='extra').state,'blocked');
 const tooMany=Array.from({length:17},(_,i)=>({id:'t'+i,backend:'a',prompt:'p'}));assert.throws(()=>mutateGraph(s,d,'too-many',{add:tooMany},agents),/size/);
 assert.equal(s.tasks(run).some(t=>t.id==='t0'),false);
});

test('parent yields the only slot, child executes, then logical parent resumes before reviewer',{timeout:10000},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bridge-wait-host-'));const settings=loadSettings({projects:{sample:'.'},agents:{a:{protocol:'codex',command:['mock']}},defaultAgent:'a'},dir);
 const calls=[];let phases=0;const host=new Host(settings,{codex:async(_,turn)=>{
  const id=turn.tools.call('bridge_tasks',{}).tasks.find(x=>x.state==='running').id;calls.push(id);
  if(id==='lead'&&phases++===0){turn.tools.call('bridge_delegate_task',{requestId:'child',task:{id:'child',backend:'a',prompt:'child work'}});const args={requestId:'wait',tasks:['child']};assert.equal(turn.tools.call('bridge_wait_tasks',args).endTurn,true);assert.equal(turn.tools.call('bridge_wait_tasks',args).endTurn,true);assert.throws(()=>turn.tools.call('bridge_delegate_task',{requestId:'late',task:{id:'late',backend:'a',prompt:'late'}}),/wait/);return 'parent checkpoint';}
  if(id==='lead'){assert.match(turn.prompt,/自动恢复/);assert.match(turn.prompt,/child result/);assert.match(turn.prompt,/parent checkpoint/);return 'parent final';}
  if(id==='review')assert.match(turn.prompt,/parent final/);
  return id+' result';
 }});t.after(()=>host.close());const send=async()=>{};
 await host.message('owner','/new sample wait',send);await host.message('owner','/plan '+JSON.stringify({objective:'wait',tasks:[{id:'lead',backend:'a',prompt:'lead'},{id:'review',backend:'a',prompt:'review',dependsOn:['lead']}]}),send);
 await host.message('owner','/run',send);await host.active?.done;
 assert.deepEqual(calls,['lead','child','lead','review']);const run=host.runs.current(host.current('owner').id);assert.equal(host.kernel.status(run).state,'succeeded');assert.equal(host.kernel.db.prepare("SELECT count(*) n FROM attempts WHERE state='suspended'").get().n,1);
});

test('suspended parent survives reopen and child failure blocks it without replay',async t=>{
 const {s,run,d,agents}=kernel(t);const tools=await openTools(s,d,agents,new AbortController().signal);t.after(()=>tools.close());
 tools.call('bridge_delegate_task',{requestId:'child',task:{id:'child',backend:'a',prompt:'child'}});
 assert.throws(()=>tools.call('bridge_wait_tasks',{requestId:'self',tasks:['lead']}),/self/);
 assert.throws(()=>tools.call('bridge_wait_tasks',{requestId:'missing',tasks:['missing']}),/missing/);
 tools.call('bridge_wait_tasks',{requestId:'wait',tasks:['child']});
 const {suspendTask}=await import('../src/task-waits.mjs');assert.equal(suspendTask(s,d,'checkpoint'),true);assert.throws(()=>tools.call('bridge_tasks',{}),/stale/);
 const path=s.db.location();const reopened=new Orchestrator(path);try{assert.equal(reopened.recoverExpired(Number.MAX_SAFE_INTEGER),0);reopened.schedule(1,run);const child=reopened.claim(60000,run);assert.equal(child.task,'child');reopened.finish(child,'failed','child failed');assert.equal(reopened.tasks(run).find(x=>x.id==='lead').state,'blocked');assert.equal(reopened.tasks(run).find(x=>x.id==='review').state,'blocked');}finally{reopened.close();}
});
