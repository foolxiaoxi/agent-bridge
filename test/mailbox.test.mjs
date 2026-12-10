import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Orchestrator} from '../src/orchestrator.mjs';
import {openTools} from '../src/runtime-tools.mjs';
import {Host,loadSettings} from '../src/host.mjs';

async function fixture(t){const path=join(mkdtempSync(join(tmpdir(),'bridge-mail-')),'db.sqlite'),k=new Orchestrator(path);t.after(()=>k.close());const run=k.submit('mail',{objective:'mail',tasks:[{id:'a',backend:'agent',prompt:'a'},{id:'b',backend:'agent',prompt:'b'}]});k.schedule(2,run);const claims=[k.claim(60000,run),k.claim(60000,run)].sort((a,b)=>a.task.localeCompare(b.task));const tools=await Promise.all(claims.map(d=>openTools(k,d,new Map([['agent',{}]]),new AbortController().signal)));t.after(()=>tools.forEach(x=>x.close()));return {k,path,run,claims,a:tools[0],b:tools[1]};}

test('peer send/read/reply/ack are scoped, persistent, paginated and idempotent',async t=>{
 const {k,path,run,claims,a,b}=await fixture(t);const args={requestId:'one',to:'b',text:'Please check API'};const sent=a.call('bridge_send_message',args);assert.deepEqual(a.call('bridge_send_message',args),sent);assert.throws(()=>a.call('bridge_send_message',{...args,text:'changed'}),/conflict/);
 assert.deepEqual(a.call('bridge_read_messages',{}).messages,[]);const received=b.call('bridge_read_messages',{}).messages[0];assert.equal(received.sender,'a');assert.equal(received.acknowledged,0);
 assert.throws(()=>a.call('bridge_ack_messages',{ids:[sent.id]}),/inbox/);b.call('bridge_ack_messages',{ids:[sent.id]});b.call('bridge_ack_messages',{ids:[sent.id]});
 const reply=b.call('bridge_send_message',{requestId:'reply',to:'a',text:'API verified',replyTo:sent.id});assert.equal(a.call('bridge_read_messages',{}).messages[0].id,reply.id);
 a.call('bridge_send_message',{requestId:'two',to:'b',text:'Second'});let page=b.call('bridge_read_messages',{limit:1});assert.equal(page.hasMore,true);page=b.call('bridge_read_messages',{after:page.nextAfter,limit:1});assert.equal(page.messages[0].text,'Second');assert.equal(page.hasMore,false);
 const reopened=new Orchestrator(path);try{assert.equal(reopened.db.prepare('SELECT acknowledged FROM agent_messages WHERE id=?').get(sent.id).acknowledged,1);assert.equal(reopened.db.prepare('SELECT count(*) n FROM agent_messages WHERE run=?').get(run).n,3);}finally{reopened.close();}
 k.finish(claims[0],'succeeded','done');assert.throws(()=>a.call('bridge_send_message',{requestId:'late',to:'b',text:'late'}),/stale/);assert.throws(()=>b.call('bridge_send_message',{requestId:'settled',to:'a',text:'late'}),/settled/);
});

test('mailbox rejects cross-run recipients, invalid replies, budgets and partial acknowledgements',async t=>{
 const {k,a,b}=await fixture(t);k.submit('other',{objective:'other',tasks:[{id:'external',backend:'agent',prompt:'other'}]});
 assert.throws(()=>a.call('bridge_send_message',{requestId:'cross',to:'external',text:'x'}),/recipient/);assert.throws(()=>a.call('bridge_send_message',{requestId:'self',to:'a',text:'x'}),/another/);assert.throws(()=>a.call('bridge_send_message',{requestId:'bad-reply',to:'b',text:'x',replyTo:'unknown'}),/replyTo/);assert.throws(()=>b.call('bridge_read_messages',{after:-1}),/cursor/);
 const sent=a.call('bridge_send_message',{requestId:'ok',to:'b',text:'x'});assert.throws(()=>b.call('bridge_ack_messages',{ids:[sent.id,'unknown']}),/inbox/);assert.equal(b.call('bridge_read_messages',{}).messages[0].acknowledged,0);
 for(let i=1;i<32;i++)a.call('bridge_send_message',{requestId:String(i),to:'b',text:'x'});assert.throws(()=>a.call('bridge_send_message',{requestId:'overflow',to:'b',text:'x'}),/budget/);assert.equal(a.call('bridge_send_message',{requestId:'ok',to:'b',text:'x'}).id,sent.id);
});

test('Host injects pending recipient inbox and delivers child reply to automatically resumed parent',{timeout:10000},async t=>{
 const dir=mkdtempSync(join(tmpdir(),'bridge-mail-host-'));let phase=0;const seen=[];const host=new Host(loadSettings({projects:{sample:'.'},agents:{a:{protocol:'codex',command:['mock']}},defaultAgent:'a'},dir),{codex:async(_,turn)=>{
 const task=turn.tools.call('bridge_tasks',{}).tasks.find(x=>x.state==='running').id;seen.push(task);
 if(task==='parent'&&phase++===0){turn.tools.call('bridge_delegate_task',{requestId:'child',task:{id:'child',backend:'a',prompt:'child'}});turn.tools.call('bridge_send_message',{requestId:'instruction',to:'child',text:'Check compatibility detail'});turn.tools.call('bridge_wait_tasks',{requestId:'wait',tasks:['child']});return 'checkpoint';}
 if(task==='child'){assert.match(turn.prompt,/Check compatibility detail/);const m=turn.tools.call('bridge_read_messages',{}).messages[0];turn.tools.call('bridge_send_message',{requestId:'reply',to:'parent',text:'Compatibility verified',replyTo:m.id});return 'child complete';}
 assert.match(turn.prompt,/Compatibility verified/);return 'parent complete';
 }});t.after(()=>host.close());const send=async()=>{};await host.message('owner','/new sample mail',send);await host.message('owner','/plan '+JSON.stringify({objective:'mail',tasks:[{id:'parent',backend:'a',prompt:'parent'}]}),send);await host.message('owner','/run',send);await host.active?.done;assert.deepEqual(seen,['parent','child','parent']);assert.equal(host.kernel.status(host.runs.current(host.current('owner').id)).state,'succeeded');
});
