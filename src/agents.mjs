import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

function agentEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENT_BRIDGE_/i.test(key)));
}

function connect(executable, args, cwd, signal, receive) {
  signal.throwIfAborted();
  const child = spawn(executable, args, { cwd, env: agentEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  let closed;

  function fail(error) {
    closed ??= error;
    for (const { reject } of pending.values()) reject(closed);
    pending.clear();
  }
  child.on('error', fail);
  child.on('close', code => fail(new Error(`代理进程已退出 (${code ?? 'stopped'})`)));
  child.stdin.on('error', fail);

  function write(message) {
    if (closed) throw closed;
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.method) {
      const reply = (result, error) => {
        if (message.id === undefined || closed) return;
        write({ jsonrpc: '2.0', id: message.id, ...(error ? { error } : { result }) });
      };
      Promise.resolve().then(() => receive(message, reply)).catch(error => {
        if (!closed) reply(undefined, { code: -32000, message: error.message });
      });
    } else if (pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(closed);
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        write({ jsonrpc: '2.0', id, method, params });
      });
    },
    notify(method, params) { write({ jsonrpc: '2.0', method, params }); },
    onExit(handler) { child.once('close', handler); },
    close() { fail(new Error('代理连接已关闭')); lines.close(); child.kill(); },
  };
}

async function runCodex(settings, turn) {
  const [executable, ...args] = settings.command;
  let output = '';
  let resolveCompletion;
  const completion = new Promise(resolve => { resolveCompletion = resolve; });
  let threadId;
  let turnId;
  const early = new Map();
  const rpc = connect(executable, [...args, 'app-server'], turn.cwd, turn.signal, async (message, reply) => {
    const { method, params = {}, id } = message;
    if (id !== undefined) {
      if (method === 'item/tool/call' && turn.tools) {
        if(params.threadId!==threadId || (turnId&&params.turnId!==turnId)) return reply({contentItems:[{type:'inputText',text:'Wrong execution identity'}],success:false});
        try { return reply({contentItems:[{type:'inputText',text:JSON.stringify(await turn.tools.call(params.tool,params.arguments))}],success:true}); }
        catch(error){ return reply({contentItems:[{type:'inputText',text:error.message}],success:false}); }
      }
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
        const detail = params.command ?? params.reason ?? method;
        return reply({ decision: await turn.ask('approval', String(detail)) === 'allow' ? 'accept' : 'decline' });
      }
      if (method === 'item/tool/requestUserInput') {
        const answers = {};
        for (const question of params.questions ?? []) {
          const choices = (question.options ?? []).map(option => option.label).join(' / ');
          answers[question.id] = { answers: [await turn.ask('question', `${question.question}${choices ? `\n${choices}` : ''}`)] };
        }
        return reply({ answers });
      }
      if (method === 'item/permissions/requestApproval') return reply({ permissions: {}, scope: 'turn' });
      return reply(undefined, { code: -32601, message: `Unsupported request ${method}` });
    }
    if (params.threadId !== threadId) return;
    if (method === 'item/completed' && params.item?.type === 'agentMessage') {
      output += `${output ? '\n\n' : ''}${params.item.text}`;
    }
    if (method === 'turn/completed') {
      if (params.turn.id === turnId) resolveCompletion(params.turn);
      else if (!turnId) early.set(params.turn.id, params.turn);
    }
  });
  rpc.onExit(() => resolveCompletion({ status: 'failed', error: { message: 'Codex 在任务完成前退出' } }));
  try {
    await rpc.request('initialize', { clientInfo: { name: 'agent-bridge', version: '0.2.0' }, capabilities: { experimentalApi: true } });
    rpc.notify('initialized', {});
    const options = { cwd: turn.cwd, approvalPolicy: 'on-request', sandbox: 'read-only', ...(turn.tools ? {dynamicTools:turn.tools.definitions.map(t=>({...t,type:'function'}))} : {}) };
    const started = turn.nativeId
      ? await rpc.request('thread/resume', { ...options, threadId: turn.nativeId })
      : await rpc.request('thread/start', options);
    threadId = started.thread.id;
    turn.saveNative(threadId);
    const startedTurn = await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: turn.prompt, text_elements: [] }] });
    turnId = startedTurn.turn.id;
    const result = early.get(turnId) ?? await completion;
    if (result.status !== 'completed') throw new Error(result.error?.message ?? `Codex ${result.status}`);
    return output;
  } finally { rpc.close(); }
}

