import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('image base URL persists across fresh processes and supports environment overrides', () => {
  const configUrl = new URL('../src/config.js', import.meta.url).href;
  const source = `import { config } from ${JSON.stringify(configUrl)}; process.stdout.write(config.publicBaseUrl);`;
  const read = value => {
    const env = { ...process.env };
    delete env.PUBLIC_BASE_URL;
    if (value !== undefined) env.PUBLIC_BASE_URL = value;
    return execFileSync(process.execPath, ['--input-type=module', '-e', source], { env, encoding: 'utf8', windowsHide: true });
  };
  assert.equal(read(), 'http://192.168.1.20:3010');
  assert.equal(read(''), 'http://192.168.1.20:3010');
  assert.equal(read('https://images.example.test/codex/'), 'https://images.example.test/codex');
  assert.equal(read('http://localhost:4010'), 'http://localhost:4010');
});
