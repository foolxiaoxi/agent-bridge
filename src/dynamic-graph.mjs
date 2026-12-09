// Durable graph mutations. Existing execution history is immutable; removal is a tombstone.
export function mutateGraph(kernel, caller, key, patch, backends) {
  if(typeof key!=='string'||!key||key.length>100)throw new Error('requestId required (max 100)');
  if(!patch||typeof patch!=='object'||Array.isArray(patch)||Object.keys(patch).some(k=>!['add','update','remove'].includes(k)))throw new Error('invalid mutation');
  const {add=[],update=[],remove=[]}=patch;
  if(![add,update,remove].every(Array.isArray)||add.length+update.length+remove.length<1||add.length+update.length+remove.length>16)throw new Error('mutation size must be 1..16');
  const body=JSON.stringify(patch);
  return kernel.atomic(()=>{
    const active=kernel.db.prepare("SELECT * FROM attempts WHERE id=? AND run=? AND task=? AND fence=? AND state='running' AND deadline>?").get(caller.id,caller.run,caller.task,caller.fence,Date.now());
    if(!active)throw new Error('caller is stale or not executing');
    if(kernel.db.prepare('SELECT 1 FROM task_waits WHERE attempt=?').get(caller.id))throw new Error('wait requested: graph frozen for caller');
    const prior=kernel.db.prepare('SELECT * FROM graph_receipts WHERE attempt=? AND request=?').get(caller.id,key);
    if(prior){if(prior.body!==body)throw new Error('requestId conflict');return JSON.parse(prior.result);}
    if(kernel.db.prepare('SELECT count(*) AS n FROM graph_receipts WHERE run=?').get(caller.run).n>=64)throw new Error('Run mutation budget exhausted');
    const existing=kernel.tasks(caller.run),all=new Map(existing.map(t=>[t.id,{...t,dependsOn:kernel.db.prepare('SELECT dependency FROM deps WHERE run=? AND task=?').all(caller.run,t.id).map(d=>d.dependency)}]));
    const touched=new Set();const touch=id=>{if(touched.has(id))throw new Error('duplicate mutation target');touched.add(id);};
    for(const t of add){
      if(!t||Object.keys(t).some(k=>!['id','backend','prompt','dependsOn'].includes(k))||typeof t.id!=='string'||!/^[a-z][a-z0-9_-]{0,47}$/.test(t.id)||all.has(t.id)||!backends.has(t.backend)||typeof t.prompt!=='string'||!t.prompt.trim()||t.prompt.length>8000)throw new Error('invalid new task');
      touch(t.id);all.set(t.id,{...t,state:'pending',dependsOn:t.dependsOn??[caller.task]});
    }
    if(all.size>64)throw new Error('Run task budget exhausted');
    for(const t of update){
      if(!t||Object.keys(t).some(k=>!['id','backend','prompt','dependsOn'].includes(k)))throw new Error('invalid task update');
      const old=all.get(t.id);if(!old||old.state!=='pending')throw new Error('only pending tasks can be updated');touch(t.id);
      const next={...old,...t};if(!backends.has(next.backend)||typeof next.prompt!=='string'||!next.prompt.trim()||next.prompt.length>8000)throw new Error('invalid updated task');all.set(t.id,next);
    }
    for(const id of remove){const t=all.get(id);if(!t||t.state!=='pending')throw new Error('only pending tasks can be removed');touch(id);all.set(id,{...t,state:'cancelled'});}
    const visited=new Map();const visit=id=>{const t=all.get(id);if(!t)throw new Error('missing dependency');if(visited.get(id)===1)throw new Error('cyclic dependency');if(visited.get(id)===2)return;visited.set(id,1);if(!Array.isArray(t.dependsOn)||t.dependsOn.some(d=>typeof d!=='string')||new Set(t.dependsOn).size!==t.dependsOn.length)throw new Error('invalid dependencies');t.dependsOn.forEach(visit);visited.set(id,2);};for(const id of all.keys())visit(id);
    for(const t of add){const n=all.get(t.id);kernel.db.prepare("INSERT INTO tasks(run,id,backend,prompt,state) VALUES(?,?,?,?,'pending')").run(caller.run,n.id,n.backend,n.prompt);}
    for(const t of update){const n=all.get(t.id);kernel.db.prepare('UPDATE tasks SET backend=?,prompt=? WHERE run=? AND id=?').run(n.backend,n.prompt,caller.run,n.id);}
    for(const t of [...add,...update]){kernel.db.prepare('DELETE FROM deps WHERE run=? AND task=?').run(caller.run,t.id);for(const dep of all.get(t.id).dependsOn)kernel.db.prepare('INSERT INTO deps VALUES(?,?,?)').run(caller.run,t.id,dep);}
    for(const id of remove)kernel.db.prepare("UPDATE tasks SET state='cancelled',result='Removed by executing agent' WHERE run=? AND id=?").run(caller.run,id);
    kernel.propagateBlocked();
    const result={added:add.map(t=>t.id),updated:update.map(t=>t.id),removed:remove};
    kernel.event(caller.run,caller.task,'graph.mutated',JSON.stringify({attempt:caller.id,requestId:key,patch}));
    kernel.db.prepare('INSERT INTO graph_receipts VALUES(?,?,?,?,?)').run(caller.run,caller.id,key,body,JSON.stringify(result));return result;
  });
}
