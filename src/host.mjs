import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Orchestrator } from './orchestrator.mjs';
import { RunService } from './run-service.mjs';
import { runners } from './agents.mjs';
import { assignedProject, readConversation, scanHistory } from './catalog.mjs';

export function loadSettings(raw, directory) {
  const projects = new Map(Object.entries(raw.projects ?? {}).map(([name, file]) => {
    const root = realpathSync(resolve(directory, file));
    if (!statSync(root).isDirectory()) throw new Error(`项目 ${name} 需要配置目录`);
    return [name, root];
  }));
  const agents = new Map(Object.entries(raw.agents ?? {}));
  for (const [name, config] of agents) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || !Object.hasOwn(runners, config.protocol)) throw new Error(`代理配置无效: ${name}`);
    if ((config.protocol !== 'claude' || config.command !== undefined) &&
        (!Array.isArray(config.command) || !config.command.length || config.command.some(arg => typeof arg !== 'string' || !arg))) throw new Error(`需要配置 ${name} 的命令数组`);
    if (config.protocol === 'claude' && config.command?.length > 1) throw new Error(`Claude 只接受可执行文件路径: ${name}`);
  }
  if (!projects.size || !agents.has(raw.defaultAgent)) throw new Error('至少配置一个项目和有效的默认代理');
  if (raw.plannerAgent !== undefined && !agents.has(raw.plannerAgent)) throw new Error('plannerAgent 必须为已配置代理');
  const collaboration = { isolation: 'shared', maxParallel: 1, ...raw.collaboration };
  if (!['shared','worktree'].includes(collaboration.isolation) || !Number.isSafeInteger(collaboration.maxParallel) || collaboration.maxParallel < 1 || collaboration.maxParallel > 4 || (collaboration.isolation === 'shared' && collaboration.maxParallel !== 1)) throw new Error('collaboration: shared 只能串行；worktree 并发数为 1 至 4');
  return { ...raw, collaboration, projects, agents, database: resolve(directory, raw.database ?? './state/bridge.sqlite') };
}

