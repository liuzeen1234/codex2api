import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Observability } from '../src/observability.js';

test('isolates concurrent requests, records logical SSE failure and counts completion once', () => {
  const m = new Observability({ persist: false });
  const a = m.begin('POST', '/v1/chat/completions'), b = m.begin('POST', '/v1/chat/completions');
  assert.notEqual(a.requestId, b.requestId);
  a.update({ model: 'gpt-test', backend: 'responses' });
  a.event('upstream.retry', { code: 'ECONNRESET', stage: 'retry_wait' });
  assert.equal(m.snapshot().active.length, 2);
  a.firstOutput(); a.firstOutput();
  a.fail({ status: 502, code: 'UPSTREAM_EARLY_EOF', message: 'SECRET_RAW_ERROR' }); a.end(200); a.end(200);
  b.end(200, true);
  const s = m.snapshot();
  assert.deepEqual(s.counts, { total: 2, succeeded: 0, failed: 1, cancelled: 1, retries: 1 });
  assert.equal(s.active.length, 0);
  const failed = s.recent.find(r => r.requestId === a.requestId);
  assert.equal(failed.httpStatus, 200); assert.equal(failed.status, 502); assert.equal(failed.retries, 1);
  assert.equal(m.getLogs({ requestId: a.requestId }).filter(e => e.event === 'response.first_output').length, 1);
  assert.ok(!JSON.stringify(s).includes('SECRET_RAW_ERROR'));
});

test('allowlist omits sensitive fields, redacts credential patterns and bounds history', () => {
  const m = new Observability({ persist: false, capacity: 5, recentLimit: 2 });
  m.log('error', 'request.error', { authorization: 'SECRET_HEADER', body: 'SECRET_BODY', arguments: 'SECRET_ARGS', code: 'ECONNRESET', model: 'sk-secret12345', backend: 'Bearer SECRET_TOKEN' });
  const raw = JSON.stringify(m.getLogs());
  for (const secret of ['SECRET_HEADER', 'SECRET_BODY', 'SECRET_ARGS', 'sk-secret12345', 'SECRET_TOKEN']) assert.ok(!raw.includes(secret));
  assert.match(raw, /REDACTED/);
  for (let i = 0; i < 10; i++) { const t = m.begin('GET', '/health'); t.end(200); }
  assert.equal(m.logs.length, 5); assert.equal(m.recent.length, 2); assert.equal(m.counts.succeeded, 10);
});

test('rotates bounded NDJSON files and restores request timelines across restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex2api-logs-'));
  try {
    const m = new Observability({ dir, maxBytes: 700, backups: 2 });
    for (let i = 0; i < 8; i++) { const t = m.begin('GET', '/health'); t.end(200); }
    await m.flush(); assert.equal(m.writeErrors, 0);
    const files = await fs.readdir(dir); assert.ok(files.length <= 3); assert.ok(files.includes('events.ndjson.1'));
    for (const file of files) for (const line of (await fs.readFile(path.join(dir, file), 'utf8')).trim().split('\n')) assert.ok(JSON.parse(line).time);
    const restored = new Observability({ dir }); await restored.ready;
    assert.ok(restored.logs.length); assert.ok(restored.recent.some(r => r.requestId === m.recent[0].requestId));
    assert.equal(restored.counts.total, 0); // process metrics start fresh
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('disk failures remain visible without breaking requests; write queue is bounded', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex2api-log-error-'));
  try {
    const file = path.join(dir, 'not-a-directory'); await fs.writeFile(file, '');
    const m = new Observability({ dir: file }); m.log('info', 'service.started'); await m.flush();
    assert.ok(m.snapshot().logging.writeErrors > 0);
    const bounded = new Observability({ dir: path.join(dir, 'bounded'), capacity: 10 });
    bounded.write = async () => {};
    for (let i = 0; i < 1005; i++) bounded.log('info', 'bounded');
    assert.equal(bounded.pendingWrites, 1000); assert.equal(bounded.droppedWrites, 5);
    await bounded.flush(); await bounded.ready;
    assert.equal(bounded.pendingWrites, 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
