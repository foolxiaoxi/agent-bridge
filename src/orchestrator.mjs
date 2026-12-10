import { suspendTask } from './task-waits.mjs';
import { TaskFailure } from './execution-errors.mjs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

// Independent orchestration store: never opens or migrates the legacy Host database.
export class Orchestrator {
  constructor(path) {
    if (!isAbsolute(path)) throw new Error('absolute orchestration database path required');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    const hasVersion=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'").get();
    if(hasVersion){const versions=this.db.prepare('SELECT version FROM schema_version').all();if(versions.length!==1||![1,2,3,4,5].includes(versions[0].version)){this.db.close();throw new Error('unsupported kernel schema');}}
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS schema_version(version INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY, body TEXT NOT NULL, run TEXT NOT NULL REFERENCES runs(id));
      CREATE TABLE IF NOT EXISTS tasks(run TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, backend TEXT NOT NULL, prompt TEXT NOT NULL, state TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', PRIMARY KEY(run,id));
      CREATE TABLE IF NOT EXISTS deps(run TEXT NOT NULL,task TEXT NOT NULL,dependency TEXT NOT NULL,FOREIGN KEY(run,task) REFERENCES tasks(run,id),FOREIGN KEY(run,dependency) REFERENCES tasks(run,id));
      CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,run TEXT NOT NULL,task TEXT NOT NULL,fence INTEGER NOT NULL,state TEXT NOT NULL,deadline INTEGER NOT NULL,FOREIGN KEY(run,task) REFERENCES tasks(run,id));
      CREATE TABLE IF NOT EXISTS outbox(attempt TEXT PRIMARY KEY REFERENCES attempts(id),state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY,run TEXT NOT NULL,task TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL);`);
    this.atomic(()=>{
      this.db.exec("CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,attempt TEXT NOT NULL REFERENCES attempts(id),fence INTEGER NOT NULL,request TEXT NOT NULL,state TEXT NOT NULL,decision TEXT,expires INTEGER NOT NULL)");
      this.db.exec('CREATE TABLE IF NOT EXISTS graph_receipts(run TEXT NOT NULL,attempt TEXT NOT NULL,request TEXT NOT NULL,body TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(attempt,request)); CREATE TABLE IF NOT EXISTS task_waits(attempt TEXT PRIMARY KEY REFERENCES attempts(id),body TEXT NOT NULL,checkpoint TEXT NOT NULL,state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS agent_messages(id TEXT PRIMARY KEY,run TEXT NOT NULL,sender TEXT NOT NULL,recipient TEXT NOT NULL,attempt TEXT NOT NULL REFERENCES attempts(id),request TEXT NOT NULL,body TEXT NOT NULL,text TEXT NOT NULL,reply_to TEXT,created INTEGER NOT NULL,acknowledged INTEGER NOT NULL DEFAULT 0,UNIQUE(attempt,request),FOREIGN KEY(run,sender) REFERENCES tasks(run,id),FOREIGN KEY(run,recipient) REFERENCES tasks(run,id)); CREATE INDEX IF NOT EXISTS message_inbox ON agent_messages(run,recipient); DELETE FROM schema_version; INSERT INTO schema_version VALUES(5)');
    });
  }
  close() { this.db.close(); }
  atomic(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const result = fn(); this.db.exec('COMMIT'); return result; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  event(run, task, kind, body) { this.db.prepare('INSERT INTO journal(run,task,kind,body) VALUES(?,?,?,?)').run(run, task, kind, body); }
  submit(key, plan) {
    if (typeof key !== 'string' || !key || typeof plan?.objective !== 'string' || !plan.objective.trim() || !Array.isArray(plan.tasks) || !plan.tasks.length) throw new Error('key, objective and tasks required');
    const tasks = new Map();
    for (const t of plan.tasks) { if (typeof t.id !== 'string' || !t.id || typeof t.prompt !== 'string' || !t.prompt.trim() || typeof t.backend !== 'string' || !t.backend || tasks.has(t.id) || (t.dependsOn !== undefined && !Array.isArray(t.dependsOn))) throw new Error('invalid task'); tasks.set(t.id, t); }
    const seen = new Map(); const visit = id => { if (!tasks.has(id)) throw new Error('missing dependency'); if (seen.get(id) === 1) throw new Error('cyclic dependency'); if (seen.get(id) === 2) return; seen.set(id, 1); const deps = tasks.get(id).dependsOn ?? []; if (new Set(deps).size !== deps.length) throw new Error('duplicate dependency'); deps.forEach(visit); seen.set(id, 2); }; tasks.forEach((_, id) => visit(id));
    const body = JSON.stringify(plan);
    return this.atomic(() => { const prior = this.db.prepare('SELECT * FROM receipts WHERE key=?').get(key); if (prior) { if (prior.body !== body) throw new Error('idempotency conflict'); return prior.run; } const run = randomUUID(); this.db.prepare('INSERT INTO runs VALUES(?,?)').run(run, body); for (const t of tasks.values()) this.db.prepare("INSERT INTO tasks(run,id,backend,prompt,state) VALUES(?,?,?,?,'pending')").run(run, t.id, t.backend, t.prompt); for (const t of tasks.values()) for (const d of t.dependsOn ?? []) this.db.prepare('INSERT INTO deps VALUES(?,?,?)').run(run,t.id,d); this.db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(key,body,run); this.event(run,'','run.created',body); return run; });
  }
  schedule(capacity,run=null) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('positive capacity required');
    return this.atomic(() => { this.propagateBlocked(); const active = this.db.prepare("SELECT count(*) AS n FROM tasks WHERE state IN ('starting','running','waiting_approval','outcome_unknown')").get().n; const slots = Math.max(0,capacity-active); const rows = this.db.prepare("SELECT t.* FROM tasks t WHERE t.state='pending' AND (? IS NULL OR t.run=?) AND NOT EXISTS(SELECT 1 FROM deps d JOIN tasks p ON p.run=d.run AND p.id=d.dependency WHERE d.run=t.run AND d.task=t.id AND p.state!='succeeded') ORDER BY t.run,t.id LIMIT ?").all(run,run,slots); for (const t of rows) { const id=randomUUID(); this.db.prepare("INSERT INTO attempts VALUES(?,?,?,0,'queued',0)").run(id,t.run,t.id); this.db.prepare("INSERT INTO outbox VALUES(?,'pending')").run(id); this.db.prepare("UPDATE tasks SET state='starting' WHERE run=? AND id=?").run(t.run,t.id); this.event(t.run,t.id,'attempt.queued',id); } return rows.length; });
  }
  claim(leaseMs=60_000,run=null) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs<1) throw new Error('positive lease required');
    return this.atomic(() => { const d=this.db.prepare("SELECT a.*,t.backend,t.prompt FROM outbox o JOIN attempts a ON a.id=o.attempt JOIN tasks t ON t.run=a.run AND t.id=a.task WHERE o.state='pending' AND (? IS NULL OR a.run=?) ORDER BY a.id LIMIT 1").get(run,run); if (!d) return null; d.fence++; this.db.prepare("UPDATE attempts SET state='running',fence=?,deadline=? WHERE id=?").run(d.fence,Date.now()+leaseMs,d.id); this.db.prepare("UPDATE outbox SET state='claimed' WHERE attempt=?").run(d.id); this.db.prepare("UPDATE tasks SET state='running' WHERE run=? AND id=?").run(d.run,d.task); this.event(d.run,d.task,'attempt.claimed',d.id); return d; });
  }
  finish(d,state,result) {
    if (!['succeeded','failed'].includes(state) || typeof result!=='string') throw new Error('invalid result');
    return this.atomic(() => { const a=this.db.prepare('SELECT a.*,t.result FROM attempts a JOIN tasks t ON t.run=a.run AND t.id=a.task WHERE a.id=? AND a.run=? AND a.task=?').get(d.id,d.run,d.task); if (!a || a.fence!==d.fence) throw new Error('stale attempt'); if(a.state===state && a.result===result)return; if(a.state!=='running')throw new Error('attempt is not running'); if(a.deadline<=Date.now())throw new Error('attempt lease expired'); this.db.prepare('UPDATE attempts SET state=?,deadline=0 WHERE id=?').run(state,d.id); this.db.prepare('UPDATE tasks SET state=?,result=? WHERE run=? AND id=?').run(state,result,d.run,d.task); this.db.prepare("UPDATE outbox SET state='done' WHERE attempt=?").run(d.id); this.event(d.run,d.task,'attempt.'+state,result); this.propagateBlocked(); });
  }
  recoverExpired(now=Date.now()) {
    return this.atomic(() => { const rows=this.db.prepare("SELECT * FROM attempts WHERE state IN ('running','waiting_approval') AND deadline<=?").all(now); for(const a of rows){ this.db.prepare("UPDATE attempts SET state='outcome_unknown',fence=fence+1 WHERE id=?").run(a.id); this.db.prepare("UPDATE tasks SET state='outcome_unknown' WHERE run=? AND id=?").run(a.run,a.task); this.db.prepare("UPDATE outbox SET state='uncertain' WHERE attempt=?").run(a.id); this.db.prepare("UPDATE approvals SET state='expired' WHERE attempt=? AND state='pending'").run(a.id); this.event(a.run,a.task,'attempt.outcome_unknown',a.id); }return rows.length; });
  }

  // Called only inside an existing transaction; blocked tasks never execute.
  propagateBlocked() {
    let changed;
    do {
      const rows=this.db.prepare("SELECT t.run,t.id FROM tasks t WHERE t.state='pending' AND EXISTS(SELECT 1 FROM deps d JOIN tasks p ON p.run=d.run AND p.id=d.dependency WHERE d.run=t.run AND d.task=t.id AND p.state IN ('failed','blocked','cancelled'))").all();
      changed=rows.length;
      for(const t of rows){this.db.prepare("UPDATE tasks SET state='blocked',result='dependency failed' WHERE run=? AND id=?").run(t.run,t.id);this.event(t.run,t.id,'task.blocked','dependency failed');}
    } while(changed);
  }
  renew(d,leaseMs=60_000) {
    if(!Number.isSafeInteger(leaseMs)||leaseMs<1)throw new Error('positive lease required');
    const now=Date.now();
    const updated=this.db.prepare("UPDATE attempts SET deadline=? WHERE id=? AND run=? AND task=? AND fence=? AND state IN ('running','waiting_approval') AND deadline>?").run(now+leaseMs,d.id,d.run,d.task,d.fence,now);
    if(updated.changes!==1)throw new Error('stale or expired lease');
  }
  // Trusted control-plane API, not a tool to expose directly to an untrusted model.
  // Reconciliation records observed evidence; it never repeats the external operation.
  reconcile(id,fence,state,evidence) {
    if(!['succeeded','failed'].includes(state)||typeof evidence!=='string'||!evidence.trim())throw new Error('terminal state and reconciliation evidence required');
    return this.atomic(()=>{
      const a=this.db.prepare('SELECT * FROM attempts WHERE id=?').get(id);
      if(!a||a.fence!==fence||a.state!=='outcome_unknown')throw new Error('stale reconciliation');
      this.db.prepare('UPDATE attempts SET state=?,deadline=0 WHERE id=?').run(state,id);
      this.db.prepare('UPDATE tasks SET state=?,result=? WHERE run=? AND id=?').run(state,evidence,a.run,a.task);
      this.db.prepare("UPDATE outbox SET state='done' WHERE attempt=?").run(id);
      this.event(a.run,a.task,'attempt.reconciled',JSON.stringify({state,evidence,fence}));
      this.propagateBlocked();
    });
  }

  requestApproval(d,request,ttlMs=300000){
    if(typeof request!=='string'||!request.trim()||!Number.isSafeInteger(ttlMs)||ttlMs<1)throw new Error('approval request and positive TTL required');
    return this.atomic(()=>{
      const a=this.db.prepare('SELECT * FROM attempts WHERE id=? AND run=? AND task=?').get(d.id,d.run,d.task);
      if(!a||a.fence!==d.fence||a.state!=='running'||a.deadline<=Date.now())throw new Error('stale approval attempt');
      const id=randomUUID();this.db.prepare("INSERT INTO approvals VALUES(?,?,?,?,'pending',NULL,?)").run(id,a.id,a.fence,request,Date.now()+ttlMs);
      this.db.prepare("UPDATE attempts SET state='waiting_approval' WHERE id=?").run(a.id);
      this.db.prepare("UPDATE tasks SET state='waiting_approval' WHERE run=? AND id=?").run(a.run,a.task);
      this.event(a.run,a.task,'approval.requested',JSON.stringify({id,request}));return id;
    });
  }
  // Decision receipt only: adapter must apply it and report execution outcome separately.
  decideApproval(id,attempt,fence,decision){
    if(!['allow','deny'].includes(decision))throw new Error('invalid approval decision');
    return this.atomic(()=>{
      const p=this.db.prepare('SELECT * FROM approvals WHERE id=? AND attempt=? AND fence=?').get(id,attempt,fence);
      if(!p)throw new Error('approval identity mismatch');
      if(p.state==='decided'){if(p.decision===decision)return;throw new Error('approval decision conflict');}
      const a=this.db.prepare('SELECT * FROM attempts WHERE id=?').get(attempt);
      if(p.state!=='pending'||p.expires<=Date.now()||!a||a.fence!==fence||a.state!=='waiting_approval'||a.deadline<=Date.now())throw new Error('approval expired or stale');
      this.db.prepare("UPDATE approvals SET state='decided',decision=? WHERE id=?").run(decision,id);
      this.db.prepare("UPDATE attempts SET state='running' WHERE id=?").run(attempt);
      this.db.prepare("UPDATE tasks SET state='running' WHERE run=? AND id=?").run(a.run,a.task);
      this.event(a.run,a.task,'approval.decided',JSON.stringify({id,decision}));
    });
  }

  abandonApproval(id,attempt,fence) {
    this.atomic(()=>{
      const a=this.db.prepare("SELECT * FROM attempts WHERE id=? AND fence=? AND state='waiting_approval'").get(attempt,fence);
      if(!a)return;
      const changed=this.db.prepare("UPDATE approvals SET state='expired' WHERE id=? AND attempt=? AND fence=? AND state='pending'").run(id,attempt,fence);
      if(!changed.changes)return;
      this.db.prepare("UPDATE attempts SET state='running' WHERE id=?").run(attempt);
      this.db.prepare("UPDATE tasks SET state='running' WHERE run=? AND id=?").run(a.run,a.task);
      this.event(a.run,a.task,'approval.expired',id);
    });
  }
  status(run) {
    if(!this.db.prepare('SELECT 1 FROM runs WHERE id=?').get(run))throw new Error('run not found');
    const tasks=this.tasks(run),counts={};for(const t of tasks)counts[t.state]=(counts[t.state]??0)+1;
    const state=counts.outcome_unknown?'needs_reconciliation':counts.waiting_approval?'waiting_approval':counts.running||counts.starting?'running':counts.pending?'pending':counts.failed||counts.blocked?'failed':counts.cancelled?'cancelled':'succeeded';
    return {run,state,counts};
  }

  tasks(run) { return this.db.prepare('SELECT * FROM tasks WHERE run=? ORDER BY id').all(run); }
  async tick(capacity,backends,signal,{leaseMs=60_000,heartbeatMs=20_000,run=null}={}) {
    if(!Number.isSafeInteger(leaseMs)||!Number.isSafeInteger(heartbeatMs)||heartbeatMs<1||heartbeatMs>=leaseMs)throw new Error('heartbeat must be shorter than lease');
    signal?.throwIfAborted();
    this.schedule(capacity,run);
    const work=[];
    for(let i=0;i<capacity;i++){
      if(signal?.aborted)break;
      const d=this.claim(leaseMs,run);if(!d)break;
      work.push((async()=>{
        const backend=backends[d.backend];if(!backend){this.finish(d,'failed','backend unavailable');return;}
        const controller=new AbortController();
        const executionSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
        let heartbeatError;
        const timer=setInterval(()=>{try{this.renew(d,leaseMs);}catch(e){heartbeatError=e;controller.abort(e);}},heartbeatMs);
        try{
          const output=await backend(d,executionSignal);
          if(heartbeatError)throw heartbeatError;
          executionSignal.throwIfAborted();
          if(!suspendTask(this,d,output))this.finish(d,'succeeded',output);
        }catch(error){
          if(error instanceof TaskFailure && !executionSignal.aborted && !heartbeatError) this.finish(d,'failed',error.message);
          else throw error;
        }finally{clearInterval(timer);}
      })());
    }
    const results=await Promise.allSettled(work);const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);
    if(errors.length)throw new AggregateError(errors,'execution outcome requires reconciliation');
  }
}
