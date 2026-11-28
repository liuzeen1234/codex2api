import test from 'node:test';
import assert from 'node:assert/strict';
import { toResponses, usesExternalTools, runExternalChat, readSSE, classifyUpstreamFailure, exceptionDiagnostics } from '../src/external-tools.js';

const tool = { type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false } } };
const request = () => ({ messages: [{ role: 'user', content: 'look up 1' }], tools: [tool] });
const event = e => `data: ${JSON.stringify(e)}\r\n\r\n`;
const completion = { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } };
function response(events) { return new Response(events.map(event).join(''), { headers: { 'Content-Type': 'text/event-stream' } }); }
const creds = async () => ({});

test('accepts schemas without root type, references and composition without rewriting', () => {
  const schemas = [
    {},
    { properties: { recordIds: { type: 'array', items: { type: 'string' } } }, required: ['recordIds'] },
    { $ref: '#/$defs/Args', $defs: { Args: { type: 'object', properties: {} } } },
    { anyOf: [{ type: 'object', properties: { id: { type: 'string' } } }, { type: 'object', properties: { all: { const: true } } }] },
  ];
  for (const parameters of schemas) {
    const b = { ...request(), tools: [{ type: 'function', function: { name: 'delete_records', parameters } }] };
    assert.deepEqual(toResponses(b).tools[0].parameters, parameters);
  }
  for (const parameters of [[], 'object', 7, true]) {
    assert.throws(() => toResponses({ ...request(), tools: [{ type: 'function', function: { name: 'delete_records', parameters } }] }), /JSON Schema object/);
  }
});

test('declarations preserve JSON Schema, strict and tool choice with no builtins', () => {
  const b = request(); b.tools[0] = { ...tool, function: { ...tool.function, strict: true } };
  b.tool_choice = { type: 'function', function: { name: 'lookup' } };
  const p = toResponses(b);
  assert.deepEqual(p.tools, [{ type: 'function', name: 'lookup', description: '', parameters: tool.function.parameters, strict: true }]);
  assert.deepEqual(p.tool_choice, { type: 'function', name: 'lookup' });
  for (const choice of ['auto', 'none', 'required']) assert.equal(toResponses({ ...b, tool_choice: choice }).tool_choice, choice);
  assert.ok(usesExternalTools({ messages: [{ role: 'tool' }] }));
  assert.throws(() => toResponses({ ...b, tool_choice: 'surprise' }), /Unsupported/);
  assert.throws(() => toResponses({ ...b, tools: [tool, tool] }), /uniquely/);
});

test('converts the installed delete_records DSH authoring schema without executing it', () => {
  const parameters = {
    action: { type: 'string', required: true, description: 'sessions or folder' },
    sessionIds: { type: 'array', items: { type: 'string' } },
    folderPath: { type: 'string' },
  };
  const before = structuredClone(parameters);
  const p = toResponses({ ...request(), tools: [{ type: 'function', function: { name: 'delete_records', parameters } }], tool_choice: 'none' });
  assert.deepEqual(p.tools[0].parameters, {
    type: 'object', properties: {
      action: { type: 'string', description: 'sessions or folder' },
      sessionIds: { type: 'array', items: { type: 'string' } },
      folderPath: { type: 'string' },
    }, required: ['action'],
  });
  assert.deepEqual(parameters, before);
  assert.equal(p.tool_choice, 'none');
});

test('parallel tool history retains IDs, arguments, error results and ordering', () => {
  const calls = ['one', 'two'].map(id => ({ id, type: 'function', function: { name: 'lookup', arguments: '{"id":1}' } }));
  const b = request(); b.messages.push({ role: 'assistant', content: null, tool_calls: calls }, { role: 'tool', tool_call_id: 'two', content: '{"error":"missing"}' }, { role: 'tool', tool_call_id: 'one', content: 'ok' });
  const p = toResponses(b);
  assert.deepEqual(p.input.slice(1), [
    ...calls.map(c => ({ type: 'function_call', call_id: c.id, ...c.function })),
    { type: 'function_call_output', call_id: 'two', output: '{"error":"missing"}' },
    { type: 'function_call_output', call_id: 'one', output: 'ok' },
  ]);
  assert.throws(() => toResponses({ ...b, messages: b.messages.slice(0, -1) }), /Missing/);
  assert.throws(() => toResponses({ ...b, messages: [...b.messages, b.messages[2]] }), /Unknown/);
});

