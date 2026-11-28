import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { runCodex } from './codex.js';

const execute = promisify(execFile);
const runtimeChecks = new Map();
function imageError(message, code, status = 502) { return Object.assign(new Error(message), { code, status }); }

export async function probeImageRuntime({ binary = config.codexBin, exec = execute, now = Date.now() } = {}) {
  const previous = exec === execute && runtimeChecks.get(binary);
  if (previous && now - previous.at < 60000) return previous.promise;
  const promise = (async () => {
    try {
      const [features, version] = await Promise.all([
        exec(binary, ['features', 'list'], { windowsHide: true, timeout: 8000, maxBuffer: 256 * 1024 }),
        exec(binary, ['--version'], { windowsHide: true, timeout: 8000, maxBuffer: 4096 }),
      ]);
      const supported = /^image_generation\s+[^\r\n]*\s+true\s*$/m.test(features.stdout);
      const codex_version = /codex-cli\s+([0-9A-Za-z.+-]+)/.exec(version.stdout)?.[1] || 'unknown';
      return { supported, codex_version, backend: 'codex-exec', ...(supported ? {} : { code: 'IMAGE_RUNTIME_UNAVAILABLE' }) };
    } catch { return { supported: false, codex_version: 'unknown', backend: 'codex-exec', code: 'IMAGE_RUNTIME_UNAVAILABLE' }; }
  })();
  if (exec === execute) runtimeChecks.set(binary, { at: now, promise });
  return promise;
}

export async function createImages({ prompt, model, n = 1, size = '1024x1024', response_format = 'url', images = [] }, { run = runCodex, probe = probeImageRuntime } = {}) {
  const count = Number(n);
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 50000) throw imageError('A non-empty prompt up to 50000 characters is required.', 'INVALID_IMAGE_REQUEST', 400);
  if (!Number.isInteger(count) || count < 1 || count > 4) throw imageError('n must be an integer from 1 to 4.', 'INVALID_IMAGE_REQUEST', 400);
  if (!['url', 'b64_json'].includes(response_format) || typeof size !== 'string' || !/^(auto|[1-9]\d{1,4}x[1-9]\d{1,4})$/.test(size)) throw imageError('Invalid image response format or size.', 'INVALID_IMAGE_REQUEST', 400);
  const runtime = await probe();
  if (!runtime.supported) throw imageError('The configured Codex runtime does not support native image generation. Restart codex2api with a current Codex binary; check CODEX_BIN.', 'IMAGE_RUNTIME_UNAVAILABLE', 503);

  const instruction = `Use the built-in image_gen tool to ${images.length ? 'edit or combine the attached reference images and create' : 'generate'} ${count} final image(s).\nRequest: ${prompt}\nTarget size: ${size}. Save each final generated image directly in the current working directory as result-1.png, result-2.png, etc. Use actual image generation, not programmatic drawing. Do not call codex2api, localhost HTTP endpoints, or a skill/script that forwards back to this API. Do not return reference inputs as generated results.`;
  const result = await run({ prompt: instruction, model, images });
  const files = [];
  for (const file of result.files) {
    const absolute = path.resolve(file);
    if (path.dirname(absolute) !== path.resolve(result.jobDir) || !/^result-[1-9]\d*\.(png|jpe?g|webp)$/i.test(path.basename(absolute))) continue;
    const stat = await fs.lstat(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 25 * 1024 * 1024 || await fs.realpath(absolute) !== absolute) continue;
    files.push(absolute);
  }
  files.sort((a, b) => path.basename(a).localeCompare(path.basename(b), 'en', { numeric: true }));
  if (!files.length) {
    if (/execution host.{0,50}(?:missing|unavailable)|missing.{0,50}execution host|image.{0,40}tool.{0,40}(?:unavailable|not available)/is.test(result.text)) throw imageError('The Codex image execution host is unavailable. Restart codex2api with a current Codex binary.', 'IMAGE_RUNTIME_UNAVAILABLE', 503);
    throw imageError('Codex completed without a generated image. Check this request ID in the codex2api dashboard.', 'IMAGE_OUTPUT_MISSING');
  }
  if (files.length !== count) throw imageError('Codex returned an unexpected number of final images; no partial result was delivered.', 'IMAGE_OUTPUT_COUNT_MISMATCH');
  const data = await Promise.all(files.map(async file => response_format === 'b64_json'
    ? { b64_json: await fs.readFile(file, 'base64'), revised_prompt: result.text }
    : { url: `${config.publicBaseUrl}/files/${path.basename(result.jobDir)}/${encodeURIComponent(path.basename(file))}`, revised_prompt: result.text }));
  return { created: Math.floor(Date.now() / 1000), data };
}
