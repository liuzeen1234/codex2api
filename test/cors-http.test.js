import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/server.js';
import { config } from '../src/config.js';
import { Observability } from '../src/observability.js';

test('CORS preflight supports browser JSON, multipart, authorization and private-network requests without bypassing API auth', async () => {
  const saved = { origins: config.corsOrigins, key: config.apiKey };
  app.locals.monitor = new Observability({ persist: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const origin = 'https://image-client.example';
  try {
    config.corsOrigins = ['*'];
    config.apiKey = 'cors-test-key';
    for (const route of ['/v1/images/edits', '/v1/images/generations', '/v1/chat/completions', '/v1/models']) {
      const response = await fetch(base + route, { method: 'OPTIONS', headers: {
        Origin: origin,
        'Access-Control-Request-Method': route.endsWith('models') ? 'GET' : 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,x-client-tag',
        'Access-Control-Request-Private-Network': 'true',
      } });
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('access-control-allow-origin'), '*');
      assert.equal(response.headers.get('access-control-allow-private-network'), 'true');
      assert.equal(response.headers.get('access-control-allow-headers'), 'authorization,content-type,x-client-tag');
      assert.match(response.headers.get('access-control-allow-methods'), /POST/);
      assert.equal(response.headers.get('access-control-max-age'), '600');
      assert.equal(response.headers.get('access-control-allow-credentials'), null);
      assert.match(response.headers.get('vary'), /Access-Control-Request-Headers/);
      assert.equal(await response.text(), '');
    }
    const denied = await fetch(`${base}/v1/models`, { headers: { Origin: origin } });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('access-control-allow-origin'), '*');
    assert.equal(denied.headers.get('access-control-expose-headers'), 'X-Request-Id');
    assert.ok(denied.headers.get('x-request-id'));
    const malformed = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' }, body: '{invalid',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.headers.get('access-control-allow-origin'), '*');
    const form = new FormData(); form.set('prompt', 'No image: validation only, no model invocation.');
    const multipart = await fetch(`${base}/v1/images/analyze`, {
      method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${config.apiKey}` }, body: form,
    });
    assert.equal(multipart.status, 400);
    assert.match((await multipart.json()).error.message, /At least one image/);
    assert.equal(multipart.headers.get('access-control-allow-origin'), '*');
    const staticFile = await fetch(`${base}/lan-client-prompt.txt`, { headers: { Origin: origin } });
    assert.equal(staticFile.status, 200);
    assert.equal(staticFile.headers.get('access-control-allow-origin'), '*');
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);

    config.corsOrigins = [origin];
    const exact = await fetch(`${base}/v1/models`, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'GET',
    } });
    assert.equal(exact.status, 204);
    assert.equal(exact.headers.get('access-control-allow-origin'), origin);
    assert.equal(exact.headers.get('access-control-allow-private-network'), null);
    for (const method of ['GET', 'OPTIONS']) {
      const other = await fetch(`${base}/v1/models`, { method, headers: {
        Origin: 'https://other.example', 'Access-Control-Request-Method': 'GET',
      } });
      assert.equal(other.status, 403);
      assert.equal(other.headers.get('access-control-allow-origin'), null);
      assert.equal((await other.json()).error.code, 'CORS_ORIGIN_DENIED');
    }
    const badMethod = await fetch(`${base}/v1/models`, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'DELETE',
    } });
    assert.equal(badMethod.status, 405);
    config.corsOrigins = [];
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Origin: origin } })).status, 403);
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Origin: base } })).status, 401);
    // Origin-less clients still follow the existing API key policy.
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
  } finally {
    config.corsOrigins = saved.origins; config.apiKey = saved.key;
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