test('SSE parser handles split UTF8, CRLF, comments and multiline data', async () => {
  const bytes = new TextEncoder().encode(': ping\r\n\r\ndata: {"text":\r\ndata: "中文"}\r\n\r\ndata: [DONE]\r\n\r\n');
  const stream = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); } });
  const got = []; for await (const e of readSSE(stream)) got.push(e);
  assert.deepEqual(got, [{ text: '中文' }]);
});

test('multiple interleaved calls produce indexed deltas and a nonstream result', async () => {
  const deltas = [];
  const events = [
    { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', call_id: 'a', name: 'lookup', arguments: '' } },
    { type: 'response.output_item.added', output_index: 4, item: { type: 'function_call', call_id: 'b', name: 'lookup', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 4, delta: '{"id":2}' },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"id":' },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '1}' }, completion,
  ];
  const r = await runExternalChat({ payload: toResponses(request()), onToolDelta: d => deltas.push(structuredClone(d)) }, { credentials: creds, fetch: async (_url, opts) => {
    assert.equal(JSON.parse(opts.body).tools.length, 1); return response(events);
  } });
  assert.deepEqual(r.toolCalls.map(c => [c.id, c.function.arguments]), [['a', '{"id":1}'], ['b', '{"id":2}']]);
  assert.deepEqual(deltas.map(d => d.index), [0, 1, 1, 0, 0]);
  assert.equal(r.usage.total_tokens, 5);
});

test('concurrent requests do not share calls or input', async () => {
  const results = await Promise.all(['a', 'b'].map(id => runExternalChat({ payload: toResponses({ ...request(), messages: [{ role: 'user', content: id }] }) }, {
    credentials: creds, fetch: async (_url, opts) => {
      const own = JSON.parse(opts.body).input[0].content;
      await new Promise(r => setTimeout(r, own === 'a' ? 10 : 1));
      return response([{ type: 'response.output_text.delta', delta: own }, completion]);
    },
  })));
  assert.deepEqual(results.map(r => r.text), ['a', 'b']);
});

test('coalesced parallel arguments arrive in done events without duplicated deltas', async () => {
  const events = [
    ...['a', 'b'].map((id, i) => ({ type: 'response.output_item.added', output_index: i, item: { type: 'function_call', call_id: id, name: 'lookup', arguments: '' } })),
    { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"id":1}' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', arguments: '{"id":1}' } },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', arguments: '{"id":2}' } }, completion,
  ];
  const deltas = [];
  const r = await runExternalChat({ payload: toResponses(request()), onToolDelta: d => deltas.push(structuredClone(d)) }, { credentials: creds, fetch: async () => response(events) });
  assert.deepEqual(r.toolCalls.map(c => c.function.arguments), ['{"id":1}', '{"id":2}']);
  assert.equal(deltas.filter(d => !d.id).length, 2);
});

test('cancel and timeout abort upstream and release pending operations', async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController(); let aborted = false;
    const p = runExternalChat({ payload: toResponses(request()), signal: controller.signal }, {
      credentials: creds, timeoutMs: cancel ? 1000 : 10,
      fetch: async (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
      }),
    });
    if (cancel) setTimeout(() => controller.abort(), 5);
    await assert.rejects(p, e => e.status === (cancel ? 499 : 504));
    assert.ok(aborted);
  }
});

test('disconnect midstream cancels reader; upstream errors never leak response bodies', async () => {
  let cancelled = false;
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(event({ type: 'error', secret: 'TOKEN' }))); }, cancel() { cancelled = true; } });
  await assert.rejects(runExternalChat({ payload: toResponses(request()) }, { credentials: creds, fetch: async () => new Response(stream) }), e => !e.message.includes('TOKEN') && e.status === 502);
  assert.ok(cancelled);
  await assert.rejects(runExternalChat({ payload: toResponses(request()) }, { credentials: creds, fetch: async () => response([]) }), /before completion/);
});

const reset = () => Object.assign(new TypeError('secret authorization MUST_NOT_LEAK'), { cause: Object.assign(new Error('secret'), { code: 'ECONNRESET' }) });

