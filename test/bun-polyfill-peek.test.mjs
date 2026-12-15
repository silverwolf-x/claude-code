import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildPolyfillModule } from '../scripts/esm-chunk-patch.mjs';

test.before(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-polyfill-'));
  const path = join(dir, 'bun-polyfill.mjs');
  const source = readFileSync(new URL('../templates/bun-polyfill.js', import.meta.url), 'utf8');
  await writeFile(path, buildPolyfillModule(source));
  await import(pathToFileURL(path).href);
  await rm(dir, { recursive: true, force: true });
});

// The MCP consent and list helpers read a promise this way since 2.1.337.
test('Bun.peek on a settled promise still yields its value through the caller', async () => {
  const p = Promise.resolve('value');
  await p;
  const read = Bun.peek.status(p) === 'fulfilled' ? Bun.peek(p) : await p;
  assert.equal(read, 'value');
});

test('Bun.peek on a plain value is fulfilled and returns it unchanged', () => {
  const value = { a: 1 };
  assert.equal(Bun.peek.status(value), 'fulfilled');
  assert.equal(Bun.peek(value), value);
});
