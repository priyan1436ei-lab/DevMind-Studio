// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Controlled integration tests, not claims of live commercial-provider access.
// Build the production server independently to avoid stale/shared build artifacts.
const directory = await mkdtemp(path.join(fileURLToPath(new URL('..', import.meta.url)), 'devmind-provider-matrix-'));
Object.assign(process.env, { DEVMIND_EMBEDDED: '1', NODE_ENV: 'production', DEVMIND_DATA_DIR: directory });
const nonce = randomUUID();
const apiKey = `matrix-key-${nonce}`;
const model = 'matrix-model';
const answer = `Provider transfer verified: வணக்கம் ${nonce}`;
const objective = `Update matrix greeting ${nonce}`;
const replacement = `export const greeting = ${JSON.stringify(answer)};\n`;
const seen = [];
let rejection = 0;
let app;
let token;
let apiRoot;

const fixture = http.createServer(async (req, res) => {
  const json = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
  try {
    const url = new URL(req.url, 'http://localhost');
    const protocol = url.pathname.split('/')[1];
    const authorized = protocol === 'anthropic' ? req.headers['x-api-key'] === apiKey
      : protocol === 'gemini' ? req.headers['x-goog-api-key'] === apiKey || url.searchParams.get('key') === apiKey
      : req.headers.authorization === `Bearer ${apiKey}`;
    if (!authorized || rejection === 401) return json(401, { error: { message: 'Invalid API key' } });
    if (rejection) return json(rejection, { error: { message: rejection === 404 ? 'Model not found' : 'Rate limit reached' } });
    if (req.method === 'GET' && url.pathname.endsWith('/models')) {
      seen.push({ protocol, discovery: true });
      return json(200, protocol === 'gemini'
        ? { models: [{ name: `models/${model}`, displayName: 'Matrix model', supportedGenerationMethods: ['generateContent'] }] }
        : { data: [{ id: model, type: 'model', object: 'model', display_name: 'Matrix model' }] });
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const prompt = JSON.stringify(body);
    seen.push({ protocol, path: url.pathname, body });
    assert.equal(req.method, 'POST');
    if (protocol === 'anthropic') {
      assert.ok(url.pathname.endsWith('/messages'));
      assert.equal(req.headers['anthropic-version'], '2023-06-01');
      assert.ok(Array.isArray(body.messages));
      assert.equal(body.model, model);
    } else if (protocol === 'gemini') {
      assert.ok(url.pathname.endsWith(`/models/${model}:generateContent`));
      assert.ok(Array.isArray(body.contents));
    } else if (protocol === 'responses') {
      assert.ok(url.pathname.endsWith('/responses'));
      assert.ok(body.input);
      assert.equal(body.model, model);
    } else {
      assert.ok(url.pathname.endsWith('/chat/completions'));
      assert.ok(Array.isArray(body.messages));
      assert.equal(body.model, model);
    }
    const text = prompt.includes(objective)
      ? JSON.stringify({ planSteps: ['Update greeting'], rootCauses: [], remainingRisks: [], edits: [{ filePath: 'greeting.ts', rationale: 'Requested greeting', newContent: replacement }] })
      : prompt.includes(nonce) ? JSON.stringify({ answerMarkdown: answer, citations: [] }) : 'OK';
    if (protocol === 'anthropic') return json(200, { model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 } });
    if (protocol === 'gemini') return json(200, { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 } });
    if (protocol === 'responses') return json(200, { model, status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 10 } });
    json(200, { model, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
  } catch (error) {
    json(500, { error: { message: `Fixture assertion: ${error.message}` } });
  }
});

