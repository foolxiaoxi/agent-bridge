import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, isAbsolute, resolve } from 'node:path';
import { TaskFailure } from './execution-errors.mjs';

const exec = promisify(execFile);
const attribution = '\n\nCo-Authored-By: Claude Opus 5 <noreply@anthropic.com>';
// Git is invoked with argv, never shell interpolation. Do not inherit caller GIT_DIR/index overrides.
export async function git(cwd, args, signal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_TERMINAL_PROMPT:'0', GIT_AUTHOR_NAME:'Agent Bridge', GIT_AUTHOR_EMAIL:'agent-bridge@localhost', GIT_COMMITTER_NAME:'Agent Bridge', GIT_COMMITTER_EMAIL:'agent-bridge@localhost' });
  const {stdout} = await exec('git',args,{cwd,env,signal,windowsHide:true,timeout:120000,maxBuffer:8*1024*1024});
  return stdout.trim();
}
const within = (root,path) => { const r=relative(root,path);return r===''||(!r.startsWith('..')&&!isAbsolute(r)); };

// Worktrees are code isolation, NOT a sandbox: providers must enforce their own filesystem permissions.
export class Workspaces {
  constructor(host) {
    this.host=host;this.db=host.db;
    this.home=resolve(dirname(host.settings.database),'worktrees');
    this.db.exec(`CREATE TABLE IF NOT EXISTS worktree_runs(run TEXT PRIMARY KEY,root TEXT NOT NULL,base TEXT NOT NULL,capacity INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS worktree_attempts(attempt TEXT PRIMARY KEY,run TEXT NOT NULL,task TEXT NOT NULL,path TEXT NOT NULL,branch TEXT NOT NULL,state TEXT NOT NULL,commit_sha TEXT);`);
  }
  async begin(run,task,capacity,signal) {
    const saved=this.db.prepare('SELECT * FROM worktree_runs WHERE run=?').get(run);
    if(saved){if(saved.root!==task.root)throw new TaskFailure('Run 的 Git 项目已改变');return saved;}
    try {
      const root=realpathSync(await git(task.root,['rev-parse','--show-toplevel'],signal));
      if(root!==realpathSync(task.root))throw new Error('worktree 模式要求项目目录就是 Git 根目录');
      mkdirSync(this.home,{recursive:true,mode:0o700});
      const home=realpathSync(this.home);
      if(within(root,home))throw new Error('worktree 存储必须在项目目录外，请调整 database 路径');
      if(await git(root,['status','--porcelain','--untracked-files=normal'],signal))throw new Error('主工作区有未提交改动；请自行保存后重试，Host 不自动 stash');
      const base=await git(root,['rev-parse','--verify','HEAD'],signal);
      // Reject hidden tracked changes (assume-unchanged / skip-worktree) that status can omit.
      const hidden=await git(root,['ls-files','-v'],signal);
      if(hidden.split('\n').some(line=>/^[a-zS] /.test(line)))throw new Error('存在隐藏索引标记，无法证明主工作区干净');
      this.db.prepare('INSERT INTO worktree_runs VALUES(?,?,?,?)').run(run,root,base,capacity);
      return {run,root,base,capacity};
    }catch(error){throw new TaskFailure(`隔离工作区准备失败：${error.message}`);}
  }
  async prepare(session,d,signal) {
    const path=join(this.home,session.run,d.id),branch=`bridge/${session.run}/${d.id}`;
    if(this.db.prepare('SELECT 1 FROM worktree_attempts WHERE attempt=?').get(d.id))throw new TaskFailure('执行工作区已存在，需核对，不能覆盖或重复准备');
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    this.db.prepare("INSERT INTO worktree_attempts VALUES(?,?,?,?,?,'preparing',NULL)").run(d.id,d.run,d.task,path,branch);
    try {
      await git(session.root,['worktree','add','-b',branch,path,session.base],signal);
      const deps=this.host.kernel.db.prepare('SELECT dependency FROM deps WHERE run=? AND task=? ORDER BY dependency').all(d.run,d.task);
      for(const {dependency} of deps) {
        const artifact=this.db.prepare("SELECT * FROM worktree_attempts WHERE run=? AND task=? AND state='ready' ORDER BY rowid DESC LIMIT 1").get(d.run,dependency) ?? this.db.prepare("SELECT * FROM worktree_attempts WHERE attempt=? AND state='ready'").get(this.host.kernel.db.prepare("SELECT w.attempt FROM task_waits w JOIN attempts a ON a.id=w.attempt WHERE a.run=? AND w.checkpoint=? AND w.state='suspended'").get(d.run,dependency)?.attempt ?? '');
        if(!artifact?.commit_sha)throw new Error(`依赖 ${dependency} 没有已确认代码快照；仅核对文字结果不足以集成`);
        await this.verify(artifact,session,signal);
        // Merge only immutable commits captured by this Host. Conflict preserves the worktree for inspection.
        await git(path,['merge','--no-ff','--no-edit','-m',`Integrate dependency ${dependency}${attribution}`,artifact.commit_sha],signal);
      }
      this.db.prepare("UPDATE worktree_attempts SET state='executing' WHERE attempt=?").run(d.id);
      return path;
    }catch(error){this.db.prepare("UPDATE worktree_attempts SET state='preparation_failed' WHERE attempt=?").run(d.id);throw new TaskFailure(`工作区 ${path} 准备/依赖合并失败（保留现场）：${error.message}`);}
  }
  async verify(record,session,signal) {
    if(realpathSync(record.path)!==resolve(this.home,session.run,record.attempt))throw new Error('工作区路径身份改变');
    const common=realpathSync(await git(record.path,['rev-parse','--path-format=absolute','--git-common-dir'],signal));
    const rootCommon=realpathSync(await git(session.root,['rev-parse','--path-format=absolute','--git-common-dir'],signal));
    if(common!==rootCommon)throw new Error('工作区 Git 仓库身份改变');
    if(await git(record.path,['symbolic-ref','--short','HEAD'],signal)!==record.branch)throw new Error('worker 切换了受管分支，需人工核对');
  }
  async capture(session,d,signal) {
    const record=this.db.prepare('SELECT * FROM worktree_attempts WHERE attempt=?').get(d.id);
    await this.verify(record,session,signal);
    await git(record.path,['merge-base','--is-ancestor',session.base,'HEAD'],signal);
    // Refuse likely secrets instead of silently committing them. This is a heuristic, not a secret scanner.
    const tracked=await git(record.path,['diff','--name-only',session.base,'-z'],signal);
    const untracked=await git(record.path,['ls-files','--others','--exclude-standard','-z'],signal);
    const files=(tracked+'\0'+untracked).split('\0').filter(Boolean);
    if(files.some(p=>/(^|\/)(\.env(?:\..*)?|credentials\.json|id_rsa|id_ed25519)$|\.(pem|key|p12|pfx)$/i.test(p)))throw new Error('快照包含疑似凭据路径，请人工核对工作区；不会自动提交');
    await git(record.path,['add','--all'],signal);
    const tree=await git(record.path,['write-tree'],signal);
    const head=await git(record.path,['rev-parse','HEAD'],signal);
    const oldTree=await git(record.path,['rev-parse','HEAD^{tree}'],signal);
    let commit=head;
    if(tree!==oldTree){
      // Hidden code snapshot: immutable Git object; no git commit hooks, branch push, or parent checkout writes.
      commit=await git(record.path,['commit-tree',tree,'-p',head,'-m',`Task snapshot ${d.task}${attribution}`],signal);
      await git(record.path,['update-ref','HEAD',commit,head],signal);
    }
    this.db.prepare("UPDATE worktree_attempts SET state='ready',commit_sha=? WHERE attempt=?").run(commit,d.id);
    return {path:record.path,branch:record.branch,commit};
  }
  list(run){return this.db.prepare('SELECT * FROM worktree_attempts WHERE run=? ORDER BY rowid').all(run);}
}
