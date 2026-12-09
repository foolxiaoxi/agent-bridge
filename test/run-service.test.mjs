import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {Host,loadSettings} from '../src/host.mjs';
import {routeFeishu} from '../src/channels.mjs';

test('authorized mobile plan executes dependencies and durable approval through Host',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bridge-run-'));
 const settings=loadSettings({projects:{sample:'.'},agents:{alpha:{protocol:'codex',command:['mock']}},defaultAgent:'alpha'},dir);
 const calls=[],messages=[];
 const host=new Host(settings,{codex:async(_,turn)=>{calls.push(turn.prompt);turn.saveNative('native-'+calls.length);if(calls.length===1){assert.equal(await turn.ask('permission','write file?'),'allow');return 'implementation evidence';}assert.match(turn.prompt,/implementation evidence/);return 'review evidence';}});
 t.after(()=>host.close());let seq=0;
 const route=routeFeishu(host,'owner',async(_,text)=>messages.push(text));
 const send=async(text,owner='owner')=>route({sender:{sender_type:'user',sender_id:{open_id:owner}},message:{message_id:String(++seq),chat_type:'p2p',message_type:'text',content:JSON.stringify({text})}});
 await send('/new sample task');
 const plan={objective:'implement and review',tasks:[{id:'implement',backend:'alpha',prompt:'implement'},{id:'review',backend:'alpha',prompt:'review',dependsOn:['implement']}]};
 await send('/plan '+JSON.stringify(plan),'intruder');assert.equal(host.runs.current(host.current('feishu:owner').id),undefined);
 await send('/plan '+JSON.stringify(plan));const run=host.runs.current(host.current('feishu:owner').id);
 await send('/run');await setImmediate();assert.ok(host.active.pending.approval);
 const pending=host.active.pending;await send('/allow wrong');assert.equal(host.active.pending,pending);
 await send('/allow '+pending.id);await host.active?.done;
 assert.equal(host.kernel.status(run).state,'succeeded');assert.equal(calls.length,2);
 await send('/runstatus');assert.ok(messages.some(m=>m.includes('review evidence')));
 await send('/run');await host.active?.done;assert.equal(calls.length,2);
});

test('run scope prevents an unrequested plan from being executed',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bridge-scope-'));
 const settings=loadSettings({projects:{sample:'.'},agents:{alpha:{protocol:'codex',command:['mock']}},defaultAgent:'alpha'},dir);
 const calls=[];const host=new Host(settings,{codex:async(_,turn)=>{calls.push(turn.prompt);return 'done';}});t.after(()=>host.close());
 const send=async()=>{};await host.message('owner','/new sample scoped',send);
 const old=host.kernel.submit('unrequested',{objective:'old',tasks:[{id:'a',backend:'alpha',prompt:'DO NOT EXECUTE'}]});
 await host.message('owner','/plan '+JSON.stringify({objective:'requested',tasks:[{id:'a',backend:'alpha',prompt:'requested only'}]}),send);
 await host.message('owner','/run',send);await host.active?.done;
 assert.equal(calls.length,1);assert.match(calls[0],/requested only/);assert.equal(host.kernel.tasks(old)[0].state,'pending');
});

test('mobile reconciliation is scoped, fenced and does not repeat execution',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bridge-reconcile-'));
 const settings=loadSettings({projects:{sample:'.'},agents:{alpha:{protocol:'codex',command:['mock']}},defaultAgent:'alpha'},dir);
 let calls=0;const messages=[];const send=async text=>messages.push(text);
 const host=new Host(settings,{codex:async()=>{calls++;throw new Error('connection lost after possible effect');}});t.after(()=>host.close());
 await host.message('owner','/new sample recover',send);
 await host.message('owner','/plan '+JSON.stringify({objective:'recover',tasks:[{id:'a',backend:'alpha',prompt:'do work'}]}),send);
 const task=host.current('owner'),run=host.runs.current(task.id);
 await host.message('owner','/run',send);await host.active?.done;
 assert.equal(host.kernel.status(run).state,'needs_reconciliation');
 const a=host.kernel.db.prepare('SELECT * FROM attempts WHERE run=?').get(run);
 await host.message('owner',`/reconcile ${a.id} ${a.fence-1} succeeded stale evidence`,send);
 assert.equal(host.kernel.status(run).state,'needs_reconciliation');
 await host.message('owner',`/reconcile ${a.id} ${a.fence} succeeded checked git diff and native session`,send);
 assert.equal(host.kernel.status(run).state,'succeeded');
 await host.message('owner','/run',send);await host.active?.done;assert.equal(calls,1);
 await host.message('owner','/new sample other',send);
 await host.message('owner',`/runselect ${run}`,send);
 assert.equal(host.runs.current(host.current('owner').id),undefined);
 assert.ok(messages.some(x=>x.includes('不属于当前任务')));
});
