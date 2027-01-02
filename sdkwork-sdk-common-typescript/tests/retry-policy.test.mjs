import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

import {
  ServerError,
  createBaseHttpClient,
  isHttpMethodRetryable,
  withRetry,
} from '../dist/index.js';

test('idempotent methods are retryable by default and POST/PATCH are not', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'get']) {
    assert.equal(isHttpMethodRetryable(method), true, `${method} should be retryable`);
  }
  for (const method of ['POST', 'PATCH', 'post']) {
    assert.equal(isHttpMethodRetryable(method), false, `${method} must not retry by default`);
  }
});

test('withRetry never replays a POST or PATCH failure unless explicitly opted in', async () => {
  for (const method of ['POST', 'PATCH']) {
    let calls = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls += 1;
            throw new ServerError('boom', 500);
          },
          { maxRetries: 3, retryDelay: 1 },
          method,
        ),
      ServerError,
    );
    assert.equal(calls, 1, `${method} must fail after one attempt`);
  }

  for (const method of ['GET', 'PUT', 'DELETE']) {
    let calls = 0;
    const value = await withRetry(
      async () => {
        calls += 1;
        if (calls === 1) {
          throw new ServerError('boom', 500);
        }
        return 'ok';
      },
      { maxRetries: 3, retryDelay: 1 },
      method,
    );
    assert.equal(value, 'ok');
    assert.equal(calls, 2, `${method} should retry once`);
  }

  let postedCalls = 0;
  const optedIn = await withRetry(
    async () => {
      postedCalls += 1;
      if (postedCalls === 1) {
        throw new ServerError('boom', 500);
      }
      return 'ok';
    },
    { maxRetries: 2, retryDelay: 1, retryableMethods: ['POST'] },
    'POST',
  );
  assert.equal(optedIn, 'ok');
  assert.equal(postedCalls, 2, 'explicit retryableMethods opt-in must allow POST retries');
});

test('legacy generated clients without a method argument never replay POST/PATCH failures', async () => {
  const counts = { post: 0, patch: 0, get: 0 };
  const server = createServer((request, response) => {
    if (request.method === 'POST') counts.post += 1;
    else if (request.method === 'PATCH') counts.patch += 1;
    else counts.get += 1;
    if (request.method === 'GET' && counts.get > 1) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: 0, data: { ok: true } }));
      return;
    }
    response.writeHead(500, { 'content-type': 'application/problem+json' });
    response.end(JSON.stringify({ code: 50001, status: 500, title: 'Internal error' }));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const client = createBaseHttpClient({
      baseUrl: `http://127.0.0.1:${port}`,
      logger: { level: 'silent' },
      retry: { maxRetries: 2, retryDelay: 1 },
    });

    // This is the exact call shape emitted by previously generated SDKs:
    // `withRetry(() => execute(...), { maxRetries: 3 })` with no method.
    await assert.rejects(() =>
      withRetry(
        () => client.execute({ url: '/registrations', method: 'POST', body: { username: 'u' } }),
        { maxRetries: 3, retryDelay: 1 },
      ),
    );
    assert.equal(counts.post, 1, 'legacy POST wrapper must not replay after a 500');

    await assert.rejects(() =>
      withRetry(
        () => client.execute({ url: '/registrations', method: 'PATCH', body: { username: 'u' } }),
        { maxRetries: 3, retryDelay: 1 },
      ),
    );
    assert.equal(counts.patch, 1, 'legacy PATCH wrapper must not replay after a 500');

    const result = await withRetry(
      () => client.execute({ url: '/health', method: 'GET' }),
      { maxRetries: 3, retryDelay: 1 },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(counts.get, 2, 'legacy GET wrapper keeps retrying transient failures');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('BaseHttpClient does not replay a failed POST and still retries a GET', async () => {
  const counts = { post: 0, get: 0 };
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      counts.post += 1;
      response.writeHead(500, { 'content-type': 'application/problem+json' });
      response.end(JSON.stringify({ code: 50001, status: 500, title: 'Internal error' }));
      return;
    }
    counts.get += 1;
    if (counts.get === 1) {
      response.writeHead(500, { 'content-type': 'application/problem+json' });
      response.end(JSON.stringify({ code: 50001, status: 500, title: 'Internal error' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ code: 0, data: { ok: true } }));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const client = createBaseHttpClient({
      baseUrl: `http://127.0.0.1:${port}`,
      logger: { level: 'silent' },
      retry: { maxRetries: 2, retryDelay: 1 },
    });

    await assert.rejects(() => client.post('/registrations', { username: 'u' }));
    assert.equal(counts.post, 1, 'POST must not be replayed after a 500');

    assert.deepEqual(await client.get('/health'), { ok: true });
    assert.equal(counts.get, 2, 'GET should still retry a transient 500');
  } finally {
    server.close();
    await once(server, 'close');
  }
});
