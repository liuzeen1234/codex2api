import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { app } from '../src/server.js';
import { config } from '../src/config.js';
import { createImages } from '../src/image-service.js';
import { Observability } from '../src/observability.js';

test('generated URL uses the configured base and serves the image with CORS without API credentials', async () => {
  const root = await fs.mkdtemp(path.join(config.dataDir, 'jobs', 'url-test-'));
  const file = path.join(root, 'result-1.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await fs.writeFile(file, png);
  app.locals.monitor = new Observability({ persist: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const saved = { key: config.apiKey, origins: config.corsOrigins };
  try {
    config.apiKey = 'image-url-test-key';
    config.corsOrigins = ['*'];
    const result = await createImages({ prompt: 'stub only', response_format: 'url' }, {
      probe: async () => ({ supported: true }),
      run: async () => ({ jobDir: root, files: [file], text: 'stub output' }),
    });
    const imagePath = `/files/${path.basename(root)}/result-1.png`;
    assert.equal(result.data[0].url, `${config.publicBaseUrl}${imagePath}`);
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { Origin: 'https://posewear.example' };
    const response = await fetch(base + new URL(result.data[0].url).pathname, { headers });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^image\/png/);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    const preflight = await fetch(base + imagePath, { method: 'OPTIONS', headers: {
      ...headers, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true',
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
    assert.equal((await fetch(`${base}/api/ops/overview`)).status, 401);
    const overview = await (await fetch(`${base}/api/ops/overview`, { headers: { Authorization: `Bearer ${config.apiKey}` } })).json();
    assert.equal(overview.service.publicBaseUrl, config.publicBaseUrl);
  } finally {
    config.apiKey = saved.key;
    config.corsOrigins = saved.origins;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.unlink(file);
    await fs.rmdir(root);
  }
});
