import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createImages, probeImageRuntime } from '../src/image-service.js';

test('detects old, disabled and current native image runtimes without model requests', async () => {
  const probe = feature => probeImageRuntime({ exec: async (_binary, args) => ({ stdout: args[0] === '--version' ? 'codex-cli 0.166.0-alpha.5.1' : feature }) });
  assert.equal((await probe('shell_tool stable true')).supported, false);
  assert.equal((await probe('image_generation stable false')).supported, false);
  assert.equal((await probe('image_generation stable true\r\n')).supported, true);
  assert.equal((await probeImageRuntime({ exec: async () => { throw new Error('PRIVATE_AUTH_DATA'); } })).code, 'IMAGE_RUNTIME_UNAVAILABLE');
});

test('validates requests and refuses missing image runtime before invoking the model', async () => {
  let runs = 0;
  const dependencies = { probe: async () => ({ supported: false }), run: async () => { runs++; } };
  await assert.rejects(createImages({ prompt: 'x' }, dependencies), error => error.code === 'IMAGE_RUNTIME_UNAVAILABLE' && error.status === 503);
  for (const body of [{ prompt: '' }, { prompt: 'x', n: 0 }, { prompt: 'x', n: 1.5 }, { prompt: 'x', n: 5 }, { prompt: 'x', response_format: 'unknown' }]) await assert.rejects(createImages(body, dependencies), error => error.status === 400);
  assert.equal(runs, 0);
});

test('returns only final named outputs in order, never a copied reference or outside file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex2api-images-'));
  const one = path.join(root, 'result-1.png'), two = path.join(root, 'result-2.png'), reference = path.join(root, 'reference.png');
  await fs.writeFile(one, 'final-one'); await fs.writeFile(two, 'final-two'); await fs.writeFile(reference, 'input-only');
  const calls = [];
  const run = async input => { calls.push(input); return { jobDir: root, text: 'Done', files: [two, reference, one, path.join(os.tmpdir(), 'result-3.png')] }; };
  const result = await createImages({ prompt: 'combine references', n: '2', response_format: 'b64_json', images: [reference] }, { probe: async () => ({ supported: true }), run });
  assert.deepEqual(result.data.map(item => Buffer.from(item.b64_json, 'base64').toString()), ['final-one', 'final-two']);
  assert.deepEqual(calls[0].images, [reference]); assert.match(calls[0].prompt, /built-in image_gen/); assert.match(calls[0].prompt, /Do not call codex2api/);
  await assert.rejects(createImages({ prompt: 'x', n: 1 }, { probe: async () => ({ supported: true }), run }), error => error.code === 'IMAGE_OUTPUT_COUNT_MISMATCH');
});

test('missing image and execution-host errors are classified without leaking the model response', async () => {
  for (const [text, code] of [['image tool execution host is missing; PRIVATE_TOKEN', 'IMAGE_RUNTIME_UNAVAILABLE'], ['No output; PRIVATE_TOKEN', 'IMAGE_OUTPUT_MISSING']]) {
    await assert.rejects(createImages({ prompt: 'x' }, { probe: async () => ({ supported: true }), run: async () => ({ text, jobDir: os.tmpdir(), files: [] }) }), error => error.code === code && !error.message.includes('PRIVATE_TOKEN'));
  }
});
