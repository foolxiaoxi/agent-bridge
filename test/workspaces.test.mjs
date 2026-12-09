import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Host,loadSettings} from '../src/host.mjs';
import {git} from '../src/workspaces.mjs';

async function fixture(t,runner,{dirty=false}={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'bridge-worktree-'))),root=join(home,'工程 with spaces');mkdirSync(root);
  await git(root,['init']);writeFileSync(join(root,'shared.txt'),'base\n');
  await git(root,['add','.']);await git(root,['commit','-m','Initial test fixture']);
  const base=await git(root,['rev-parse','HEAD']);
  if(dirty)writeFileSync(join(root,'dirty.txt'),'operator work');
  const settings=loadSettings({projects:{sample:root},database:join(home,'state','host.sqlite'),agents:{alpha:{protocol:'codex',command:['alpha']},beta:{protocol:'acp',command:['beta']},reviewer:{protocol:'claude'}},defaultAgent:'alpha',collaboration:{isolation:'worktree',maxParallel:2}},home);
  const host=new Host(settings,runner);t.after(()=>host.close());
  const messages=[];const send=async text=>{messages.push(text);};
  await host.message('owner','/new sample parallel',send);
  return {host,root,base,messages,send};
}
const plan={objective:'parallel implementation and integrated review',tasks:[{id:'a',backend:'alpha',prompt:'add a'},{id:'b',backend:'beta',prompt:'add b'},{id:'review',backend:'reviewer',prompt:'verify integrated files',dependsOn:['a','b']}]};

test('two isolated workers await independent mobile approvals then reviewer sees both code snapshots',{timeout:20000},async t=>{
  let both;const waiting=new Promise(r=>both=r);let host;const dirs=[];let reviewCwd;
  const execute=async(config,turn)=>{
    dirs.push(turn.cwd);
    const answer=await turn.ask('approval','write '+config.command[0]);
    assert.equal(answer,'allow');
    const file=config.command[0]==='alpha'?'a.txt':'b.txt';writeFileSync(join(turn.cwd,file),file);
    return 'implemented '+file;
  };
  const f=await fixture(t,{codex:execute,acp:execute,claude:async(_,turn)=>{
    reviewCwd=turn.cwd;assert.equal(readFileSync(join(turn.cwd,'a.txt'),'utf8'),'a.txt');assert.equal(readFileSync(join(turn.cwd,'b.txt'),'utf8'),'b.txt');return 'Both artifact files independently checked';
  }});host=f.host;
  const send=async text=>{f.messages.push(text);if(host.active?.pendingRequests?.size===2)both();};
  await host.message('owner','/plan '+JSON.stringify(plan),send);await host.message('owner','/run',send);
  await waiting;
  const requests=[...host.active.pendingRequests.values()];assert.equal(requests.length,2);assert.notEqual(requests[0].approval.attempt,requests[1].approval.attempt);
  await host.message('owner','/allow '+requests[1].id,send);assert.equal(host.active.pendingRequests.size,1);
  await host.message('owner','/allow '+requests[0].id,send);await host.active?.done;
  const run=host.runs.current(host.current('owner').id);assert.equal(host.kernel.status(run).state,'succeeded');
  assert.notEqual(dirs[0],dirs[1]);assert.ok(!dirs.includes(f.root));assert.ok(!dirs.includes(reviewCwd));
  assert.equal(await git(f.root,['rev-parse','HEAD']),f.base);assert.equal(await git(f.root,['status','--porcelain']),'');assert.equal(existsSync(join(f.root,'a.txt')),false);
  const artifacts=host.runs.workspaces.list(run);assert.equal(artifacts.length,3);assert.ok(artifacts.every(a=>a.commit_sha&&a.state==='ready'));
  await host.message('owner','/worktrees',send);assert.ok(f.messages.some(x=>x.includes(reviewCwd)));
});

test('dependency merge conflict fails review before model invocation and preserves worktree',{timeout:20000},async t=>{
  let reviews=0;
  const execute=async(config,turn)=>{writeFileSync(join(turn.cwd,'shared.txt'),config.command[0]+'\n');return 'changed same file';};
  const {host,root,base,send}=await fixture(t,{codex:execute,acp:execute,claude:async()=>{reviews++;return 'wrong';}});
  await host.message('owner','/plan '+JSON.stringify(plan),send);await host.message('owner','/run',send);await host.active?.done;
  const run=host.runs.current(host.current('owner').id);assert.equal(host.kernel.status(run).state,'failed');assert.equal(reviews,0);
  const review=host.runs.workspaces.list(run).find(w=>w.task==='review');assert.equal(review.state,'preparation_failed');assert.ok(await git(review.path,['diff','--name-only','--diff-filter=U']));
  assert.equal(await git(root,['rev-parse','HEAD']),base);assert.equal(readFileSync(join(root,'shared.txt'),'utf8'),'base\n');
});

