import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Host,loadSettings} from '../src/host.mjs';
import {parsePlan} from '../src/planner.mjs';
const plan={objective:'feature',tasks:[{id:'implement',backend:'worker',prompt:'implement'},{id:'verify',backend:'worker',prompt:'verify',dependsOn:['implement']}]};
function fixture(t,output=JSON.stringify(plan)){
 const dir=mkdtempSync(join(tmpdir(),'bridge-planner-'));const settings=loadSettings({projects:{sample:'.'},agents:{planner:{protocol:'codex',command:['mock']},worker:{protocol:'claude'}},defaultAgent:'worker',plannerAgent:'planner'},dir);
 const calls=[];const host=new Host(settings,{codex:async(_,turn)=>{calls.push('plan');return output;},claude:async(_,turn)=>{calls.push(turn.prompt);return 'verified output';}});t.after(()=>host.close());return {host,calls};
}
test('natural-language preview saves a validated DAG without executing workers',async t=>{
 const {host,calls}=fixture(t);const messages=[];const send=async x=>messages.push(x);await host.message('owner','/new sample preview',send);await host.message('owner','/auto 实现搜索并测试',send);await host.active?.done;
 const run=host.runs.current(host.current('owner').id);assert.ok(run);assert.equal(host.kernel.status(run).state,'pending');assert.deepEqual(calls,['plan']);assert.ok(messages.some(x=>x.includes('/run')));
});
test('delegate plans once and automatically executes dependency tasks',async t=>{
 const {host,calls}=fixture(t);const send=async()=>{};await host.message('owner','/new sample delegated',send);await host.message('owner','/delegate 实现搜索并测试',send);await host.active?.done;
 assert.equal(calls.length,3);const run=host.runs.current(host.current('owner').id);assert.equal(host.kernel.status(run).state,'succeeded');assert.match(calls[2],/verified output/);
});
test('invalid planner output never starts an execution or persists a partial DAG',async t=>{
 const bad=structuredClone(plan);bad.tasks[0].dependsOn=['verify'];const {host,calls}=fixture(t,JSON.stringify(bad));const send=async()=>{};await host.message('owner','/new sample invalid',send);await host.message('owner','/delegate goal',send);await host.active?.done;
 assert.deepEqual(calls,['plan']);assert.equal(host.runs.current(host.current('owner').id),undefined);assert.equal(host.kernel.db.prepare('SELECT count(*) AS n FROM runs').get().n,0);
});
test('planner refuses configuration injection, unknown agents and explanatory text',()=>{
 const agents=new Map([['worker',{}]]);assert.throws(()=>parsePlan(JSON.stringify({...plan,cwd:'/other'}),agents));const bad=structuredClone(plan);bad.tasks[0].backend='unknown';assert.throws(()=>parsePlan(JSON.stringify(bad),agents));assert.throws(()=>parsePlan('Here is the plan: '+JSON.stringify(plan),agents));assert.deepEqual(parsePlan('```json\n'+JSON.stringify(plan)+'\n```',agents),plan);
});
