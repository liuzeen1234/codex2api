import test from 'node:test';
import assert from 'node:assert/strict';
import { modelCatalog, readModelCache } from '../src/model-catalog.js';

const now = Date.parse('2026-11-20T01:00:00Z');
const model = {
  model: 'sample', displayName: 'Sample', inputModalities: ['text'],
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
};
const cacheData = {
  fetched_at: new Date(now - 1000).toISOString(),
  identity: 'PRIVATE_IDENTITY',
  models: [{ slug: 'sample', context_window: 500000, max_context_window: 872000,
    effective_context_window_percent: 95, default_reasoning_level: 'low',
    base_instructions: 'PRIVATE_INSTRUCTIONS' }, { slug: 'hidden', context_window: 1000 }],
};
const readCache = data => readModelCache({ codexHome: 'test-home', now, read: async () => JSON.stringify(data) });

test('catalog enriches only visible models, computes advisory budget and keeps unknown output limit null', async () => {
  const result = modelCatalog([model], await readCache(cacheData));
  assert.equal(result.data.length, 1);
  const item = result.data[0];
  assert.equal(item.context_window, 500000);
  assert.equal(item.max_context_window, 872000);
  assert.equal(item.effective_context_window, 475000);
  assert.equal(item.max_output_tokens, null);
  assert.equal(item.default_reasoning_effort, 'low');
  assert.equal(item.capacity_metadata.sources.context_window, 'codex_model_cache');
  assert.equal(item.capacity_metadata.sources.max_output_tokens, null);
  assert.equal(item.capacity_metadata.scope, 'model_catalog_reference');
  assert.equal(result.context_management.compact_endpoint, null);
  assert.equal(result.context_management.output_token_limit_supported, false);
  assert.equal(result.context_management.automatic_history_truncation, false);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'));
  assert.ok(!JSON.stringify(result).includes('hidden'));
});

test('missing, stale, invalid and unreadable caches degrade safely without taking down model discovery', async () => {
  const cases = [
    await readModelCache({ codexHome: '' }),
    await readCache({ ...cacheData, fetched_at: new Date(now - 86400001).toISOString() }),
    await readCache({ ...cacheData, fetched_at: new Date(now + 3600000).toISOString() }),
    await readCache({ models: [] }),
    await readModelCache({ codexHome: 'x', read: async () => '{broken' }),
    await readModelCache({ codexHome: 'x', read: async () => { throw Object.assign(new Error('secret path'), { code: 'EACCES' }); } }),
    await readModelCache({ codexHome: 'x', read: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }),
    await readCache(null),
  ];
  assert.deepEqual(cases.map(cache => cache.status), ['missing', 'stale', 'invalid', 'invalid', 'invalid', 'unavailable', 'missing', 'invalid']);
  for (const cache of cases) {
    const item = modelCatalog([model], cache).data[0];
    assert.equal(item.id, 'sample');
    assert.equal(item.context_window, null);
    assert.equal(item.effective_context_window, null);
    assert.equal(item.max_output_tokens, null);
  }
});

test('live model fields override cache and new models remain selectable without guessed capacity', async () => {
  const cache = await readCache(cacheData);
  const [item, added] = modelCatalog([
    { ...model, contextWindow: 200000, maxOutputTokens: 8000, defaultReasoningEffort: 'high' },
    { model: 'new-model' },
  ], cache).data;
  assert.equal(item.context_window, 200000);
  assert.equal(item.effective_context_window, 190000);
  assert.equal(item.max_output_tokens, 8000);
  assert.equal(item.default_reasoning_effort, 'high');
  assert.equal(item.capacity_metadata.sources.context_window, 'app_server');
  assert.equal(added.context_window, null);
  assert.equal(added.default_reasoning_effort, null);
});

test('invalid numeric fields, ambiguous matches and unsupported default effort are not advertised', async () => {
  const bad = { slug: 'sample', context_window: '500000', max_context_window: -1,
    max_output_tokens: Infinity, effective_context_window_percent: 101, default_reasoning_level: 'ultra' };
  const cache = await readCache({ ...cacheData, models: [bad] });
  const item = modelCatalog([model], cache).data[0];
  assert.equal(item.context_window, null);
  assert.equal(item.max_context_window, null);
  assert.equal(item.max_output_tokens, null);
  assert.equal(item.effective_context_window_percent, null);
  assert.equal(item.default_reasoning_effort, null);
  const duplicate = await readCache({ ...cacheData, models: [cacheData.models[0], cacheData.models[0]] });
  assert.equal(modelCatalog([model], duplicate).data[0].context_window, null);
});
