import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Host, loadSettings } from '../src/host.mjs';
import { assignedProject } from '../src/catalog.mjs';
import { routeFeishu } from '../src/channels.mjs';
import { runners } from '../src/agents.mjs';

test('handoff, numbered question, receipt deduplication, and restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-bridge-test-'));
  const settings = loadSettings({ projects: { sample: '.' }, agents: { alpha: { protocol: 'codex', command: ['mock'] }, beta: { protocol: 'claude' } }, defaultAgent: 'alpha' }, directory);
  const messages = [];
  const reply = async text => { messages.push(text); };
  let delivered;
  const codex = async (settings, turn) => { turn.saveNative('alpha-native'); return 'previous response'; };
  const claude = async (settings, turn) => {
    delivered = turn;
    turn.saveNative('beta-native');
    return `answer: ${await turn.ask('question', 'which option?')}`;
  };
  const host = new Host(settings, { codex, claude });
  assert.throws(() => new Host(settings), /已有运行/);
  const chat = 'feishu:operator';
  const route = routeFeishu(host, 'operator', async (_, text) => reply(text));
  const inbound = (body, open_id = 'operator', chat_type = 'p2p') => ({ sender: { sender_type: 'user', sender_id: { open_id } }, message: { message_id: 'unique', chat_type, message_type: 'text', content: JSON.stringify({ text: body }) } });
  await route(inbound('/new sample wrong', 'other'));
  await route(inbound('/new sample wrong', 'operator', 'group'));
  await route(inbound('/new sample test'));
  await route(inbound('/new sample duplicate'));
  const task = host.current(chat);
  assert.equal(task.title, 'test');
  await host.message(chat, 'alpha: plan', reply);
  await host.active?.done;
  await host.message(chat, '交给 beta: review', reply);
  await setImmediate();
  assert.match(delivered.prompt, /previous response/);
  const pending = host.active.pending;
  assert.ok(pending);
  await host.message(chat, '/answer wrong B', reply);
  assert.equal(host.active.pending, pending);
  await host.message(chat, `/answer ${pending.id} B`, reply);
  await host.active?.done;
  assert.ok(messages.some(text => text.includes('answer: B')));
  await host.close();

  const resumed = new Host(settings, { claude: async (_, turn) => {
    assert.equal(turn.nativeId, 'beta-native');
    return 'resumed';
  }});
  assert.equal(resumed.current(chat).id, task.id);
  await resumed.message(chat, 'continue', reply);
  await resumed.active?.done;
  assert.ok(messages.some(text => text.includes('resumed')));
  await resumed.close();
});

test('ACP uses its native session and streams text over stdio', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-bridge-acp-'));
  const script = join(cwd, 'agent.mjs');
  writeFileSync(script, `import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === 'session/prompt') console.log(JSON.stringify({method:'session/update',params:{sessionId:'test',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'response'}}}}));
  const results = { initialize:{agentCapabilities:{loadSession:true}}, 'session/new':{sessionId:'test'}, 'session/load':{}, 'session/prompt':{stopReason:'end_turn'} };
  console.log(JSON.stringify({id,result:results[method]}));
}`);
  const settings = { command: [process.execPath, script] };
  for (const nativeId of [undefined, 'test']) {
    assert.equal(await runners.acp(settings, { cwd, nativeId, prompt: 'hello', signal: AbortSignal.timeout(3000), saveNative(id) { assert.equal(id, 'test'); } }), 'response');
  }
});

test('Codex resumes the requested thread and sends an explicit denial', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agent-bridge-codex-'));
  const script = join(cwd, 'server.mjs');
  writeFileSync(script, `import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
const emit = value => console.log(JSON.stringify(value));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === 'initialize') emit({ id, result:{} });
  if (method === 'thread/resume') {
    assert.equal(params.threadId, 'native-thread');
    assert.equal(params.approvalPolicy, 'on-request');
    emit({ id, result: { thread: { id: 'native-thread' } } });
  }
  if (method === 'turn/start') {
    emit({ id, result: { turn: { id: 'native-turn' } } });
    emit({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { command: 'test command' } });
  }
  if (id === 'approval') {
    assert.equal(result.decision, 'decline');
    emit({ method: 'item/completed', params: { threadId: 'native-thread', item: { type: 'agentMessage', text: 'denied' } } });
    emit({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'native-turn', status: 'completed' } } });
  }
}`);
  const result = await runners.codex({ command: [process.execPath, script] }, {
    cwd, nativeId: 'native-thread', prompt: 'hello', signal: AbortSignal.timeout(3000),
    saveNative(id) { assert.equal(id, 'native-thread'); },
    async ask(kind, detail) { assert.equal(kind, 'approval'); assert.equal(detail, 'test command'); return 'deny'; },
  });
  assert.equal(result, 'denied');
});

test('configured projects bound history to their own directory tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-roots-'));
  for (const name of ['sample', 'sample/nested', 'sample-other']) mkdirSync(join(root, name));
  const projects = loadSettings({ projects: { sample: 'sample' }, agents: { alpha: { protocol: 'acp', command: ['example'] } }, defaultAgent: 'alpha' }, root).projects;
  assert.equal(assignedProject(join(root, 'sample/nested'), projects), 'sample');
  assert.equal(assignedProject(join(root, 'sample-other'), projects), undefined);
});
