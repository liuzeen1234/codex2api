import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app } from '../src/server.js';
import { appServer } from '../src/app-server.js';
import { config } from '../src/config.js';
import { Observability } from '../src/observability.js';

test('model discovery preserves auth, refreshes metadata, and tolerates a broken cache in both backends', async () => {
  const saved = { home: config.codexHome, enabled: config.appServerEnabled, model: config.codexModel, key: config.apiKey, list: appServer.listModels };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex2api-models-'));
  app.locals.monitor = new Observability({ persist: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    config.codexHome = root;
    config.appServerEnabled = true;
    config.apiKey = 'models-test-key';
    appServer.listModels = async () => [{ model: 'test-model', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }];
    const writeCache = context => fs.writeFile(path.join(root, 'models_cache.json'), JSON.stringify({
      fetched_at: new Date().toISOString(), models: [{ slug: 'test-model', context_window: context, effective_context_window_percent: 95 }],
    }));
    const get = () => fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${config.apiKey}` } });
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    await writeCache(10000);
    const response = await get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const first = await response.json();
    assert.equal(first.data[0].context_window, 10000);
    assert.equal(first.data[0].effective_context_window, 9500);
    assert.equal(first.data[0].max_output_tokens, null);
    assert.equal(first.context_management.strategy, 'client_managed');
    await writeCache(20000);
    assert.equal((await (await get()).json()).data[0].context_window, 20000);
    await fs.writeFile(path.join(root, 'models_cache.json'), '{incomplete');
    const broken = await (await get()).json();
    assert.equal(broken.data[0].context_window, null);
    assert.equal(broken.data[0].capacity_metadata.cache_status, 'invalid');
    assert.ok(!JSON.stringify(broken).includes(root));
    config.appServerEnabled = false;
    config.codexModel = 'test-model';
    const fallback = await (await get()).json();
    assert.equal(fallback.data[0].id, 'test-model');
    assert.equal(fallback.data[0].context_window, null);
    assert.deepEqual(fallback.data[0].reasoning_efforts, []);
  } finally {
    config.codexHome = saved.home; config.appServerEnabled = saved.enabled;
    config.codexModel = saved.model; config.apiKey = saved.key; appServer.listModels = saved.list;
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
