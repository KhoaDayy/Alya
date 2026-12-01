import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('router check verifies health before calling the DeepInfra route directly', async (t) => {
  const requests = [];
  let healthy = true;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      tokenSaver: request.headers['x-9router-token-saver'],
      body: body ? JSON.parse(body) : null,
    });
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/health') {
      response.end(JSON.stringify({ ok: healthy }));
    } else {
      response.end(JSON.stringify({
        model: 'tencent/Hy4-flash',
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        choices: [{ message: { content: 'OK' } }],
      }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const check = () => run(process.execPath, ['dist/llm/check-router.js'], {
    env: {
      ...process.env,
      AI_API_KEY: 'mock-alya-key',
      AI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      AI_CHAT_MODEL: 'deepinfra/tencent/Hy4-flash',
      SQLITE_PATH: ':memory:',
    },
    timeout: 5_000,
  });
  const { stdout } = await check();
  assert.match(stdout, /deepinfra\/tencent\/Hy4-flash/);
  assert.deepEqual(requests.map(({ method, path }) => [method, path]), [
    ['GET', '/api/health'],
    ['POST', '/v1/chat/completions'],
  ]);
  assert.equal(requests[0].authorization, undefined);
  assert.equal(requests[1].authorization, 'Bearer mock-alya-key');
  assert.equal(requests[1].tokenSaver, 'off');
  assert.equal(requests[1].body.model, 'deepinfra/tencent/Hy4-flash');
  assert.equal(requests[1].body.reasoning_effort, 'none');
  assert.equal(requests[1].body.max_tokens, 32);

  healthy = false;
  requests.length = 0;
  await assert.rejects(check(), { code: 1, stderr: /9router chưa sẵn sàng/ });
  assert.deepEqual(requests.map(({ path }) => path), ['/api/health']);
});
