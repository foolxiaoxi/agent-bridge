import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

const home = () => homedir();
const codexDirectory = () => process.env.CODEX_SQLITE_HOME || process.env.CODEX_HOME || join(home(), '.codex');
const claudeDirectory = () => process.env.CLAUDE_CONFIG_DIR || join(home(), '.claude');

function indexed(directory, pattern, callback) {
  if (!existsSync(directory)) return [];
  const matches = readdirSync(directory).filter(name => pattern.test(name)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  if (!matches.length) return [];
  const database = new DatabaseSync(join(directory, matches[0]), { readOnly: true });
  try { return callback(database); } finally { database.close(); }
}

async function readLines(file, callback) {
  const input = createReadStream(file, { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (item && callback(item) === false) break;
    }
  } finally {
    input.destroy();
  }
}

const opencodeSessions = () => indexed(join(process.env.XDG_DATA_HOME || join(home(), '.local', 'share'), 'opencode'), /^opencode\.db$/, db => db.prepare(`SELECT id,directory cwd,title,time_updated updated,COALESCE(time_archived,0)>0 archived FROM session WHERE parent_id IS NULL`).all());

function geminiSessions() {
  const root = join(home(), '.gemini');
  const index = join(root, 'projects.json');
  if (!existsSync(index)) return [];
  const result = [];
  const { projects = {} } = JSON.parse(readFileSync(index, 'utf8'));
  for (const [cwd, slug] of Object.entries(projects)) {
    if (typeof slug !== 'string' || !slug || basename(slug) !== slug || ['.', '..'].includes(slug)) continue;
    const directory = join(root, 'tmp', slug, 'chats');
    if (!existsSync(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true }).filter(item => item.isFile() && item.name.endsWith('.json'))) {
      const file = join(directory, entry.name);
      let session;
      try { session = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
      if (session.sessionId) result.push({ id: session.sessionId, cwd, title: session.summary, updated: statSync(file).mtimeMs });
    }
  }
  return result;
}

async function piSessions() {
  const root = join(process.env.PI_CODING_AGENT_DIR || join(home(), '.pi', 'agent'), 'sessions');
  if (!existsSync(root)) return [];
  const result = [];
  for (const workspace of readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory())) {
    const directory = join(root, workspace.name);
    for (const entry of readdirSync(directory, { withFileTypes: true }).filter(item => item.isFile() && item.name.endsWith('.jsonl'))) {
      const file = join(directory, entry.name);
      await readLines(file, header => {
        if (header.type === 'session' && header.id && header.cwd) result.push({ id: header.id, cwd: header.cwd, title: 'Pi 会话', updated: statSync(file).mtimeMs, file });
        return false;
      });
    }
  }
  return result;
}

const codexSessions = () => indexed(codexDirectory(), /^state_\d+\.sqlite$/, db => db.prepare(`SELECT id,cwd,COALESCE(NULLIF(name,''),NULLIF(title,''),preview,'') title,updated_at*1000 updated,archived
  FROM threads WHERE source IN ('cli','vscode','exec','appServer') AND COALESCE(creator_account_id,'')='' AND COALESCE(creator_user_id,'')=''
  AND COALESCE(attached_thread_parent_id,'')='' AND COALESCE(thread_source,'') IN ('','user')`).all());

async function claudeSessions() {
  const root = claudeDirectory();
  const index = join(root, 'history.jsonl');
  const result = new Map();
  if (existsSync(index)) await readLines(index, item => {
    if (!item.sessionId || !item.project) return;
    const previous = result.get(item.sessionId);
    result.set(item.sessionId, { id: item.sessionId, cwd: item.project, title: previous?.title || item.display, updated: item.timestamp });
  });
  const directory = join(root, 'projects');
  if (!existsSync(directory)) return [...result.values()];
  for (const folder of readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    for (const file of readdirSync(join(directory, folder.name), { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))) {
      const id = file.name.slice(0, -6);
      const path = join(directory, folder.name, file.name);
      if (result.has(id)) { result.get(id).file = path; continue; }
      await readLines(path, item => {
        if (item.type !== 'user' || !item.cwd || item.isSidechain) return;
        result.set(id, { id, cwd: item.cwd, title: messageText(item.message?.content), updated: Date.parse(item.timestamp) || statSync(path).mtimeMs, file: path });
        return false;
      });
    }
  }
  return [...result.values()];
}

function messageText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '';
}

export async function scanHistory() {
  const scans = { codex: codexSessions, claude: claudeSessions, gemini: geminiSessions, opencode: opencodeSessions, pi: piSessions };
  const result = await Promise.allSettled(Object.values(scans).map(scan => Promise.resolve().then(scan)));
  const sessions = [];
  const issues = [];
  Object.keys(scans).forEach((provider, index) => {
    const scan = result[index];
    if (scan.status === 'rejected') issues.push(provider);
    else for (const item of scan.value) if (typeof item.cwd === 'string' && isAbsolute(item.cwd)) sessions.push({ ...item, provider });
  });
  sessions.sort((a, b) => (b.updated || 0) - (a.updated || 0));
  return { sessions, issues };
}

export function assignedProject(cwd, projects) {
  let candidate;
  try { candidate = realpathSync(cwd); } catch { return undefined; }
  return [...projects.entries()].filter(([, project]) => {
    try { if (realpathSync(project) !== project) return false; } catch { return false; }
    const rel = relative(project, candidate);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
  }).sort((a, b) => b[1].length - a[1].length)[0]?.[0];
}

export async function readConversation(session, limit = 30) {
  if (session.provider === 'codex') return indexed(codexDirectory(), /^thread_history_\d+\.sqlite$/, db => db.prepare(`SELECT item_type AS type,item_json AS body FROM thread_items
    WHERE thread_id=? AND item_type IN ('agentMessage','userMessage') ORDER BY rollout_ordinal DESC LIMIT ?`).all(session.id, limit)
    .map(row => { const item = JSON.parse(row.body); return [row.type === 'agentMessage' ? 'assistant' : 'user', item.text || messageText(item.content)]; }).filter(([, text]) => text));
  const items = [];
  if (session.file) await readLines(session.file, item => {
    const role = session.provider === 'pi' ? item.message?.role : item.type;
    if (!['assistant', 'user'].includes(role) || item.isSidechain) return;
    const text = messageText(item.message?.content);
    if (text) { items.push([role, text]); if (items.length > limit) items.shift(); }
  });
  return items.reverse();
}
