import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Host, loadSettings } from './host.mjs';
import { startFeishu, startWeixin } from './channels.mjs';
import { scanHistory } from './catalog.mjs';

const args = process.argv.slice(2);
if (args[0] === 'inventory') {
  const { sessions, issues } = await scanHistory();
  const projects = new Map();
  for (const item of sessions) projects.set(item.cwd, (projects.get(item.cwd) ?? 0) + 1);
  console.log(JSON.stringify({ sessions: sessions.length, directories: projects.size, issues, ...(args.includes('--paths') ? { projects: Object.fromEntries(projects) } : {}) }, null, 2));
} else if (args.includes('--help')) {
  console.log('用法: npm start -- [--config config.json] [--check] | npm start -- inventory [--paths]');
} else {
  const index = args.indexOf('--config');
  const file = resolve(args[index + 1] && index >= 0 ? args[index + 1] : 'config.json');
  const settings = loadSettings(JSON.parse(readFileSync(file, 'utf8')), dirname(file));
  if (args.includes('--check')) {
    console.log(`配置可解析：${settings.projects.size} 个项目，${settings.agents.size} 个代理。`);
  } else {
    const host = new Host(settings);
    const close = [];
    let stopping;
    const stop = () => stopping ??= (async () => {
      await Promise.allSettled(close.map(disconnect => disconnect()));
      await host.close();
    })();
    try {
      if (settings.feishu) close.push(await startFeishu(host, settings.feishu));
      if (settings.weixin) close.push(await startWeixin(host, settings.weixin));
      if (!close.length) throw new Error('请至少配置一个手机聊天入口。');
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void stop().catch(() => { process.exitCode = 1; }); });
      console.log('Agent Bridge 已启动。');
    } catch (error) {
      await stop();
      console.error(`Agent Bridge 启动失败：${error.message}`);
      process.exitCode = 1;
    }
  }
}