test('transient connection resets retry before output and expose only safe diagnostics', async () => {
  let attempts = 0; const retries = [];
  const result = await runExternalChat({ payload: toResponses(request()) }, {
    credentials: creds, retryDelayMs: 1, onRetry: d => retries.push(d),
    fetch: async () => { if (++attempts < 3) throw reset(); return response([{ type: 'response.output_text.delta', delta: 'recovered' }, completion]); },
  });
  assert.equal(attempts, 3); assert.equal(result.text, 'recovered');
  assert.deepEqual(retries.map(r => r.code), ['ECONNRESET', 'ECONNRESET']);
  assert.ok(!JSON.stringify(retries).includes('secret'));
});

test('persistent resets stop after three attempts with a safe machine-readable error', async () => {
  let attempts = 0;
  await assert.rejects(runExternalChat({ payload: toResponses(request()) }, {
    credentials: creds, retryDelayMs: 1, onRetry: () => {}, fetch: async () => { attempts++; throw reset(); },
  }), e => e.status === 502 && e.code === 'ECONNRESET' && !e.message.includes('MUST_NOT_LEAK'));
  assert.equal(attempts, 3);
});

test('never retries a broken stream after emitting text or a tool call', async () => {
  for (const first of [
    { type: 'response.output_text.delta', delta: 'partial' },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call1', name: 'lookup', arguments: '' } },
  ]) {
    let attempts = 0, reads = 0, cancelled = false;
    await assert.rejects(runExternalChat({ payload: toResponses(request()) }, {
      credentials: creds, fetch: async () => {
        attempts++;
        return new Response(new ReadableStream({ pull(c) {
          if (reads++ === 0) c.enqueue(new TextEncoder().encode(event(first)));
          else c.error(reset());
        }, cancel() { cancelled = true; } }));
      },
    }), e => e.code === 'ECONNRESET');
    assert.equal(attempts, 1);
  }
});

test('cancellation during retry backoff prevents another request', async () => {
  const controller = new AbortController(); let attempts = 0;
  await assert.rejects(runExternalChat({ payload: toResponses(request()), signal: controller.signal }, {
    credentials: creds, retryDelayMs: 1000, onRetry: () => controller.abort(),
    fetch: async () => { attempts++; throw reset(); },
  }), e => e.status === 499 && e.code === 'REQUEST_CANCELLED');
  assert.equal(attempts, 1);
});

test('timeout includes retry backoff and invalid SSE never leaks or retries', async () => {
  let attempts = 0;
  await assert.rejects(runExternalChat({ payload: toResponses(request()) }, {
    credentials: creds, retryDelayMs: 1000, timeoutMs: 10, onRetry: () => {},
    fetch: async () => { attempts++; throw reset(); },
  }), e => e.status === 504 && e.code === 'UPSTREAM_TIMEOUT');
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(runExternalChat({ payload: toResponses(request()) }, {
    credentials: creds, fetch: async () => { attempts++; return new Response('data: SECRET_INVALID_JSON\n\n'); },
  }), e => e.code === 'UPSTREAM_INVALID_SSE' && !e.message.includes('SECRET'));
  assert.equal(attempts, 1);
});

test('classifies in-band context, quota, rate and invalid-schema errors without leaking input', () => {
  for (const [code, canonical, status, retryable] of [
    ['context_length_exceeded', 'CONTEXT_WINDOW_EXCEEDED', 400, false],
    ['usage_limit_reached', 'QUOTA_EXCEEDED', 429, false],
    ['rate_limit_exceeded', 'RATE_LIMIT', 429, true],
    ['invalid_function_parameters', 'UPSTREAM_INVALID_TOOL_SCHEMA', 400, false],
    ['server_error', 'UPSTREAM_SERVER_ERROR', 502, true],
  ]) {
    const error = classifyUpstreamFailure({ type: 'response.failed', response: { error: { code, message: 'SECRET_PROMPT sk-PRIVATE_CREDENTIAL' } } });
    assert.equal(error.code, canonical); assert.equal(error.status, status); assert.equal(error.retryable, retryable);
    assert.ok(!JSON.stringify(error).includes('SECRET_PROMPT')); assert.ok(!error.message.includes('PRIVATE_CREDENTIAL'));
  }
  assert.equal(classifyUpstreamFailure({ error: { message: 'Your input exceeds the context window of this model.' } }).code, 'CONTEXT_WINDOW_EXCEEDED');
});

