// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');
const serverBundlePath = path.join(rootDir, 'dist-server', 'server.cjs');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function apiRequest(baseUrl, method, route, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

function checkSseConnect(baseUrl, token) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}/api/v1/events?token=${encodeURIComponent(token)}`, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Expected SSE 200, got ${res.statusCode}`));
      }
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('"type":"connected"')) {
          req.destroy();
          resolve(buf);
        }
      });
    });
    req.setTimeout(4000, () => {
      req.destroy();
      reject(new Error('SSE stream timed out before connected event'));
    });
    req.on('error', (err) => {
      if (err && err.code === 'ECONNRESET') return;
      reject(err);
    });
  });
}

async function runSuite() {
  console.log('\n=== DevMind Studio Full End-to-End & Windows EXE Packaging Verification ===\n');

  // 1. Verify build artifacts & Electron scripts before launching server
  await test('Production dist/ and dist-server/server.cjs artifacts exist', async () => {
    assert.ok(fs.existsSync(path.join(distDir, 'index.html')), 'dist/index.html missing');
    assert.ok(fs.existsSync(path.join(distDir, 'icon.png')), 'dist/icon.png missing');
    assert.ok(fs.existsSync(serverBundlePath), 'dist-server/server.cjs missing');
  });

  await test('Windows multi-resolution icon.ico header is valid', async () => {
    const icoPath = path.join(rootDir, 'electron', 'assets', 'icon.ico');
    assert.ok(fs.existsSync(icoPath), 'electron/assets/icon.ico missing');
    const buf = fs.readFileSync(icoPath);
    assert.ok(buf.length > 10000, 'icon.ico unexpectedly small');
    assert.equal(buf.readUInt16LE(0), 0, 'Invalid ICO reserved header');
    assert.equal(buf.readUInt16LE(2), 1, 'Invalid ICO type header');
    assert.ok(buf.readUInt16LE(4) >= 1, 'ICO contains zero images');
  });

  await test('Electron main.cjs and preload.cjs pass Node syntax validation', async () => {
    execFileSync(process.execPath, ['--check', path.join(rootDir, 'electron', 'main.cjs')]);
    execFileSync(process.execPath, ['--check', path.join(rootDir, 'electron', 'preload.cjs')]);
  });

  await test('electron-builder.yml references valid artifact templates and unpacked bundles', async () => {
    const yml = fs.readFileSync(path.join(rootDir, 'electron-builder.yml'), 'utf8');
    assert.ok(yml.includes('dist-server/**/*'), 'dist-server/**/* missing from electron-builder.yml');
    assert.ok(yml.includes('dist/**/*'), 'dist/**/* missing from electron-builder.yml');
    assert.ok(yml.includes('electron/assets/icon.ico'), 'Windows icon missing from electron-builder.yml');
    assert.ok(!yml.includes('${target}'), 'Invalid ${target} macro found in electron-builder.yml');
  });

  // Boot the EXACT standalone CommonJS server bundle that Electron runs on Windows
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-e2e-'));
  process.env.DEVMIND_EMBEDDED = '1';
  process.env.NODE_ENV = 'production';
  process.env.DEVMIND_DATA_DIR = tmpDataDir;
  process.env.DEVMIND_DIST_DIR = distDir;

  const serverModule = require(serverBundlePath);
  assert.equal(typeof serverModule.startServer, 'function', 'startServer export missing');

  const { server, port } = await serverModule.startServer({
    port: 0,
    host: '127.0.0.1',
    distDir,
    dataDir: tmpDataDir,
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let localWorkspacePath = '';

  try {
    let token = '';
    let createdProjectId = '';
    let createdTaskId = '';

    await test('GET /api/v1/health returns 200 OK', async () => {
      const res = await apiRequest(baseUrl, 'GET', '/api/v1/health');
      assert.equal(res.status, 200);
      assert.equal(res.json?.ok, true);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    });

    await test('GET / serves production SPA HTML and static PWA assets', async () => {
      const html = await apiRequest(baseUrl, 'GET', '/');
      assert.equal(html.status, 200);
      assert.ok(html.text.includes('DevMind Studio'), 'SPA HTML missing title');

      const icon = await fetch(`${baseUrl}/icon.png`);
      assert.equal(icon.status, 200);
    });

    await test('Unauthenticated requests to protected routes & SSE are rejected with 401', async () => {
      const proj = await apiRequest(baseUrl, 'GET', '/api/v1/projects');
      assert.equal(proj.status, 401);
      const sse = await apiRequest(baseUrl, 'GET', '/api/v1/events');
      assert.equal(sse.status, 401);
    });

    await test('Malformed JSON payload returns clean 400 JSON error', async () => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad json',
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.ok(body.error);
    });

    await test('Auth login creates session and GET /api/v1/auth/session validates it', async () => {
      const login = await apiRequest(baseUrl, 'POST', '/api/v1/auth/login', {
        body: {
          displayName: 'E2E Engineer',
          email: 'qa@devmind.studio',
          provider: 'openai',
          localWorkspaceOnly: true,
        },
      });
      assert.equal(login.status, 201);
      assert.ok(login.json?.token);
      token = login.json.token;

      const sess = await apiRequest(baseUrl, 'GET', '/api/v1/auth/session', { token });
      assert.equal(sess.status, 200);
      assert.equal(sess.json?.session?.email, 'qa@devmind.studio');
    });

    await test('Real-time SSE event stream connects with authenticated session token', async () => {
      const payload = await checkSseConnect(baseUrl, token);
      assert.ok(payload.includes('"type":"connected"'));
    });

    await test('Projects CRUD, file save/delete, path-traversal guard, AST reindex & hybrid search', async () => {
      const list = await apiRequest(baseUrl, 'GET', '/api/v1/projects', { token });
      assert.equal(list.status, 200);
      assert.ok(Array.isArray(list.json?.projects) && list.json.projects.length >= 1);

      localWorkspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-local-import-'));
      fs.mkdirSync(path.join(localWorkspacePath, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(localWorkspacePath, 'src', 'auth.ts'),
        'export function verifyToken(input: string) {\n  const apiKey = "sk-test-123456789012345678901234567890";\n  return eval(input);\n}\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(localWorkspacePath, 'src', 'index.ts'),
        'import { verifyToken } from "./auth";\nexport const run = () => verifyToken("1+1");\n',
        'utf8'
      );
      const created = await apiRequest(baseUrl, 'POST', '/api/v1/projects', {
        token,
        body: {
          name: 'E2E Verification Repo',
          description: 'Automated test project',
          localPath: localWorkspacePath,
          isLocalWorkspace: true,
          files: [
            {
              path: 'src/auth.ts',
              content:
                'export function verifyToken(input: string) {\n  const apiKey = "sk-test-123456789012345678901234567890";\n  return eval(input);\n}\n',
            },
            {
              path: 'src/index.ts',
              content: 'import { verifyToken } from "./auth";\nexport const run = () => verifyToken("1+1");\n',
            },
          ],
        },
      });
      assert.equal(created.status, 201);
      createdProjectId = created.json.project.id;

      // Path traversal must be rejected
      const traversal = await apiRequest(baseUrl, 'PUT', `/api/v1/projects/${createdProjectId}/files`, {
        token,
        body: { path: '../../evil.ts', content: 'export {};' },
      });
      assert.equal(traversal.status, 400);

      // Valid file upsert
      const saved = await apiRequest(baseUrl, 'PUT', `/api/v1/projects/${createdProjectId}/files`, {
        token,
        body: { path: 'src/utils.ts', content: 'export const add = (a: number, b: number) => a + b;\n' },
      });
      assert.equal(saved.status, 200);
      assert.ok(saved.json.project.files.some((f) => f.path === 'src/utils.ts'));
      assert.equal(
        fs.readFileSync(path.join(localWorkspacePath, 'src', 'utils.ts'), 'utf8'),
        'export const add = (a: number, b: number) => a + b;\n'
      );

      // Reindex + architecture + hybrid search
      const reindexed = await apiRequest(baseUrl, 'POST', `/api/v1/projects/${createdProjectId}/index`, { token });
      assert.equal(reindexed.status, 200);
      const arch = await apiRequest(baseUrl, 'GET', `/api/v1/projects/${createdProjectId}/architecture`, { token });
      assert.equal(arch.status, 200);
      assert.ok(arch.json.architecture.totalFiles >= 3);

      const search = await apiRequest(baseUrl, 'POST', `/api/v1/projects/${createdProjectId}/search`, {
        token,
        body: { query: 'verifyToken' },
      });
      assert.equal(search.status, 200);
      assert.ok(Array.isArray(search.json.hits) && search.json.hits.length >= 1);

      // Delete added file
      const del = await apiRequest(baseUrl, 'DELETE', `/api/v1/projects/${createdProjectId}/files`, {
        token,
        body: { path: 'src/utils.ts' },
      });
      assert.equal(del.status, 200);
      assert.ok(!del.json.project.files.some((f) => f.path === 'src/utils.ts'));
      assert.equal(fs.existsSync(path.join(localWorkspacePath, 'src', 'utils.ts')), false);

      // Large multi-file workspace (>16 MB JSON payload, e.g. 143 text files) imports cleanly
      const largeContent = 'export const errMsg = "SAMPLE_ERROR_LINE";\n'.repeat(3000); // ~126 KB per file -> ~18 MB for 143 files
      const largeFiles = Array.from({ length: 143 }, (_, i) => ({
        path: `data/errorcodes/file_${i}.txt`,
        content: largeContent,
      }));
      const largeCreated = await apiRequest(baseUrl, 'POST', '/api/v1/projects', {
        token,
        body: {
          name: 'large-import-test',
          description: 'Verifies >15MB multi-file workspace import succeeds',
          files: largeFiles,
        },
      });
      assert.equal(largeCreated.status, 201, `Expected 201 for 18MB import, got ${largeCreated.status}: ${largeCreated.json?.error}`);
      const delProj = await apiRequest(baseUrl, 'DELETE', `/api/v1/projects/${largeCreated.json.project.id}`, { token });
      assert.equal(delProj.status, 200);
    });

    await test('Security Center detects CWE issues in repository files', async () => {
      const sec = await apiRequest(baseUrl, 'GET', `/api/v1/projects/${createdProjectId}/security`, { token });
      assert.equal(sec.status, 200);
      assert.ok(Array.isArray(sec.json.findings) && sec.json.findings.length >= 1);
    });

    await test('Extension Host lifecycle (list, toggle, activate, execute command)', async () => {
      const list = await apiRequest(baseUrl, 'GET', `/api/v1/extensions?projectId=${createdProjectId}`, { token });
      assert.equal(list.status, 200);
      const extensions = list.json?.host?.extensions || [];
      assert.ok(extensions.length >= 1);

      const firstInstalled = extensions.find((e) => e.installed) || extensions[0];
      const extId = firstInstalled.manifest.id;
      if (!firstInstalled.installed) {
        const inst = await apiRequest(baseUrl, 'POST', `/api/v1/extensions/${extId}/install`, {
          token,
          body: { projectId: createdProjectId },
        });
        assert.equal(inst.status, 200);
      }

      const toggledOff = await apiRequest(baseUrl, 'POST', `/api/v1/extensions/${extId}/toggle`, {
        token,
        body: { enabled: false, projectId: createdProjectId },
      });
      assert.equal(toggledOff.status, 200);

      const toggledOn = await apiRequest(baseUrl, 'POST', `/api/v1/extensions/${extId}/toggle`, {
        token,
        body: { enabled: true, projectId: createdProjectId },
      });
      assert.equal(toggledOn.status, 200);

      const act = await apiRequest(baseUrl, 'POST', `/api/v1/extensions/${extId}/activate`, {
        token,
        body: { projectId: createdProjectId },
      });
      assert.equal(act.status, 200);

      const cmd = act.json?.host?.activeCommands?.[0];
      if (cmd) {
        const exec = await apiRequest(baseUrl, 'POST', '/api/v1/extensions/commands/execute', {
          token,
          body: {
            commandId: cmd.id,
            projectId: createdProjectId,
            filePath: 'src/auth.ts',
          },
        });
        assert.equal(exec.status, 200);
        assert.equal(exec.json.ok, true);
      }
    });

    await test('Engineering Task workflow: create, priority filter, priority update, approval/rollback', async () => {
      const created = await apiRequest(baseUrl, 'POST', '/api/v1/agent/tasks', {
        token,
        body: {
          projectId: createdProjectId,
          title: 'Remove unsafe eval call',
          description: 'Replace eval() in src/auth.ts with safe string check',
          executionMode: 'approval',
          priority: 'high',
        },
      });
      assert.equal(created.status, 201);
      createdTaskId = created.json.task.id;
      assert.equal(created.json.task.priority, 'high');

      const filtered = await apiRequest(
        baseUrl,
        'GET',
        `/api/v1/agent/tasks?projectId=${createdProjectId}&priority=high`,
        { token }
      );
      assert.equal(filtered.status, 200);
      assert.ok(filtered.json.tasks.some((t) => t.id === createdTaskId));

      const patched = await apiRequest(baseUrl, 'PATCH', `/api/v1/agent/tasks/${createdTaskId}/priority`, {
        token,
        body: { priority: 'medium' },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.task.priority, 'medium');

      const pendingApproval = created.json.task.approvals?.find((a) => a.status === 'pending');
      if (pendingApproval) {
        const approved = await apiRequest(baseUrl, 'POST', `/api/v1/approvals/${pendingApproval.id}/decision`, {
          token,
          body: { decision: 'approve' },
        });
        assert.equal(approved.status, 200);

        const rolledBack = await apiRequest(baseUrl, 'POST', `/api/v1/agent/tasks/${createdTaskId}/rollback`, {
          token,
        });
        assert.equal(rolledBack.status, 200);
      }
    });

    await test('Repository Chat and Debugging Center analyze real repository context', async () => {
      const chat = await apiRequest(baseUrl, 'POST', `/api/v1/projects/${createdProjectId}/chat`, {
        token,
        body: { message: 'Where is verifyToken defined?' },
      });
      assert.equal(chat.status, 200, chat.json?.error ?? 'Repository chat failed.');
      assert.ok(chat.json?.reply?.content);

      const debug = await apiRequest(baseUrl, 'POST', `/api/v1/projects/${createdProjectId}/debug`, {
        token,
        body: { errorLog: 'TypeError: Cannot read properties of undefined at verifyToken (src/auth.ts:2:5)' },
      });
      assert.equal(debug.status, 200, debug.json?.error ?? 'Debug analysis failed.');
      assert.ok(debug.json?.analysis?.rootCause);
    });

    await test('Laptop LLM Profile, Model Activation & Full Bug Audit return step-by-step fix guidance', async () => {
      const profileRes = await apiRequest(baseUrl, 'GET', '/api/v1/ai/laptop-profile', { token });
      assert.equal(profileRes.status, 200);
      assert.ok(profileRes.json?.profile?.totalMemoryGb > 0);
      assert.ok(Array.isArray(profileRes.json?.profile?.recommendations));
      assert.ok(profileRes.json.profile.recommendations.some((r) => r.id === 'qwen2.5-coder:1.5b'));

      const activateRes = await apiRequest(baseUrl, 'POST', '/api/v1/ai/laptop-activate', {
        token,
        body: { model: 'qwen2.5-coder:1.5b' },
      });
      assert.equal(activateRes.status, 200);
      assert.equal(activateRes.json?.session?.localAi?.model, 'qwen2.5-coder:1.5b');
      assert.equal(
        activateRes.json?.session?.aiRoutingMode,
        activateRes.json?.profile?.ollamaAvailable ? 'local' : 'auto'
      );
      assert.equal(activateRes.json?.profile?.activeLocalModel, 'qwen2.5-coder:1.5b');

      const auditRes = await apiRequest(baseUrl, 'POST', `/api/v1/projects/${createdProjectId}/bug-audit`, {
        token,
        body: {},
      });
      assert.equal(auditRes.status, 200);
      assert.ok(auditRes.json?.report?.summary);
      assert.ok(Array.isArray(auditRes.json?.report?.bugs));
      assert.ok(auditRes.json.report.bugs.length >= 1, 'Expected seeded repo bugs to be reported');
      const firstBug = auditRes.json.report.bugs[0];
      assert.ok(firstBug.whyItHappens);
      assert.ok(Array.isArray(firstBug.howToFixSteps) && firstBug.howToFixSteps.length >= 1);
      assert.ok(firstBug.fixPrompt);
    });

    await test('Policy Engine enforces immutable access_secrets guard, Budget & Audit endpoints work', async () => {
      const forbidden = await apiRequest(baseUrl, 'PUT', '/api/v1/policies/access_secrets', {
        token,
        body: { level: 'allowed' },
      });
      assert.equal(forbidden.status, 403);

      const budget = await apiRequest(baseUrl, 'PUT', '/api/v1/billing/budget', {
        token,
        body: { monthlyBudgetUsd: 50, monthlyTokenLimit: 4000000 },
      });
      assert.equal(budget.status, 200);
      assert.equal(budget.json.usage.monthlyBudgetUsd, 50);

      const audit = await apiRequest(baseUrl, 'GET', '/api/v1/audit', { token });
      assert.equal(audit.status, 200);
      assert.ok(Array.isArray(audit.json.auditLogs) && audit.json.auditLogs.length >= 1);
    });

    await test('Integrated Terminal Runner handles shell commands, cd navigation, and audit logs', async () => {
      // Test basic echo
      const termRes = await apiRequest(baseUrl, 'POST', '/api/v1/terminal/exec', {
        token,
        body: { command: 'echo hello-terminal', projectId: createdProjectId },
      });
      assert.equal(termRes.status, 200);
      assert.ok(termRes.json.stdout.includes('hello-terminal') || termRes.json.exitCode === 0);
      assert.ok(typeof termRes.json.durationMs === 'number');

      // Test cd navigation
      const cdRes = await apiRequest(baseUrl, 'POST', '/api/v1/terminal/exec', {
        token,
        body: { command: 'cd ..', cwd: process.cwd() },
      });
      assert.equal(cdRes.status, 200);
      assert.equal(cdRes.json.exitCode, 0);
      assert.ok(cdRes.json.stdout.includes('Current directory'));

      // Test persistent VS Code-style system shell profiles, live SSE stream, input, guard & cleanup
      const profRes = await apiRequest(baseUrl, 'GET', '/api/v1/terminal/profiles', { token });
      assert.equal(profRes.status, 200);
      assert.ok(Array.isArray(profRes.json.profiles) && profRes.json.profiles.length > 0);

      const sessRes = await apiRequest(baseUrl, 'POST', '/api/v1/terminal/sessions', {
        token,
        body: { projectId: createdProjectId },
      });
      assert.equal(sessRes.status, 201);
      assert.equal(path.resolve(sessRes.json.session.cwd), path.resolve(localWorkspacePath));
      const termId = sessRes.json.session.id;

      const blockedInputRes = await apiRequest(baseUrl, 'POST', `/api/v1/terminal/sessions/${termId}/input`, {
        token,
        body: { input: 'rm -rf /', isCommandLine: true },
      });
      assert.equal(blockedInputRes.status, 403);

      const ac = new AbortController();
      const abortTimer = setTimeout(() => ac.abort(), 10_000);
      const streamRes = await fetch(`${baseUrl}/api/v1/terminal/sessions/${termId}/stream?token=${encodeURIComponent(token)}`, {
        signal: ac.signal,
      });
      assert.equal(streamRes.status, 200);
      const inputRes = await apiRequest(baseUrl, 'POST', `/api/v1/terminal/sessions/${termId}/input`, {
        token,
        body: { input: 'echo vs_code_shell_ok', isCommandLine: true },
      });
      assert.equal(inputRes.status, 200);

      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let collected = '';
      try {
        while (!collected.includes('vs_code_shell_ok')) {
          const { done, value } = await reader.read();
          if (done) break;
          collected += decoder.decode(value, { stream: true });
        }
      } finally {
        clearTimeout(abortTimer);
        ac.abort();
      }
      assert.ok(collected.includes('vs_code_shell_ok'), `Expected live shell output, got: ${collected}`);

      const killRes = await apiRequest(baseUrl, 'DELETE', `/api/v1/terminal/sessions/${termId}`, { token });
      assert.equal(killRes.status, 200);
    });

    await test('Open VSX Live Marketplace search endpoint responds', async () => {
      const vsxRes = await apiRequest(baseUrl, 'GET', '/api/v1/extensions/marketplace/search?query=prettier&size=5', {
        token,
      });
      assert.equal(vsxRes.status, 200);
      assert.ok(Array.isArray(vsxRes.json.extensions));
    });

    await test('LLM config update activates API key & recovers from token-affordability 402 limit', async () => {
      let seenMaxTokens = [];
      const mockLlmServer = http.createServer((req, res) => {
        let bodyStr = '';
        req.on('data', (c) => {
          bodyStr += c.toString('utf8');
        });
        req.on('end', () => {
          const payload = JSON.parse(bodyStr || '{}');
          if (payload.messages?.some(message => message.content === 'Health check ping.')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
            return;
          }
          seenMaxTokens.push(payload.max_tokens);
          if (seenMaxTokens.length === 1) {
            res.writeHead(402, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  message:
                    'This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 1024.',
                },
              })
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      planSteps: ['Remove eval() from src/auth.ts'],
                      rootCauses: ['Unsafe dynamic eval execution'],
                      edits: [
                        {
                          path: './src/auth.ts',
                          rationale: 'Replace eval with strict token validation',
                          newContent: '```ts\nexport function verifyToken(input: string) {\n  return input.length > 0;\n}\n```',
                        },
                      ],
                      remainingRisks: [],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 60 },
            })
          );
        });
      });

      await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
      const mockPort = mockLlmServer.address().port;

      try {
        // Switch to local first, then verify updateLlmConfig with cloud/custom key switches back to auto
        await apiRequest(baseUrl, 'PUT', '/api/v1/ai/routing', {
          token,
          body: { aiRoutingMode: 'local' },
        });
        const cfgRes = await apiRequest(baseUrl, 'PUT', '/api/v1/auth/llm-config', {
          token,
          body: {
            provider: 'custom',
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            model: 'mock-coder',
            apiKey: 'sk-mock-1234567890',
          },
        });
        assert.equal(cfgRes.status, 200);
        assert.equal(cfgRes.json.session.llm.configured, true);
        assert.equal(cfgRes.json.session.llm.hasApiKey, true);
        assert.equal(cfgRes.json.session.aiRoutingMode, 'auto');

        const taskRes = await apiRequest(baseUrl, 'POST', '/api/v1/agent/tasks', {
          token,
          body: {
            projectId: createdProjectId,
            title: 'Verify token affordability retry and patch generation',
            description: 'Fix verifyToken in src/auth.ts',
            executionMode: 'approval',
            priority: 'high',
          },
        });
        assert.equal(taskRes.status, 201);
        assert.equal(taskRes.json.task.status, 'awaiting_approval');
        assert.equal(taskRes.json.task.changes.length, 1);
        assert.equal(taskRes.json.task.changes[0].filePath, 'src/auth.ts');
        assert.ok(!taskRes.json.task.changes[0].proposedContent.includes('```'));
        assert.equal(seenMaxTokens.length, 2);
        assert.ok(seenMaxTokens[1] < seenMaxTokens[0] && seenMaxTokens[1] <= 992);

        // Also verify analysis-only task (edits: []) completes cleanly instead of failing
        seenMaxTokens = [];
        const mockAnalysisServer = http.createServer((req, res) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const isChat = raw.includes('Explain the auth module');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: isChat
                        ? 'Plain Markdown summary: token validation checks live in `src/auth.ts`.'
                        : JSON.stringify({
                            planSteps: ['Reviewed src/auth.ts token checks'],
                            rootCauses: ['No immediate patch required; verified token length check.'],
                            edits: [],
                            remainingRisks: [],
                          }),
                    },
                  },
                ],
                usage: { prompt_tokens: 90, completion_tokens: 40 },
              })
            );
          });
        });
        await new Promise((resolve) => mockAnalysisServer.listen(0, '127.0.0.1', resolve));
        const analysisPort = mockAnalysisServer.address().port;
        try {
          await apiRequest(baseUrl, 'PUT', '/api/v1/auth/llm-config', {
            token,
            body: {
              provider: 'custom',
              baseUrl: `http://127.0.0.1:${analysisPort}/v1`,
              model: 'mock-coder',
              apiKey: 'sk-mock-1234567890',
            },
          });
          const analysisTaskRes = await apiRequest(baseUrl, 'POST', '/api/v1/agent/tasks', {
            token,
            body: {
              projectId: createdProjectId,
              title: 'Audit auth module',
              description: 'Review src/auth.ts without edits',
              executionMode: 'approval',
              priority: 'medium',
            },
          });
          assert.equal(analysisTaskRes.status, 201);
          assert.equal(analysisTaskRes.json.task.status, 'completed');
          assert.ok(analysisTaskRes.json.task.finalReport?.summary.includes('verified token length'));

          // Verify repoChat gracefully handles non-JSON Markdown replies from compatible models
          const rawChatRes = await apiRequest(baseUrl, 'POST', `/api/v1/projects/${createdProjectId}/chat`, {
            token,
            body: { message: 'Explain the auth module' },
          });
          assert.equal(rawChatRes.status, 200);
          assert.equal(rawChatRes.json.reply.provenance, 'online');
          assert.ok(rawChatRes.json.reply.content.includes('Plain Markdown summary'));

          // Verify Disconnect Key (clearKey: true) resets configured/hasApiKey state
          const clearRes = await apiRequest(baseUrl, 'PUT', '/api/v1/auth/llm-config', {
            token,
            body: { clearKey: true },
          });
          assert.equal(clearRes.status, 200);
          assert.equal(clearRes.json.session.llm.hasApiKey, false);
          assert.equal(clearRes.json.session.llm.configured, false);
        } finally {
          await new Promise((resolve) => mockAnalysisServer.close(resolve));
        }
      } finally {
        await new Promise((resolve) => mockLlmServer.close(resolve));
      }
    });

    await test('Supabase auth config & verification endpoints validate requests cleanly', async () => {
      const unauthCfgRes = await apiRequest(baseUrl, 'POST', '/api/v1/auth/supabase/config', {
        body: {
          supabaseUrl: 'https://example-project.supabase.co',
          supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example-anon-key-placeholder',
        },
      });
      assert.equal(unauthCfgRes.status, 401);

      const badCfgRes = await apiRequest(baseUrl, 'POST', '/api/v1/auth/supabase/config', {
        token,
        body: { supabaseUrl: 'https://evil-attacker.example.com', supabaseAnonKey: 'short' },
      });
      assert.equal(badCfgRes.status, 400);

      const goodCfgRes = await apiRequest(baseUrl, 'POST', '/api/v1/auth/supabase/config', {
        token,
        body: {
          supabaseUrl: 'https://example-project.supabase.co',
          supabaseAnonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example-anon-key-placeholder',
        },
      });
      assert.equal(goodCfgRes.status, 200);
      assert.equal(goodCfgRes.json.ok, true);
      assert.equal(goodCfgRes.json.supabase, 'connected');

      const missingRes = await apiRequest(baseUrl, 'POST', '/api/v1/auth/supabase/verify', {
        body: {},
      });
      assert.equal(missingRes.status, 400);

      const unconfRes = await apiRequest(baseUrl, 'POST', '/api/v1/auth/supabase/verify', {
        body: { accessToken: 'dummy-jwt' },
      });
      assert.ok([401, 503].includes(unconfRes.status));
    });

    await test('Security penetration defenses: SSRF, headers, origin guard, path protection, terminal sandbox & passcode lockout', async () => {
      // 1. Defensive security headers present on API/HTML responses
      const healthHeadersRes = await fetch(`${baseUrl}/api/v1/health`);
      assert.equal(healthHeadersRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(healthHeadersRes.headers.get('x-frame-options'), 'DENY');
      assert.ok((healthHeadersRes.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));

      // 2. Cross-origin browser API access blocked
      const crossOriginRes = await fetch(`${baseUrl}/api/v1/projects`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: 'https://evil.attacker.example',
        },
      });
      assert.equal(crossOriginRes.status, 403);

      // 3. SSRF blocking for cloud metadata, private RFC1918 LAN IPs, and preset domain pinning
      for (const badTarget of [
        { provider: 'custom', baseUrl: 'http://169.254.169.254/latest/meta-data', model: 'm', apiKey: 'k' },
        { provider: 'custom', baseUrl: 'http://192.168.1.10/v1', model: 'm', apiKey: 'k' },
        { provider: 'custom', baseUrl: 'http://0x7f000001/v1', model: 'm', apiKey: 'k' },
        { provider: 'openai', baseUrl: 'https://evil.attacker.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test123' },
      ]) {
        const ssrfRes = await apiRequest(baseUrl, 'POST', '/api/v1/auth/test-llm', {
          token,
          body: badTarget,
        });
        assert.equal(ssrfRes.status, 400);
      }

      // 4. Sensitive workspace file write protection (.env, .git/hooks, Windows device names)
      for (const badPath of ['.env', '.git/hooks/pre-commit', 'CON', '.ssh/authorized_keys']) {
        const fileRes = await apiRequest(baseUrl, 'PUT', `/api/v1/projects/${createdProjectId}/files`, {
          token,
          body: { path: badPath, content: 'malicious' },
        });
        assert.equal(fileRes.status, 400);
      }

      // 5. Terminal sandbox: block destructive commands, external cwd escape, and strip env secrets
      const badCmdRes = await apiRequest(baseUrl, 'POST', '/api/v1/terminal/exec', {
        token,
        body: { command: 'rm -rf /' },
      });
      assert.equal(badCmdRes.status, 403);

      const outsideCwd = path.parse(process.cwd()).root;
      const escRes = await apiRequest(baseUrl, 'POST', '/api/v1/terminal/exec', {
        token,
        body: { command: 'cd ..', cwd: outsideCwd },
      });
      assert.equal(escRes.status, 403);

      // 6. Local profile passcode brute-force lockout after 5 bad guesses
      const lockedProfRes = await apiRequest(baseUrl, 'POST', '/api/v1/local-profiles', {
        body: { displayName: 'Locked User', passcode: '998877', autoUnlock: false },
      });
      assert.equal(lockedProfRes.status, 201);
      const lockedId = lockedProfRes.json.profile.id;
      for (let i = 0; i < 5; i++) {
        const failUnlock = await apiRequest(baseUrl, 'POST', `/api/v1/local-profiles/${lockedId}/unlock`, {
          body: { passcode: '000000' },
        });
        assert.equal(failUnlock.status, 401);
      }
      const lockedOut = await apiRequest(baseUrl, 'POST', `/api/v1/local-profiles/${lockedId}/unlock`, {
        body: { passcode: '998877' },
      });
      assert.equal(lockedOut.status, 401);
      assert.ok(lockedOut.json.error.includes('Too many failed passcode attempts'));
      await apiRequest(baseUrl, 'DELETE', `/api/v1/local-profiles/${lockedId}`, { token });
    });

    await test('State persists cleanly to writable %APPDATA%-equivalent directory & Logout revokes session', async () => {
      const stateFile = path.join(tmpDataDir, 'devmind-state.json');
      assert.ok(fs.existsSync(stateFile), 'devmind-state.json not written to DEVMIND_DATA_DIR');
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.ok(Array.isArray(parsed.projects) && parsed.projects.some((p) => p.id === createdProjectId));

      const logout = await apiRequest(baseUrl, 'POST', '/api/v1/auth/logout', { token });
      assert.equal(logout.status, 200);

      const afterLogout = await apiRequest(baseUrl, 'GET', '/api/v1/projects', { token });
      assert.equal(afterLogout.status, 401);
    });
  } finally {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
    if (localWorkspacePath) {
      fs.rmSync(localWorkspacePath, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('[E2E Suite Fatal Error]', err);
  process.exit(1);
});
