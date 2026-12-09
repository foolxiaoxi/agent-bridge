import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

function validateOwner(owner) {
  if (typeof owner !== 'string' || !owner.trim() || owner === '*' || owner.includes(',')) throw new Error('聊天入口需要配置一个明确的账号 ID');
}

export function routeFeishu(host, owner, reply) {
  return async event => {
    const { message, sender } = event ?? {};
    if (sender?.sender_type !== 'user' || sender.sender_id?.open_id !== owner || message?.chat_type !== 'p2p' || message.message_type !== 'text' || !message.message_id) return;
    let body;
    try { body = JSON.parse(message.content); } catch { return; }
    if (typeof body.text !== 'string' || !host.claim(`feishu:${message.message_id}`)) return;
    await host.message(`feishu:${owner}`, body.text, text => reply(message.message_id, text));
  };
}

export async function startFeishu(host, config) {
  validateOwner(config.owner);
  const appId = process.env.AGENT_BRIDGE_FEISHU_APP_ID;
  const appSecret = process.env.AGENT_BRIDGE_FEISHU_APP_SECRET;
  if (!appId || !appSecret) throw new Error('请配置飞书应用凭据环境变量');
  const lark = await import('@larksuiteoapi/node-sdk');
  const options = { appId, appSecret, domain: config.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu, loggerLevel: lark.LoggerLevel.error };
  const client = new lark.Client(options);
  const socket = new lark.WSClient(options);
  const route = routeFeishu(host, config.owner, async (messageId, text) => {
    const response = await client.im.message.reply({ path: { message_id: messageId }, data: { msg_type: 'text', content: JSON.stringify({ text: text.slice(0, 10000) }) } });
    if (response.code !== 0) throw new Error(`飞书发送失败 (${response.code})`);
  });
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register({
    'im.message.receive_v1': async event => { try { await route(event); } catch { console.error('飞书消息处理失败。'); } },
  });
  await socket.start({ eventDispatcher: dispatcher });
  return async () => socket.close({ force: true });
}

export async function startWeixin(host, config) {
  validateOwner(config.owner);
  const token = process.env.AGENT_BRIDGE_WEIXIN_TOKEN;
  if (!token) throw new Error('请配置微信 iLink 机器人凭据环境变量');
  const controller = new AbortController();
  let contextToken;
  let cursor = host.cursor('weixin');
  const started = Date.now();

  async function request(endpoint, data, timeout) {
    const response = await fetch(`https://ilinkai.weixin.qq.com/ilink/bot/${endpoint}`, {
      method: 'POST', redirect: 'error',
      headers: {
        'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token', Authorization: `Bearer ${token}`,
        'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
      },
      body: JSON.stringify({ ...data, base_info: { channel_version: '1.0.0' } }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]),
    });
    if (!response.ok) throw new Error(`微信 iLink HTTP ${response.status}`);
    const body = await response.text();
    const result = body.trim() ? JSON.parse(body) : {};
    if (result.ret || result.errcode) throw new Error(`微信 iLink 错误 ${result.errcode || result.ret}`);
    return result;
  }

  async function send(text) {
    if (!contextToken) throw new Error('微信用户尚未发送消息');
    await request('sendmessage', { msg: {
      from_user_id: '', to_user_id: config.owner, client_id: randomUUID(), message_type: 2, message_state: 2,
      item_list: [{ type: 1, text_item: { text: text.slice(0, 4000) } }], context_token: contextToken,
    }}, 12000);
  }

  const poll = (async () => {
    while (!controller.signal.aborted) {
      try {
        const result = await request('getupdates', { get_updates_buf: cursor }, 50000);
        for (const msg of result.msgs ?? []) {
          const id = msg.message_id || msg.client_id || msg.seq;
          if (!id || msg.from_user_id !== config.owner || msg.message_type !== 1 || !msg.context_token || !msg.create_time_ms || msg.create_time_ms < started - 60000) continue;
          contextToken = msg.context_token;
          const text = (msg.item_list ?? []).filter(item => item.type === 1).map(item => item.text_item?.text ?? '').join('\n');
          if (text && host.claim(`weixin:${config.owner}:${id}`)) await host.message(`weixin:${config.owner}`, text, send);
        }
        if (result.get_updates_buf) { cursor = result.get_updates_buf; host.cursor('weixin', cursor); }
        await delay(150, undefined, { signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) break;
        if (error.name !== 'TimeoutError') console.error('微信消息处理失败，稍后重试。');
        await delay(3000, undefined, { signal: controller.signal }).catch(() => {});
      }
    }
  })();
  return async () => { controller.abort(); await poll; };
}
