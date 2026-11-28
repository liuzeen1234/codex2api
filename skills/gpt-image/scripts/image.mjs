import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const args = process.argv.slice(2), opts = { image: [] };
try {
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].replace(/^--/, '');
    if (!['prompt', 'out', 'image', 'size'].includes(key) || !args[i + 1]) throw new Error('Expected --prompt TEXT --out FILE [--image FILE] [--size SIZE]');
    if (key === 'image') opts.image.push(args[i + 1]); else opts[key] = args[i + 1];
  }
  if (!opts.prompt || !opts.out) throw new Error('--prompt and --out are required');
  const base = (process.env.CODEX2API_BASE_URL || 'http://localhost:3010').replace(/\/$/, '');
  const headers = process.env.CODEX2API_API_KEY ? { Authorization: `Bearer ${process.env.CODEX2API_API_KEY}` } : {};
  const health = await fetch(`${base}/health`, { headers, signal: AbortSignal.timeout(10000) });
  if (!health.ok || (await health.json()).status !== 'ok') throw new Error('codex2api health check failed');
  const fields = { prompt: opts.prompt, response_format: 'b64_json', ...(opts.size ? { size: opts.size } : {}) };
  let body;
  if (opts.image.length) {
    body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    for (const file of opts.image) body.append('image', new Blob([await readFile(file)]), path.basename(file));
  } else { headers['Content-Type'] = 'application/json'; body = JSON.stringify(fields); }
  const response = await fetch(`${base}/v1/images/${opts.image.length ? 'edits' : 'generations'}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(1200000) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `HTTP ${response.status}`);
  if (!data.data?.[0]?.b64_json) throw new Error('No base64 image returned');
  const output = path.resolve(opts.out);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, Buffer.from(data.data[0].b64_json, 'base64'));
  console.log(JSON.stringify({ path: output }));
} catch (error) { console.error(error.message); process.exitCode = 1; }
