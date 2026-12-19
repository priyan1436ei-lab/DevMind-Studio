// SPDX-License-Identifier: MIT
// Copyright (c) 2026 DevMind Systems
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Runs against the same production server bundle used by Electron. No paid API key needed.
const dataDir = await mkdtemp(path.join(tmpdir(), 'devmind-provider-test-'));
Object.assign(process.env, { DEVMIND_EMBEDDED: '1', NODE_ENV: 'production', DEVMIND_DATA_DIR: dataDir });
const nonce = randomUUID();
const apiKey = 'fixture-' + randomUUID();
const model = 'fixture-model';
const firstDelta = 'வணக்கம் ';
const answer = firstDelta + nonce;
let releaseStream;
const firstDeltaReceived = new Promise(resolve => { releaseStream = resolve; });
const objective = 'Review greeting ' + nonce;
const replacement = 'export const greeting = "Hello ' + nonce + '";\n';
const requests = [];
const fixture = http.createServer(async (req, res) => {
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== 'Bearer ' + apiKey) {
    return json(401, { error: { message: 'Incorrect API key' } });
  }
  let body = '';
  for await (const part of req) body += part;
  const payload = JSON.parse(body);
  if (payload.model === 'invalid-shape') return json(200, { temperature: 22 });
  if (req.url !== '/v1/chat/completions' || payload.model !== model) {
    return json(404, { error: { message: 'Unknown route/model' } });
  }
  const content = payload.messages.at(-1).content;
  requests.push(content);
  if (payload.stream && content.includes(nonce)) {
    const frame = value => 'data: ' + JSON.stringify({ choices: [{ delta: { content: value } }] }) + '\r\n\r\n';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const bytes = Buffer.from(frame(firstDelta));
    const split = bytes.indexOf(Buffer.from(firstDelta)) + 1;
    res.write(bytes.subarray(0, split));
    await new Promise(resolve => setImmediate(resolve));
    res.write(bytes.subarray(split));
    // A buffering proxy would deadlock here and hit the request deadline.
    await firstDeltaReceived;
    res.end(frame(nonce) + 'data: [DONE]\r\n\r\n');
    return;
  }
  const text = content.includes(objective)
    ? JSON.stringify({ planSteps: ['Update greeting'], rootCauses: [], remainingRisks: [],
        edits: [{ filePath: 'greeting.ts', rationale: 'Requested greeting', newContent: replacement }] })
    : content.includes(nonce) ? JSON.stringify({ answerMarkdown: answer, citations: [] }) : 'OK';
  json(200, { model, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
});
let app;
let eventAbort;
try {
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const { startServer } = await import('../dist-server/server.cjs');
  const { server, port } = await startServer({ port: 0, host: '127.0.0.1', dataDir, distDir: path.resolve('dist') });
  app = server;
  const root = 'http://127.0.0.1:' + port + '/api/v1';
  let token;
  async function request(route, method = 'GET', body, expected = 200) {
    const res = await fetch(root + route, { method, headers: {
      'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token })
    }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(12000) });
    const result = await res.json();
    assert.equal(res.status, expected, route + ': ' + (result.error || res.status));
    return result;
  }
  const config = { provider: 'custom', apiKey, model, baseUrl: 'http://127.0.0.1:' + fixture.address().port + '/v1' };
  const rejectedLogin = await request('/auth/login', 'POST', { ...config, apiKey: 'wrong' }, 400);
  assert.ok(!rejectedLogin.token, 'Invalid provider must not create a connected session');
  const verifiedLogin = await request('/auth/login', 'POST', { ...config, displayName: 'Verified' }, 201);
  assert.ok(verifiedLogin.token);
  assert.ok(!JSON.stringify(verifiedLogin).includes(apiKey), 'Login must redact provider credentials');
  token = (await request('/auth/login', 'POST', { displayName: 'Fixture', localWorkspaceOnly: true }, 201)).token;
  assert.ok(token);
  assert.equal((await request('/auth/test-llm', 'POST', config)).replyPreview, 'OK');
  const wrongKey = await request('/auth/test-llm', 'POST', { ...config, apiKey: 'wrong' }, 400);
  assert.match(wrongKey.error, /key|401|auth/i);
  const settings = await request('/auth/llm-config', 'PUT', config);
  assert.ok(!JSON.stringify(settings).includes(apiKey));
  const savedKey = await request('/auth/test-llm', 'POST', { ...config, apiKey: '' });
  assert.equal(savedKey.ok, true);
  const project = (await request('/projects', 'POST', { name: 'Fixture', files: [
    { path: 'greeting.ts', content: 'export const greeting = "Hello";\n' }
  ] }, 201)).project;

  eventAbort = new AbortController();
  const events = await fetch(root + '/events', { headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.any([eventAbort.signal, AbortSignal.timeout(15000)]) });
  assert.equal(events.status, 200);
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let log = '';
  async function observe(type) {
    while (true) {
      for (const line of log.split('\n\n').slice(0, -1)) {
        if (!line.startsWith('data: ')) continue;
        const evt = JSON.parse(line.slice(6));
        if (evt.type === type && evt.projectId === project.id) return;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, 'Sync stream ended before ' + type);
      log += value;
    }
  }
  const chat = await fetch(root + '/projects/' + project.id + '/chat/stream', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ message: 'Explain greeting ' + nonce }), signal: AbortSignal.timeout(12000) });
  assert.match(chat.headers.get('content-type') || '', /text\/event-stream/);
  const frames = [];
  let buffer = '';
  for await (const fragment of chat.body.pipeThrough(new TextDecoderStream())) {
    buffer += fragment;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines.filter(line => line.startsWith('data: '))) {
      const frame = JSON.parse(line.slice(6));
      frames.push(frame);
      if (frame.type === 'chunk' && frame.token === firstDelta) releaseStream();
    }
  }
  assert.deepEqual(frames.filter(f => f.type === 'chunk').map(f => f.token), [firstDelta, nonce]);
  assert.equal(frames.filter(f => f.type === 'chunk').map(f => f.token).join(''), answer);
  const reply = frames.find(f => f.type === 'done')?.reply;
  assert.equal(reply?.content, answer);
  assert.equal(reply?.modelUsed, 'custom/' + model);
  await observe('chat_updated');
  console.log('PASS: provider key verification, credential reuse, chat data and live chat event');

  const { task } = await request('/agent/tasks', 'POST', { projectId: project.id, description: objective,
    title: 'Review greeting', executionMode: 'approval' }, 201);
  assert.equal(task.status, 'awaiting_approval', task.errorMessage);
  assert.equal(task.modelName, model);
  assert.equal(task.changes[0].proposedContent, replacement);
  assert.ok(requests.some(content => content.includes(objective) && content.includes('greeting.ts')));
  await observe('task_updated');
  console.log('PASS: agent sends repository context, receives unique patch and publishes live task event');
  const decide = (t, decision, status = 200) => request(
    '/approvals/' + t.approvals[0].id + '/decision', 'POST', { decision }, status);
  const save = content => request('/projects/' + project.id + '/files', 'PUT', { path: 'greeting.ts', content });
  const propose = async () => (await request('/agent/tasks', 'POST', {
    projectId: project.id, description: objective, title: 'Retry', executionMode: 'approval'
  }, 201)).task;
  const contentOf = response => response.project.files.find(f => f.path === 'greeting.ts').content;
  await decide(task, undefined, 400);
  await decide(task, 'unknown', 400);
  await save('manual edit');
  assert.match((await decide(task, 'approve', 400)).error, /changed since preview/);
  assert.equal(contentOf(await decide(task, 'reject')), 'manual edit');
  await decide(task, 'approve', 400);
  const retry = await propose();
  assert.equal(contentOf(await decide(retry, 'approve')), replacement);
  const undo = status => request('/agent/tasks/' + retry.id + '/rollback', 'POST', {}, status);
  await save('later edit');
  assert.match((await undo(400)).error, /Rollback stopped/);
  await save(replacement);
  assert.equal(contentOf(await undo(200)), 'manual edit');
  await save('after restore');
  assert.match((await undo(400)).error, /already restored/);
  assert.equal(contentOf(await decide(await propose(), 'reject')), 'after restore');
  console.log('PASS: explicit decisions, stale previews, manual edits and one-time rollback');

  const invalid = await request('/auth/test-llm', 'POST', { ...config, model: 'invalid-shape' }, 400);
  assert.ok(invalid.error);
  await request('/auth/llm-config', 'PUT', { ...config, model: 'invalid-shape' }, 400);
  const current = await request('/auth/session');
  assert.equal(current.session.llm.model, model);
  console.log('PASS: non-model JSON response rejected during verification');
} finally {
  releaseStream();
  eventAbort?.abort();
  for (const server of [app, fixture].filter(Boolean)) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await rm(dataDir, { recursive: true, force: true });
}
