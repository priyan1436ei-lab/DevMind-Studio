import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ModelGateway } from '../server/modelGateway.ts';

test('personal local API discovers a model and routes a keyless chat probe', async t => {
  const requests = [];
  const model = 'my-local-model';
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, req.headers.authorization, body && JSON.parse(body).model]);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/models'
      ? { data: [{ id: model }] }
      : { choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const config = { provider: 'custom', model, configured: true, apiKey: '',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' };
  const gateway = new ModelGateway();
  assert.deepEqual(await gateway.listModels(config), [model]);
  assert.equal((await gateway.testConnection(config)).replyPreview, 'OK');
  assert.deepEqual(requests, [
    ['GET', '/v1/models', undefined, ''],
    ['POST', '/v1/chat/completions', undefined, model],
  ]);
});
