// Reuse a generated file and stub Codex; never request real image generation.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../src/config.js';
import { createImages } from '../src/image-service.js';

const base = config.publicBaseUrl;
const headers = config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};
const health = await fetch(`${base}/health`, { headers });
assert.equal(health.status, 200);
assert.equal((await health.json()).status, 'ok');
const overview = await fetch(`${base}/api/ops/overview`, { headers });
assert.equal(overview.status, 200);
assert.equal((await overview.json()).service.publicBaseUrl, base);

const jobs = path.join(config.dataDir, 'jobs');
const candidates = [];
for (const entry of await fs.readdir(jobs, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = path.join(jobs, entry.name, 'result-1.png');
  const stat = await fs.stat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat?.isFile()) candidates.push({ file, mtime: stat.mtimeMs });
}
candidates.sort((a, b) => b.mtime - a.mtime);
assert.ok(candidates.length, 'An existing data/jobs/<job-id>/result-1.png is required.');
const file = candidates[0].file;
const result = await createImages({ prompt: 'URL verification stub only', response_format: 'url' }, {
  probe: async () => ({ supported: true }),
  run: async () => ({ jobDir: path.dirname(file), files: [file], text: 'Existing image, no model invoked.' }),
});
const url = result.data[0].url;
assert.equal(new URL(url).origin, new URL(base).origin);
const origin = process.env.TEST_ORIGIN || 'https://posewear.example';
const response = await fetch(url, { headers: { Origin: origin } });
assert.equal(response.status, 200);
assert.match(response.headers.get('content-type'), /^image\/png/);
assert.ok(['*', origin].includes(response.headers.get('access-control-allow-origin')));
const bytes = Buffer.from(await response.arrayBuffer());
assert.deepEqual(bytes, await fs.readFile(file));
const preflight = await fetch(url, { method: 'OPTIONS', headers: {
  Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true',
} });
assert.equal(preflight.status, 204);
assert.ok(['*', origin].includes(preflight.headers.get('access-control-allow-origin')));
assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
console.log(JSON.stringify({
  publicBaseUrl: base, url, status: response.status, contentType: response.headers.get('content-type'),
  bytes: bytes.length, identicalToExistingFile: true, allowOrigin: response.headers.get('access-control-allow-origin'),
  preflightStatus: preflight.status, allowPrivateNetwork: preflight.headers.get('access-control-allow-private-network'),
  modelInvoked: false,
}, null, 2));
