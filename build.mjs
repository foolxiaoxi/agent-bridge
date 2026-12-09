import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const upstream = 'https://github.com/chenhg5/cc-connect.git';
const version = 'v1.5.2';
const host = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const source = process.env.CC_CONNECT_SOURCE;
const go = process.env.GO_EXE || 'go';
const targets = process.argv.slice(2).filter(arg => arg !== '--test');
const shouldTest = process.argv.includes('--test');

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} exited with ${result.status}`);
}

function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const item of readdirSync(from, { withFileTypes: true })) {
    if (item.name === '.git' || item.name === 'node_modules') continue;
    const input = path.join(from, item.name);
    const output = path.join(to, item.name);
    if (item.isDirectory()) copyTree(input, output);
    if (item.isFile()) copyFileSync(input, output);
  }
}

for (const target of targets) {
  if (!/^(windows|darwin|linux)\/(amd64|arm64)$/.test(target)) throw new Error(`Unsupported target ${target}`);
}
const tempRoot = realpathSync(process.env.AGENT_BRIDGE_BUILD_TEMP || tmpdir());
const temp = mkdtempSync(path.join(tempRoot, 'agent-bridge-'));
const build = path.join(temp, 'cc-connect');
try {
  if (source) {
    copyTree(path.resolve(source), build);
  } else {
    run('git', ['clone', '--depth', '1', '--branch', version, upstream, build], root);
  }
  copyTree(path.join(root, 'overlay'), build);
  const mainFile = path.join(build, 'cmd', 'cc-connect', 'main.go');
  const mainText = readFileSync(mainFile, 'utf8');
  if (!mainText.includes('func main() {')) throw new Error('Unsupported cc-connect command entry point');
  writeFileSync(mainFile, mainText.replace('func main() {', 'func main() {\n\tif runBridgeInventory() { return }'));
  const env = { ...process.env, CGO_ENABLED: '0' };
  if (shouldTest) {
    run(go, ['test', './agent/collaboration', './core', '-run', 'TestCollaboration|TestCUJ'], build, { ...env, GOOS: host, GOARCH: arch });
  }
  mkdirSync(path.join(root, 'dist'), { recursive: true });
  for (const target of targets.length ? targets : [`${host}/${arch}`]) {
    const [os, cpu] = target.split('/');
    const artifact = path.join(root, 'dist', `agent-bridge-${os}-${cpu}${os === 'windows' ? '.exe' : ''}`);
    run(go, ['build', '-trimpath', '-tags', 'no_web goolm', '-ldflags', '-X main.version=v1.5.2-collaboration.2', '-o', artifact, './cmd/cc-connect'], build, { ...env, GOOS: os, GOARCH: cpu });
    if (os === host && cpu === arch && existsSync(artifact)) run(artifact, ['--version'], root);
  }
} finally {
  if (path.dirname(realpathSync(temp)) === tempRoot) rmSync(temp, { recursive: true, force: true });
}
