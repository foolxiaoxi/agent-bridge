import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Orchestrator} from '../src/orchestrator.mjs';
const plan=()=>({objective:'demo',tasks:[{id:'a',prompt:'first',backend:'fake'},{id:'b',prompt:'second',backend:'fake'},{id:'review',prompt:'verify',backend:'fake',dependsOn:['a','b']}]});
function setup(t){const dir=mkdtempSync(join(tmpdir(),'bridge-kernel-'));return join(dir,'db.sqlite');}
test('DAG, duplicate commands and dependent task admission',async t=>{const s=new Orchestrator(setup(t));t.after(()=>s.close());const p=plan(),run=s.submit('key',p);assert.equal(s.submit('key',p),run);assert.throws(()=>s.submit('key',{...p,objective:'changed'}),/conflict/);let started=0;let release;const gate=new Promise(r=>release=r);let both;const ready=new Promise(r=>both=r);const running=s.tick(2,{fake:async()=>{if(++started===2)both();await gate;return 'fake evidence';}});await ready;assert.equal(started,2);assert.equal(s.tasks(run).find(t=>t.id==='review').state,'pending');release();await running;await s.tick(2,{fake:async()=> 'review evidence'});assert.ok(s.tasks(run).every(t=>t.state==='succeeded'));});
test('reopen, uncertain outcome and fencing prevent duplicate effects',t=>{const file=setup(t);let s=new Orchestrator(file);const run=s.submit('key',plan());s.schedule(1);const d=s.claim(1);s.close();s=new Orchestrator(file);t.after(()=>s.close());assert.equal(s.recoverExpired(Date.now()+1000),1);assert.throws(()=>s.finish(d,'succeeded','late'),/stale/);assert.equal(s.claim(),null);assert.equal(s.schedule(1),0);assert.equal(s.tasks(run).find(t=>t.id===d.task).state,'outcome_unknown');});
test('invalid DAG leaves no run or command receipt',t=>{const s=new Orchestrator(setup(t));t.after(()=>s.close());const p=plan();p.tasks[0].dependsOn=['review'];assert.throws(()=>s.submit('bad',p),/cyclic/);assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get().n,0);assert.equal(s.db.prepare('SELECT count(*) AS n FROM receipts').get().n,0);});
test('outbox survives restart before execution is claimed',t=>{const f=setup(t);let s=new Orchestrator(f);s.submit('key',plan());s.schedule(1);s.close();s=new Orchestrator(f);t.after(()=>s.close());const d=s.claim();assert.ok(d);s.finish(d,'succeeded','evidence');s.finish(d,'succeeded','evidence');assert.throws(()=>s.finish(d,'succeeded','different'),/not running/);});

test('failed dependencies propagate transitively and run becomes failed',t=>{
  const s=new Orchestrator(setup(t));t.after(()=>s.close());
  const run=s.submit('failure',{objective:'failure',tasks:[{id:'a',backend:'fake',prompt:'a'},{id:'b',backend:'fake',prompt:'b',dependsOn:['a']},{id:'c',backend:'fake',prompt:'c',dependsOn:['b']}]});
  s.schedule(2);const d=s.claim();s.finish(d,'failed','verified failure');
  assert.deepEqual(s.tasks(run).map(t=>t.state),['failed','blocked','blocked']);
  assert.equal(s.status(run).state,'failed');assert.equal(s.schedule(2),0);
});
test('renewal and expiry enforce fencing; reconciliation unlocks descendants',t=>{
  const s=new Orchestrator(setup(t));t.after(()=>s.close());const run=s.submit('renew',plan());s.schedule(1);const d=s.claim();
  s.renew(d,120000);assert.throws(()=>s.renew({...d,fence:d.fence+1}),/stale/);
  assert.equal(s.recoverExpired(Date.now()+61000),0);
  s.db.prepare('UPDATE attempts SET deadline=0 WHERE id=?').run(d.id);
  assert.throws(()=>s.finish(d,'succeeded','late'),/expired/);assert.throws(()=>s.renew(d),/expired/);
  s.recoverExpired();assert.equal(s.status(run).state,'needs_reconciliation');
  assert.throws(()=>s.reconcile(d.id,d.fence,'succeeded','evidence'),/stale/);
  assert.throws(()=>s.reconcile(d.id,d.fence+1,'succeeded',''),/evidence/);
  s.reconcile(d.id,d.fence+1,'succeeded','native execution verified');
  assert.throws(()=>s.reconcile(d.id,d.fence+1,'failed','changed'),/stale/);
  assert.equal(s.status(run).state,'pending');assert.equal(s.schedule(1),1);
});
test('abort before tick does not claim work; aborted backend is not success',async t=>{
  const s=new Orchestrator(setup(t));t.after(()=>s.close());const run=s.submit('abort',plan());
  await assert.rejects(s.tick(1,{},AbortSignal.abort()),/abort/i);
  assert.ok(s.tasks(run).every(t=>t.state==='pending'));
  const controller=new AbortController();
  await assert.rejects(s.tick(1,{fake:async()=>{controller.abort();return 'not a confirmed result';}},controller.signal),/reconciliation/);
  assert.equal(s.tasks(run).filter(t=>t.state==='succeeded').length,0);
});