export class Host {
  constructor(settings, execute = runners) {
    this.settings = settings;
    this.execute = execute;
    this.active = null;
    mkdirSync(dirname(settings.database), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(settings.database);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL, agent TEXT NOT NULL, title TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, task TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (task TEXT NOT NULL, agent TEXT NOT NULL, native TEXT NOT NULL, PRIMARY KEY(task, agent));
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, task TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS task_events ON events(task,seq);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, received INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS running (id INTEGER PRIMARY KEY CHECK(id=1), task TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS instance (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS options (name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    try {
      this.atomic(() => {
        const owner = this.db.prepare('SELECT pid FROM instance WHERE id=1').get();
        if (owner) {
          try { process.kill(owner.pid, 0); throw new Error('这个数据库已有运行中的桥接'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        this.db.prepare('INSERT OR REPLACE INTO instance VALUES(1,?)').run(process.pid);
        const interrupted = this.db.prepare('SELECT task FROM running WHERE id=1').get();
        if (interrupted) this.add(interrupted.task, 'host', 'interrupted', '上一次运行中断。请核对项目状态后再继续。');
        this.db.exec('DELETE FROM running');
      });
    } catch (error) { this.db.close(); throw error; }
    try { this.kernel = new Orchestrator(settings.database + '.runs.sqlite'); this.runs = new RunService(this, this.kernel); } catch(error) { this.kernel?.close(); this.db.exec('DELETE FROM instance'); this.db.close(); throw error; }
  }

  atomic(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try { operation(); this.db.exec('COMMIT'); } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  claim(id) {
    if (!id) return true;
    return this.db.prepare('INSERT OR IGNORE INTO receipts VALUES (?,?)').run(id, Date.now()).changes === 1;
  }

  cursor(name, value) {
    if (value === undefined) return this.db.prepare('SELECT value FROM options WHERE name=?').get(name)?.value ?? '';
    this.db.prepare('INSERT OR REPLACE INTO options VALUES (?,?)').run(name, value);
  }

  add(task, role, kind, text) {
    this.db.prepare('INSERT INTO events(task,role,kind,text,created) VALUES(?,?,?,?,?)').run(task, role, kind, text, Date.now());
  }

  select(chat, task) {
    this.db.prepare('INSERT INTO chats VALUES (?,?) ON CONFLICT(id) DO UPDATE SET task=excluded.task').run(chat, task);
  }

  current(chat) {
    return this.db.prepare('SELECT tasks.* FROM tasks JOIN chats ON tasks.id=chats.task WHERE chats.id=?').get(chat);
  }

  allowed(task) {
    const configured = this.settings.projects.get(task.project);
    if (!configured) return false;
    try { return realpathSync(task.root) === task.root && assignedProject(task.root, new Map([[task.project, configured]])) === task.project; } catch { return false; }
  }

  async nativeCommand(token, args, chat, task, send) {
    const { sessions, issues } = await scanHistory();
    const authorized = [];
    const projects = new Map();
    for (const item of sessions) {
      if (!projects.has(item.cwd)) projects.set(item.cwd, assignedProject(item.cwd, this.settings.projects));
      const project = projects.get(item.cwd);
      if (project) authorized.push({ ...item, project });
    }
    if (token === '/native') {
      const page = Number(args[0] ?? 1);
      if (!Number.isInteger(page) || page < 1 || page > 10000) return send('请用 /native 页码 关键词。');
      const search = args.slice(1).join(' ').toLowerCase();
      const matches = authorized.filter(item => `${item.project} ${item.title} ${item.provider}`.toLowerCase().includes(search));
      const lines = matches.slice((page - 1) * 8, page * 8).map(item => `${item.provider}:${item.id} · ${item.project}${item.archived ? ' · 已归档' : ''}\n${String(item.title ?? '').slice(0, 100)}`);
      return send(`原生会话第 ${page} 页，共 ${matches.length} 条${issues.length ? `。读取失败：${issues.join(', ')}` : ''}\n\n${lines.join('\n\n')}`);
    }
    const [provider, id] = (args[0] ?? '').split(':');
    const found = authorized.find(item => item.provider === provider && item.id === id);
    if (!found) return send('找不到已授权的会话。发送 /native 查看编号。');
    if (token === '/transcript') {
      const page = Number(args[1] ?? 1);
      if (!Number.isInteger(page) || page < 1 || page > 20) return send('请输入 1 至 20 之间的页码。');
      const rows = await readConversation(found, page * 5);
      return send(rows.slice((page - 1) * 5).map(([role, text]) => `${role}\n${text.slice(0, 700)}`).join('\n\n') || '对应原生存储没有可显示的文本。');
    }
    if (this.active?.chat === chat) return send('请先等待或停止当前任务。');
    if (this.current(chat)?.id !== task?.id) return send('查找期间已切换任务，请重新发送恢复命令。');
    const name = [...this.settings.agents].find(([, config]) => config.protocol === provider)?.[0];
    if (!name) return send(`请先配置 ${provider} 推理客户端。`);
    if (!task || this.db.prepare('SELECT 1 FROM events WHERE task=? LIMIT 1').get(task.id)) return send('请先创建一个尚未使用的协作任务。');
    this.atomic(() => {
      this.db.prepare('UPDATE tasks SET project=?,root=?,agent=? WHERE id=?').run(found.project, realpathSync(found.cwd), name, task.id);
      this.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(task.id, name, found.id);
      this.add(task.id, 'operator', 'resume', `${provider}:${found.id}`);
    });
    return send(`已关联旧会话 · ${found.project}。下一条消息将尝试从原生会话续接。`);
  }

  history(task, page) {
    return this.db.prepare('SELECT role,kind,text,created FROM events WHERE task=? ORDER BY seq DESC LIMIT 5 OFFSET ?').all(task, (page - 1) * 5);
  }

  async message(chat, raw, send) {
    const text = raw.trim();
    if (!text || text.length > 12000) return send('请输入 1 至 12000 个字符。');
    const [token, ...args] = text.split(/\s+/);
    const task = this.current(chat);
    if (token === '/help') return send('/auto 自然语言目标、/delegate 自然语言目标、/plan JSON任务图、/run、/runstatus、/runs、/runselect RunID、/attempts、/reconcile、/worktrees、/pending、/projects、/agents、/new 项目名 任务名、/list、/switch 任务ID、/history 页码、/native 页码 关键词、/transcript 会话编号 页码、/resume 会话编号、/stop、/answer 编号 回答、/allow 编号、/deny 编号');
    if (token === '/projects') return send([...this.settings.projects.keys()].join('\n'));
    if (token === '/agents') return send([...this.settings.agents].map(([name, config]) => `${name} · ${config.protocol}`).join('\n'));
    if (token === '/list') {
      const tasks = this.db.prepare('SELECT * FROM tasks ORDER BY created DESC LIMIT 50').all().filter(item => this.allowed(item));
      return send(tasks.map(item => `${item.id} · ${item.project} · ${item.title}`).join('\n') || '还没有任务。');
    }
    if (token === '/new') {
      const [project, ...name] = args;
      const root = this.settings.projects.get(project);
      if (!root) return send('请用 /new 项目名 任务名。发送 /projects 查看项目。');
      if (this.active?.chat === chat) return send('请先等待或停止当前任务。');
      const id = randomUUID().slice(0, 12);
      this.atomic(() => {
        this.db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)').run(id, project, root, this.settings.defaultAgent, name.join(' ').slice(0, 100) || project, Date.now());
        this.select(chat, id);
      });
      return send(`任务已创建 ${id} · ${project}`);
    }
    if (token === '/switch') {
      if (this.active?.chat === chat) return send('请先等待或停止当前任务。');
      const next = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(args[0] ?? '');
      if (!next || !this.allowed(next)) return send('任务不存在或项目已移出配置。');
      this.select(chat, next.id);
      return send(`已切换到 ${next.title} · ${next.agent}`);
    }
    if (['/native', '/transcript', '/resume'].includes(token)) return this.nativeCommand(token, args, chat, task, send);
    if (!task || !this.allowed(task)) return send('请先用 /new 项目名 任务名 开始任务。');
    if (await this.runs.command(token,args,task,chat,send)) return;
    if (token === '/history' || token === '记录') {
      const page = Number(args[0] ?? 1);
      if (!Number.isInteger(page) || page < 1 || page > 10000) return send('请输入有效页码。');
      return send(this.history(task.id, page).map(event => `${new Date(event.created).toISOString()} · ${event.role} / ${event.kind}\n${event.text.slice(0, 600)}`).join('\n\n') || '此页暂无记录。');
    }
    if (token === '/pending') {
      const pending=this.active?.task===task.id?[...(this.active.pendingRequests?.values()??[])]:[];
      return send(pending.map(p=>p.id+' · '+p.kind+(p.approval?' · '+p.approval.attempt:'')).join('\n')||'没有等待中的请求。');
    }
    if (token === '/stop') {
      if (this.active?.task !== task.id) return send('当前没有正在执行的任务。');
      if(args.length){
        const worker=this.active.workers?.get(args[0]);
        if(!worker)return send('该子任务没有正在运行的 worker。');
        worker.controller.abort(new Error('操作者已停止子任务 '+args[0]));
        return send('已请求停止子任务 '+args[0]+'；已发生的文件改动不会回滚。');
      }
      this.active.controller.abort(new Error('操作者已停止任务'));
      return send('已请求停止本轮。');
    }
    if (['/allow', '/deny', '/answer'].includes(token)) {
      const pending = this.active?.task === task.id && (this.active.pendingRequests?.get(args[0]) ?? (this.active.pending?.id === args[0] ? this.active.pending : null));
      const answer = token === '/answer' ? args.slice(1).join(' ') : token.slice(1);
      if (!pending || pending.id !== args[0] || (token === '/answer') !== (pending.kind === 'question') || !answer) return send('请求已过期，或编号和答复类型不匹配。');
      if (pending.approval) { try { this.kernel.decideApproval(pending.approval.id,pending.approval.attempt,pending.approval.fence,answer); } catch(error) { return send(`审批无效：${error.message}`); } }
      this.add(task.id, 'operator', 'decision', `${pending.id} ${answer}`);
      pending.resolve(answer);
      return send('答复已交给代理。');
    }
    if (token.startsWith('/')) return send('无法识别此命令，发送 /help 查看用法。');
    if (this.active) return send('电脑正在执行另一轮，请先等待当前任务结束。');
    const addressed = /^(?:(交给|handoff)\s+)?([a-z][a-z0-9_-]{0,31})\s*[:：]\s*([\s\S]*)$/.exec(text);
    const agent = addressed?.[2] ?? task.agent;
    const prompt = addressed?.[3] ?? text;
    if (!this.settings.agents.has(agent) || !prompt) return send('请输入已配置的代理名称和任务。');
    const previous = addressed?.[1] && this.db.prepare("SELECT role,text FROM events WHERE task=? AND kind='reply' ORDER BY seq DESC LIMIT 1").get(task.id);
    if (addressed?.[1] && (!previous || previous.role === agent)) return send('交接需要另一位代理先在此任务中回复。');
    const context = previous ? `\n\n上一位代理 ${previous.role} 的回复，仅供参考：\n${previous.text.slice(0, 8000)}` : '';
    const controller = new AbortController();
    this.atomic(() => {
      this.db.prepare('UPDATE tasks SET agent=? WHERE id=?').run(agent, task.id);
      this.db.prepare('INSERT INTO running VALUES (1,?)').run(task.id);
      this.add(task.id, 'operator', 'message', text);
      if (previous) this.add(task.id, agent, 'handoff', context.trim());
    });
    const turn = { controller, task: task.id, chat, pending: null };
    this.active = turn;
    turn.done = this.run({ task, agent, prompt: prompt + context, turn, send });
    return send(`已交给 ${agent} · ${task.project}`);
  }

  async run({ task, agent, prompt, turn, send }) {
    const settings = this.settings.agents.get(agent);
    const native = this.db.prepare('SELECT native FROM sessions WHERE task=? AND agent=?').get(task.id, agent)?.native;
    const timer = setTimeout(() => turn.controller.abort(new Error('本轮超时')), 60 * 60 * 1000);
    try {
      const result = await this.execute[settings.protocol](settings, {
        cwd: task.root, prompt, nativeId: native, signal: turn.controller.signal,
        saveNative: id => this.db.prepare('INSERT INTO sessions VALUES (?,?,?) ON CONFLICT(task,agent) DO UPDATE SET native=excluded.native').run(task.id, agent, id),
        ask: (kind, message) => this.ask(turn, agent, kind, message, send),
      });
      turn.controller.signal.throwIfAborted();
      this.add(task.id, agent, 'reply', result || '代理没有返回文本。');
      await send(`【${agent}】\n${result || '代理没有返回文本。'}`);
    } catch (error) {
      const reason = turn.controller.signal.reason?.message ?? error.message;
      this.add(task.id, agent, 'error', reason);
      await send(`【${agent}】本轮已结束。发送 /history 查看记录。`).catch(() => {});
      console.error(`代理 ${agent} 本轮未完成。`);
    } finally {
      clearTimeout(timer);
      this.db.exec('DELETE FROM running');
      this.active = null;
    }
  }

  async ask(turn, agent, kind, message, send, approval = null, requestSignal = turn.controller.signal) {
    turn.controller.signal.throwIfAborted();
    turn.pendingRequests ??= new Map();
    if (!approval && turn.pendingRequests.size && !turn.parallel) return 'deny';
    const id = approval?.id ?? randomUUID().slice(0, 12);
    const signal = requestSignal;
    signal.throwIfAborted();
    let abort;
    let timeout;
    const response = new Promise(resolve => {
      const pending = { id, kind, approval, resolve: decision => {
        turn.pendingRequests.delete(id);
        turn.pending = turn.pendingRequests.values().next().value ?? null;
        resolve(decision);
      } };
      turn.pendingRequests.set(id,pending);
      turn.pending ??= pending;
      const cancel = () => { turn.pendingRequests.get(id)?.resolve(null); };
      abort = cancel;
      signal.addEventListener('abort', abort, { once: true });
      timeout = setTimeout(cancel, 10 * 60 * 1000);
    });
    try {
      this.add(turn.task, agent, kind, `${id} ${message}`);
      await send(`【${agent}】${kind === 'question' ? '提问' : '审批'} ${id}\n${String(message).slice(0, 2000)}\n${kind === 'question' ? `/answer ${id} 你的回答` : `/allow ${id} 或 /deny ${id}`}`);
      const decision = await response;
      if (decision === null && kind === 'question') throw new Error('问题已过期');
      if (decision === null && approval) this.kernel.abandonApproval(approval.id,approval.attempt,approval.fence);
      return decision ?? 'deny';
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      abort();
    }
  }

  async close() {
    this.active?.controller.abort(new Error('桥接正在关闭'));
    await this.active?.done;
    this.kernel.close();
    this.db.exec('DELETE FROM instance');
    this.db.close();
  }
}