async function request(route, method = 'GET', body, status = 200) {
  const response = await fetch(apiRoot + route, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000) });
  const payload = await response.json();
  assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(payload)}`);
  assert.ok(!JSON.stringify(payload).includes(apiKey), 'API response leaked fixture credential');
  return payload;
}

try {
  await build({ entryPoints: ['server.ts'], outfile: path.join(directory, 'server.cjs'), bundle: true, platform: 'node', target: 'node20', format: 'cjs', external: ['vite', 'node-pty'], define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent' });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const { startServer } = await import(pathToFileURL(path.join(directory, 'server.cjs')).href);
  const started = await startServer({ port: 0, host: '127.0.0.1', dataDir: directory, distDir: path.resolve('dist') });
  app = started.server;
  apiRoot = `http://127.0.0.1:${started.port}/api/v1`;
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const matrix = [
    { provider: 'custom', protocol: 'openai', baseUrl: `${origin}/openai/v1` },
    { provider: 'custom-anthropic', protocol: 'anthropic', baseUrl: `${origin}/anthropic/v1` },
    { provider: 'custom-gemini', protocol: 'gemini', baseUrl: `${origin}/gemini/v1beta` },
    { provider: 'custom-responses', protocol: 'responses', baseUrl: `${origin}/responses/v1` },
  ];
  for (const entry of matrix) {
    const config = { provider: entry.provider, baseUrl: entry.baseUrl, apiKey, model };
    token = undefined;
    const login = await request('/auth/login', 'POST', { ...config, displayName: 'Provider Matrix' }, 201);
    token = login.token;
    assert.ok(token);
    assert.equal(login.session.llm.provider, entry.provider);
    const saved = await request('/auth/llm-config', 'PUT', { ...config, apiKey: '' });
    assert.equal(saved.session.llm.configured, true, 'Blank key should reuse same-provider saved credential');
    const discovery = await request('/auth/models', 'POST', { ...config, apiKey: '' });
    assert.ok(discovery.models.some(item => (typeof item === 'string' ? item : item.id) === model), 'Configured provider model should be discoverable');
    assert.ok(seen.some(item => item.protocol === entry.protocol && item.discovery), 'Discovery must reach the configured provider');
    const project = (await request('/projects', 'POST', { name: entry.provider, files: [{ path: 'greeting.ts', content: 'export const greeting = "Hello";\n' }] }, 201)).project;
    const chat = await request(`/projects/${project.id}/chat`, 'POST', { message: `Explain greeting ${nonce}` });
    assert.equal(chat.reply.content, answer);
    assert.equal(chat.reply.modelUsed, `${entry.provider}/${model}`);
    const { task } = await request('/agent/tasks', 'POST', { projectId: project.id, description: objective, title: 'Matrix greeting', executionMode: 'approval' }, 201);
    assert.equal(task.status, 'awaiting_approval', task.errorMessage);
    assert.equal(task.changes[0].proposedContent, replacement);
    assert.ok(seen.some(item => item.protocol === entry.protocol && item.body && JSON.stringify(item.body).includes(objective) && JSON.stringify(item.body).includes('greeting.ts')), 'Agent must send workspace context to the provider');
    for (const failure of [401, 404, 429]) {
      rejection = failure;
      const failed = await request('/auth/llm-config', 'PUT', { ...config, model: `rejected-model-${failure}`, ...(failure === 401 ? { apiKey: 'rejected-credential' } : {}) }, 400);
      assert.match(failed.error, new RegExp(String(failure)));
      rejection = 0;
      const current = (await request('/auth/session')).session;
      assert.equal(current.llm.provider, entry.provider);
      assert.equal(current.llm.model, model);
      assert.equal(current.llm.configured, true);
    }
    const recovered = await request('/auth/test-llm', 'POST', { ...config, apiKey: '' });
    assert.equal(recovered.ok, true, 'Original credential must survive rejected configuration');
    const cleared = await request('/auth/llm-config', 'PUT', { clearKey: true });
    assert.equal(cleared.session.llm.configured, false);
    await request('/auth/logout', 'POST');
    await request('/auth/session', 'GET', undefined, 401);
    console.log(`PASS ${entry.provider}: login, saved-key reuse, discovery, exact chat/agent transfer, 401/404/429 preservation, reconnect, reset and logout`);
  }
  console.log('PASS provider matrix: all four controlled wire protocols; no live provider credentials used.');
} finally {
  rejection = 0;
  for (const server of [app, fixture].filter(Boolean)) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await rm(directory, { recursive: true, force: true });
}
