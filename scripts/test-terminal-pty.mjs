// Run with node scripts/test-terminal-pty.mjs after npm run build:server.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const dir = mkdtempSync(path.join(tmpdir(), 'devmind-pty-'));
Object.assign(process.env, { DEVMIND_EMBEDDED: '1', NODE_ENV: 'production', DEVMIND_DATA_DIR: dir });
const { startServer } = await import('../dist-server/server.cjs');
const { server, port } = await startServer({ host: '127.0.0.1', port: 0, dataDir: dir });
const root = 'http://127.0.0.1:' + port + '/api/v1';
let token, stream;
async function api(route, body, method = 'POST') {
  const res = await fetch(root + route, { method, headers: {
    'Content-Type': 'application/json', ...(token ? {Authorization: 'Bearer ' + token} : {})
  }, body: JSON.stringify(body) });
  const result = await res.json();
  assert.ok(res.ok, result.error);
  return result;
}
try {
  token = (await api('/auth/login', {displayName:'PTY test', localWorkspaceOnly:true})).token;
  const win = process.platform === 'win32';
  const {session} = await api('/terminal/sessions', {profileId:win ? 'powershell' : 'bash'});
  const base = '/terminal/sessions/' + session.id;
  const input = input => api(base + '/input', {input, isCommandLine:false});
  stream = await fetch(root + base + '/stream', {headers:{Authorization:'Bearer ' + token},signal:AbortSignal.timeout(25000)});
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '', output = '';
  async function expect(pattern) {
    while (!pattern.test(output)) {
      const {done,value} = await reader.read();
      assert.ok(!done);
      pending += value;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) if (line.startsWith('data: ')) output += JSON.parse(line.slice(6)).chunk || '';
    }
    output = '';
  }
  await api(base + '/resize', {cols:110, rows:31});
  await input('node -p "JSON.stringify([process.stdin.isTTY,process.stdout.isTTY,process.stdout.columns,process.stdout.rows])"\r');
  await expect(/\[true,true,110,31\]/);
  if (!win) {
    await input('echo termX\x7finalABC\r');
    await expect(/terminalABC/);
    await input('\x1b[A\r');
    await expect(/terminalABC/);
  }
  await input('git --version\r');
  await expect(/git version \d/);
  await input('npm --version\r');
  await expect(/\d+\.\d+\.\d+/);
  if (!win) {
    await input('cd /tmp && pwd && python3 -c "print(321*5)"\r');
    await expect(/\/tmp[\s\S]*1605/);
  }
  await input('node -i\r');
  await expect(/Welcome to Node/);
  await input('123*4\r');
  await expect(/492/);
  await input('.exit\r');
  await delay(300);
  await input('node -e "console.log(111*3);setInterval(()=>{},5000)"\r');
  await expect(/333/);
  await api(base + '/interrupt', {});
  await delay(400);
  await input('node -p "567*2"\r');
  await expect(/1134/);
  await api(base, undefined, 'DELETE');
  console.log('PASS: PTY, resize, Git, npm, REPL, interrupt, shell reuse, close');
} finally {
  await stream?.body.cancel().catch(()=>{});
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(dir,{recursive:true,force:true});
}