async function runClaude(settings, turn) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const abortController = new AbortController();
  const abort = () => abortController.abort(turn.signal.reason);
  turn.signal.addEventListener('abort', abort, { once: true });
  if (turn.signal.aborted) abort();
  let answer = '';
  try {
    const result = query({ prompt: turn.prompt, options: {
      cwd: turn.cwd, abortController, env: agentEnvironment(), permissionMode: 'default',
      settingSources: ['user', 'project', 'local'],
      ...(turn.tools ? {mcpServers:{'bridge-runtime':{...turn.tools.mcp,type:'stdio'}},mcpServersDelivery:'initialize'} : {}),
      ...(settings.command ? { pathToClaudeCodeExecutable: settings.command[0] } : {}),
      ...(turn.nativeId ? { resume: turn.nativeId } : {}),
      canUseTool: async (name, input) => {
        if (name === 'AskUserQuestion') {
          const answers = {};
          for (const question of input.questions ?? []) {
            const choices = (question.options ?? []).map(option => option.label).join(' / ');
            answers[question.question] = await turn.ask('question', `${question.question}${choices ? `\n${choices}` : ''}`);
          }
          return { behavior: 'allow', updatedInput: { ...input, answers } };
        }
        const detail = input.command ?? input.file_path ?? input.description ?? '';
        return await turn.ask('approval', `${name} ${detail}`) === 'allow'
          ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: '操作者拒绝' };
      },
    }});
    for await (const event of result) {
      if (event.session_id) turn.saveNative(event.session_id);
      if (event.type === 'result') {
        if (event.subtype !== 'success' || event.is_error) throw new Error('Claude Code 未完成此次任务，请检查 CLI 登录和配置。');
        answer = event.result;
      }
    }
    return answer;
  } finally { turn.signal.removeEventListener('abort', abort); }
}

async function runACP(settings, turn) {
  const [executable, ...args] = settings.command;
  let output = '';
  let prompting = false;
  let sessionId;
  const rpc = connect(executable, args, turn.cwd, turn.signal, async ({ method, params = {}, id }, reply) => {
    if (id === undefined) {
      if (prompting && params.sessionId === sessionId && params.update?.sessionUpdate === 'agent_message_chunk' && params.update.content?.type === 'text') output += params.update.content.text;
      return;
    }
    if (method !== 'session/request_permission' || params.sessionId !== sessionId || !prompting) {
      return reply(undefined, { code: -32601, message: `Unsupported request ${method}` });
    }
    const { options = [], toolCall = {} } = params;
    const answer = await turn.ask('approval', toolCall.title ?? 'ACP 工具权限');
    const option = options.find(item => item.kind === (answer === 'allow' ? 'allow_once' : 'reject_once'));
    return reply({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
  });
  try {
    const capabilities = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agent-bridge', version: '0.2.0' } });
    const options = { cwd: turn.cwd, mcpServers: turn.tools ? [{name:'bridge-runtime',command:turn.tools.mcp.command,args:turn.tools.mcp.args,env:Object.entries(turn.tools.mcp.env).map(([name,value])=>({name,value}))}] : [] };
    if(turn.tools && capabilities.agentCapabilities?.mcpCapabilities?.stdio===false) throw new Error('ACP provider explicitly refuses stdio MCP');
    if (turn.nativeId) {
      if (!capabilities.agentCapabilities?.loadSession) throw new Error('此 ACP 客户端未声明会话恢复能力。');
      sessionId = turn.nativeId;
      await rpc.request('session/load', { ...options, sessionId });
    } else {
      ({ sessionId } = await rpc.request('session/new', options));
    }
    if (!sessionId) throw new Error('ACP 未返回会话编号。');
    turn.saveNative(sessionId);
    prompting = true;
    await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: turn.prompt }] });
    return output;
  } finally { rpc.close(); }
}

export const runners = { codex: runCodex, claude: runClaude, acp: runACP };