test('dirty parent is rejected without stashing or calling agents',{timeout:20000},async t=>{
  let calls=0;const {host,root,send}=await fixture(t,{codex:async()=>{calls++;return 'unexpected';}},{dirty:true});
  await host.message('owner','/plan '+JSON.stringify({objective:'dirty',tasks:[plan.tasks[0]]}),send);await host.message('owner','/run',send);await host.active?.done;
  assert.equal(calls,0);assert.equal(readFileSync(join(root,'dirty.txt'),'utf8'),'operator work');
  assert.equal(host.kernel.status(host.runs.current(host.current('owner').id)).state,'pending');
});

test('configuration refuses shared-directory concurrency',()=>{
  const dir=mkdtempSync(join(tmpdir(),'bridge-config-'));
  assert.throws(()=>loadSettings({projects:{sample:'.'},agents:{a:{protocol:'codex',command:['mock']}},defaultAgent:'a',collaboration:{isolation:'shared',maxParallel:2}},dir),/shared/);
});

test('runtime-delegated child inherits captured parent code and updated reviewer dependency',{timeout:20000},async t=>{
 const {host,root,base,send}=await fixture(t,{
  codex:async(_,turn)=>{
   writeFileSync(join(turn.cwd,'parent.txt'),'parent code');
   turn.tools.call('bridge_mutate_graph',{requestId:'discover-child',add:[{id:'child',backend:'beta',prompt:'extend parent'}],update:[{id:'review',dependsOn:['child']}]});
   return 'parent delegated child';
  },
  acp:async(_,turn)=>{assert.equal(readFileSync(join(turn.cwd,'parent.txt'),'utf8'),'parent code');writeFileSync(join(turn.cwd,'child.txt'),'child code');return 'child finished';},
  claude:async(_,turn)=>{assert.equal(readFileSync(join(turn.cwd,'parent.txt'),'utf8'),'parent code');assert.equal(readFileSync(join(turn.cwd,'child.txt'),'utf8'),'child code');return 'reviewed combined code';}
 });
 const p={objective:'dynamic worktrees',tasks:[{id:'lead',backend:'alpha',prompt:'discover work'},{id:'review',backend:'reviewer',prompt:'review',dependsOn:['lead']}]};
 await host.message('owner','/plan '+JSON.stringify(p),send);await host.message('owner','/run',send);await host.active?.done;
 const run=host.runs.current(host.current('owner').id);assert.equal(host.kernel.status(run).state,'succeeded');assert.equal(host.runs.workspaces.list(run).length,3);assert.equal(await git(root,['rev-parse','HEAD']),base);assert.equal(existsSync(join(root,'parent.txt')),false);
});

test('waiting parent resumes in a fresh worktree with its checkpoint and child code',{timeout:25000},async t=>{
 let phase=0;const calls=[];const f=await fixture(t,{codex:async(_,turn)=>{
  calls.push('parent');if(phase++===0){writeFileSync(join(turn.cwd,'parent.txt'),'checkpoint code');turn.tools.call('bridge_delegate_task',{requestId:'child',task:{id:'child',backend:'beta',prompt:'extend parent'}});turn.tools.call('bridge_wait_tasks',{requestId:'wait',tasks:['child']});return 'checkpoint summary';}
  assert.equal(readFileSync(join(turn.cwd,'parent.txt'),'utf8'),'checkpoint code');assert.equal(readFileSync(join(turn.cwd,'child.txt'),'utf8'),'child code');assert.match(turn.prompt,/child finished/);writeFileSync(join(turn.cwd,'final.txt'),'resumed');return 'parent finished';
 },acp:async(_,turn)=>{calls.push('child');assert.equal(readFileSync(join(turn.cwd,'parent.txt'),'utf8'),'checkpoint code');writeFileSync(join(turn.cwd,'child.txt'),'child code');return 'child finished';},claude:async(_,turn)=>{calls.push('review');assert.equal(readFileSync(join(turn.cwd,'final.txt'),'utf8'),'resumed');return 'verified';}});
 await f.host.message('owner','/plan '+JSON.stringify({objective:'wait worktrees',tasks:[{id:'lead',backend:'alpha',prompt:'lead'},{id:'review',backend:'reviewer',prompt:'review',dependsOn:['lead']}]}),f.send);await f.host.message('owner','/run',f.send);await f.host.active?.done;
 assert.deepEqual(calls,['parent','child','parent','review']);const run=f.host.runs.current(f.host.current('owner').id);assert.equal(f.host.kernel.status(run).state,'succeeded');assert.equal(await git(f.root,['rev-parse','HEAD']),f.base);
});