test('durable approvals reject mismatched, stale and conflicting replies',t=>{
  const file=setup(t);let s=new Orchestrator(file);const run=s.submit('approval',plan());s.schedule(1);const d=s.claim();const approval=s.requestApproval(d,'write project file?');
  assert.equal(s.status(run).state,'waiting_approval');assert.throws(()=>s.finish(d,'succeeded','too early'),/not running/);s.close();
  s=new Orchestrator(file);t.after(()=>s.close());
  assert.throws(()=>s.decideApproval(approval,'another-attempt',d.fence,'allow'),/mismatch/);
  s.renew(d);s.decideApproval(approval,d.id,d.fence,'deny');s.decideApproval(approval,d.id,d.fence,'deny');
  assert.throws(()=>s.decideApproval(approval,d.id,d.fence,'allow'),/conflict/);
  assert.equal(s.status(run).state,'running');s.finish(d,'failed','provider confirmed tool denied');
});
test('recovery invalidates pending approval; future schema rejected without mutations',t=>{
  const file=setup(t);let s=new Orchestrator(file);s.submit('approval',plan());s.schedule(1);const d=s.claim();const a=s.requestApproval(d,'confirm');s.recoverExpired(Date.now()+120000);
  assert.throws(()=>s.decideApproval(a,d.id,d.fence,'allow'),/expired/);
  s.db.exec('UPDATE schema_version SET version=999');const before=s.db.prepare('SELECT count(*) AS n FROM journal').get().n;s.close();
  assert.throws(()=>new Orchestrator(file),/unsupported/);
  // Inspect without opening a kernel, which must refuse this version.
  const db=new DatabaseSync(file);assert.equal(db.prepare('SELECT version FROM schema_version').get().version,999);assert.equal(db.prepare('SELECT count(*) AS n FROM journal').get().n,before);db.close();
});

test('v1 upgrade preserves runs, task states and queued effects',t=>{
  const file=setup(t);let s=new Orchestrator(file);const run=s.submit('migration',plan());s.schedule(1);
  s.db.exec('DROP TABLE approvals; UPDATE schema_version SET version=1');s.close();
  s=new Orchestrator(file);t.after(()=>s.close());assert.equal(s.db.prepare('SELECT version FROM schema_version').get().version,5);
  assert.equal(s.submit('migration',plan()),run);const d=s.claim();assert.ok(d);assert.equal(s.requestApproval(d,'confirm migration').length>0,true);
});
test('tick renews leases while backend remains active',async t=>{
  const s=new Orchestrator(setup(t));t.after(()=>s.close());s.submit('heartbeat',{objective:'heartbeat',tasks:[{id:'a',backend:'fake',prompt:'a'}]});
  let release;const renewed=new Promise(r=>release=r);const original=s.renew.bind(s);let count=0;
  s.renew=(d,ms)=>{original(d,ms);count++;release();};
  await s.tick(1,{fake:async()=>{await renewed;return 'completed after renewal';}},AbortSignal.timeout(2000),{leaseMs:1000,heartbeatMs:10});
  assert.ok(count>=1);
});
