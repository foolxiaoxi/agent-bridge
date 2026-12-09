// Durable cooperative yield: the native turn ends before the worker slot is released.
export function requestWait(k,d,args){
 if(!args||Array.isArray(args)||Object.keys(args).some(x=>!['requestId','tasks'].includes(x))||typeof args.requestId!=='string'||!args.requestId||args.requestId.length>100||!Array.isArray(args.tasks)||!args.tasks.length||args.tasks.length>16||args.tasks.some(x=>typeof x!=='string')||new Set(args.tasks).size!==args.tasks.length)throw new Error('invalid wait request');
 return k.atomic(()=>{
  if(!k.db.prepare("SELECT 1 FROM attempts WHERE id=? AND run=? AND task=? AND fence=? AND state='running' AND deadline>?").get(d.id,d.run,d.task,d.fence,Date.now()))throw new Error('stale wait caller');
  const prior=k.db.prepare('SELECT * FROM task_waits WHERE attempt=?').get(d.id),body=JSON.stringify(args);
  if(prior){if(prior.body!==body)throw new Error('wait request conflict');return {waitingFor:args.tasks,endTurn:true};}
  graph(k,d,args.tasks);
  k.db.prepare("INSERT INTO task_waits VALUES(?,?,?,'requested')").run(d.id,body,'checkpoint_'+d.id.replaceAll('-',''));
  k.event(d.run,d.task,'task.wait_requested',body);
  return {waitingFor:args.tasks,endTurn:true,instruction:'End this turn with a checkpoint summary; Host resumes this logical task after child success.'};
 });
}
function graph(k,d,ids){
 const rows=k.tasks(d.run),all=new Map(rows.map(t=>[t.id,{...t,deps:k.db.prepare('SELECT dependency FROM deps WHERE run=? AND task=?').all(d.run,t.id).map(x=>x.dependency)}]));
 if(rows.length>=64)throw new Error('checkpoint task budget exhausted');
 const checkpoint='checkpoint_'+d.id.replaceAll('-',''),ancestors=new Set();
 const collect=id=>{if(id===d.task)return;if(ancestors.has(id))return;const t=all.get(id);if(!t)throw new Error('wait task missing');ancestors.add(id);t.deps.forEach(collect);};
 for(const id of ids){if(id===d.task)throw new Error('cannot wait for self');collect(id);}
 if(all.has(checkpoint))throw new Error('checkpoint exists');all.set(checkpoint,{deps:[]});
 for(const id of ancestors){const t=all.get(id);if(t.deps.includes(d.task)){if(t.state!=='pending')throw new Error('wait dependency not pending');t.deps=t.deps.map(x=>x===d.task?checkpoint:x);}}
 const parent=all.get(d.task);parent.deps=[...new Set([...parent.deps,checkpoint,...ids])];
 const seen=new Map();const visit=id=>{if(seen.get(id)===1)throw new Error('cyclic wait');if(seen.get(id)===2)return;seen.set(id,1);all.get(id).deps.forEach(visit);seen.set(id,2);};for(const id of all.keys())visit(id);
 return {all,ancestors,checkpoint};
}
export function suspendTask(k,d,result){return k.atomic(()=>{
 const w=k.db.prepare("SELECT * FROM task_waits WHERE attempt=? AND state='requested'").get(d.id);if(!w)return false;
 if(!k.db.prepare("SELECT 1 FROM attempts WHERE id=? AND fence=? AND state='running' AND deadline>?").get(d.id,d.fence,Date.now()))throw new Error('stale suspension');
 const {tasks}=JSON.parse(w.body),g=graph(k,d,tasks);
 k.db.prepare("INSERT INTO tasks(run,id,backend,prompt,state,result) SELECT run,?,backend,'Parent checkpoint','succeeded',? FROM tasks WHERE run=? AND id=?").run(g.checkpoint,result,d.run,d.task);
 for(const id of [...g.ancestors,d.task]){k.db.prepare('DELETE FROM deps WHERE run=? AND task=?').run(d.run,id);for(const dep of g.all.get(id).deps)k.db.prepare('INSERT INTO deps VALUES(?,?,?)').run(d.run,id,dep);}
 k.db.prepare("UPDATE attempts SET state='suspended',deadline=0 WHERE id=?").run(d.id);
 k.db.prepare("UPDATE outbox SET state='done' WHERE attempt=?").run(d.id);
 k.db.prepare("UPDATE tasks SET state='pending',result=? WHERE run=? AND id=?").run(result,d.run,d.task);
 k.db.prepare("UPDATE task_waits SET state='suspended' WHERE attempt=?").run(d.id);
 k.event(d.run,d.task,'task.suspended',JSON.stringify({checkpoint:g.checkpoint,tasks}));k.propagateBlocked();return true;
});}
