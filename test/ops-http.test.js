import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/server.js';
import { config } from '../src/config.js';
import { Observability } from '../src/observability.js';

test('ops APIs show active requests, correlation, SSE errors and enforce API key', async () => {
  const m = app.locals.monitor = new Observability({ persist: false });
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = config.apiKey, runner = app.locals.runExternalChat;
  config.apiKey = 'test-ops-private-key';
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` };
  const body = { messages: [{ role: 'user', content: 'SECRET_PROMPT_MUST_NOT_LOG' }], tools: [] };
  const post = data => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(data) });
  try {
    assert.equal((await fetch(`${base}/api/ops/overview`)).status, 401);
    assert.equal((await fetch(`${base}/api/ops/logs/export`)).status, 401);
    let started, complete;
    const ready = new Promise(r => { started = r; });
    app.locals.runExternalChat = options => new Promise(resolve => {
      options.onDiagnostic('upstream.attempt', { attempt: 1, stage: 'connecting' });
      options.onDiagnostic('upstream.retry', { attempt: 1, stage: 'retry_wait', code: 'ECONNRESET' });
      complete = () => resolve({ text: 'SECRET_RESULT_MUST_NOT_LOG', usage: { total_tokens: 10 } }); started();
    });
    const pending = post(body); await ready;
    const active = await (await fetch(`${base}/api/ops/overview`, { headers })).json();
    assert.equal(active.active.length, 1); assert.equal(active.active[0].stage, 'retry_wait');
    assert.equal(active.counts.total, 1); // dashboard polling does not count
    complete(); const response = await pending; const successBody = await response.json();
    assert.equal(successBody.request_id, response.headers.get('x-request-id'));
    const id = response.headers.get('x-request-id'); assert.ok(id);
    const detail = await (await fetch(`${base}/api/ops/requests/${id}`, { headers })).json();
    assert.equal(detail.request.outcome, 'succeeded'); assert.equal(detail.request.totalTokens, 10);
    assert.ok(detail.logs.every(e => e.requestId === id));
    app.locals.runExternalChat = async () => { throw Object.assign(new Error('SECRET_UPSTREAM_BODY'), { status: 502, code: 'ECONNRESET' }); };
    const failed = await post({ ...body, stream: true }); const events = (await failed.text()).split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
    const failedId = failed.headers.get('x-request-id');
    assert.equal(events[0].request_id, failedId);
    const failure = events.find(event => event.error).error;
    assert.equal(failure.request_id, failedId);
    assert.ok(failure.message.includes(`[request_id: ${failedId}]`));
    assert.equal(failed.status, 200);
    const overview = await (await fetch(`${base}/api/ops/overview`, { headers })).json();
    assert.equal(overview.counts.failed, 1); assert.equal(overview.active.length, 0);
    assert.equal(overview.recent[0].status, 502); assert.equal(overview.recent[0].httpStatus, 200);
    const jsonFailure = await post(body);
    const jsonError = (await jsonFailure.json()).error;
    assert.equal(jsonError.request_id, jsonFailure.headers.get('x-request-id'));
    assert.ok(jsonError.message.includes(`[request_id: ${jsonError.request_id}]`));
    const exported = await (await fetch(`${base}/api/ops/logs/export`, { headers })).text();
    for (const secret of ['SECRET_PROMPT_MUST_NOT_LOG', 'SECRET_RESULT_MUST_NOT_LOG', 'SECRET_UPSTREAM_BODY', 'test-ops-private-key']) assert.ok(!exported.includes(secret));
    for (const line of exported.trim().split('\n')) assert.ok(JSON.parse(line).event);
    assert.match(exported, /ECONNRESET/);
    const errors = await (await fetch(`${base}/api/ops/logs?level=error&limit=2`, { headers })).json();
    assert.ok(errors.data.every(e => e.level === 'error')); assert.ok(errors.data.length <= 2);
  } finally { config.apiKey = key; app.locals.runExternalChat = runner; server.closeAllConnections(); await new Promise(r => server.close(r)); }
});