test('in-band temporary server errors retry safely and retain safe upstream diagnostics', async () => {
  let attempts = 0; const diagnostics = [];
  const result = await runExternalChat({ payload: toResponses(request()), onDiagnostic: (event, data) => diagnostics.push({ event, ...data }) }, {
    credentials: creds, retryDelayMs: 1, onRetry: () => {}, fetch: async () => {
      if (++attempts === 1) return response([{ type: 'response.failed', response: { id: 'resp_test', error: { type: 'server_error', code: 'server_error', message: 'SECRET_MUST_NOT_LOG' } } }]);
      return response([{ type: 'response.output_text.delta', delta: 'OK' }, completion]);
    },
  });
  assert.equal(result.text, 'OK'); assert.equal(attempts, 2);
  const failed = diagnostics.find(d => d.event === 'upstream.response.failed');
  assert.equal(failed.upstreamCode, 'server_error'); assert.equal(failed.upstreamResponseId, 'resp_test'); assert.equal(failed.status, undefined);
  assert.ok(diagnostics.some(d => d.event === 'upstream.input' && d.inputBytes > 0));
  assert.ok(!JSON.stringify(diagnostics).includes('SECRET_MUST_NOT_LOG'));
});

test('context overflow and server failure after a returned call never retry', async () => {
  for (const afterOutput of [false, true]) {
    let attempts = 0;
    await assert.rejects(runExternalChat({ payload: toResponses(request()) }, {
      credentials: creds, retryDelayMs: 1, fetch: async () => {
        attempts++;
        return response([
          ...(afterOutput ? [{ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '' } }] : []),
          { type: 'response.failed', response: { error: { code: afterOutput ? 'server_error' : 'context_length_exceeded' } } },
        ]);
      },
    }), e => e.code === (afterOutput ? 'UPSTREAM_SERVER_ERROR' : 'CONTEXT_WINDOW_EXCEEDED'));
    assert.equal(attempts, 1);
  }
});

test('response.completed ends a still-open stream immediately and cancels the reader', async () => {
  let cancelled = false;
  const stream = new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode(event({ type: 'response.output_text.delta', delta: 'finished' }) + event(completion)));
    // Deliberately do not close: upstream may keep its HTTP connection open.
  }, cancel() { cancelled = true; } });
  const result = await runExternalChat({ payload: toResponses(request()) }, { credentials: creds, timeoutMs: 100, fetch: async () => new Response(stream) });
  assert.equal(result.text, 'finished'); assert.ok(cancelled);
});

test('nested aggregate connection errors retry with safe phase and cause diagnostics', async () => {
  let attempts = 0; const diagnostics = [];
  const error = new TypeError('SECRET_RAW_INPUT', { cause: new AggregateError([Object.assign(new Error('SECRET_TOKEN'), { code: 'EHOSTUNREACH' })], 'private details') });
  const result = await runExternalChat({ payload: toResponses(request()), onDiagnostic: (event, data) => diagnostics.push({ event, ...data }) }, {
    credentials: creds, retryDelayMs: 1, onRetry: () => {}, fetch: async () => { if (++attempts === 1) throw error; return response([completion]); },
  });
  assert.equal(attempts, 2); assert.equal(result.text, '');
  const exception = diagnostics.find(e => e.event === 'upstream.exception');
  assert.equal(exception.failurePhase, 'connect'); assert.equal(exception.causeCodes, 'EHOSTUNREACH');
  assert.ok(!JSON.stringify(diagnostics).includes('SECRET'));
});

test('certificate errors are classified without retrying or exposing raw errors', async () => {
  let attempts = 0;
  const error = new TypeError('fetch failed SECRET', { cause: Object.assign(new Error('SECRET_CERT_DETAILS'), { code: 'CERT_HAS_EXPIRED' }) });
  await assert.rejects(runExternalChat({ payload: toResponses(request()) }, { credentials: creds, fetch: async () => { attempts++; throw error; } }), e => e.code === 'CERT_HAS_EXPIRED' && !e.message.includes('SECRET'));
  assert.equal(attempts, 1);
  const diagnostic = exceptionDiagnostics(error, 'connect');
  assert.equal(diagnostic.causeCodes, 'CERT_HAS_EXPIRED'); assert.ok(!JSON.stringify(diagnostic).includes('SECRET'));
});

test('code-less fetch failures retry only before output and retain a diagnostic category', async () => {
  let attempts = 0;
  const r = await runExternalChat({ payload: toResponses(request()) }, { credentials: creds, retryDelayMs: 1, onRetry: () => {}, fetch: async () => { if (++attempts === 1) throw new TypeError('fetch failed SECRET'); return response([completion]); } });
  assert.equal(attempts, 2); assert.deepEqual(r.toolCalls, []);
});
