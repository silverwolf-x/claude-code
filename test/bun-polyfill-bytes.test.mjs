import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { buildPolyfillModule } from '../scripts/esm-chunk-patch.mjs';

test.before(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-polyfill-'));
  const path = join(dir, 'bun-polyfill.mjs');
  const source = readFileSync(new URL('../templates/bun-polyfill.js', import.meta.url), 'utf8');
  await writeFile(path, buildPolyfillModule(source));
  await import(pathToFileURL(path).href);
  await rm(dir, { recursive: true, force: true });
});

test('Bun.SHA256.hash returns the digest as bytes, or encoded when asked', () => {
  const data = Buffer.from('block');
  const expected = createHash('sha256').update(data).digest();
  assert.equal(Bun.SHA256.hash(data, 'base64'), expected.toString('base64'));
  assert.deepEqual(Buffer.from(Bun.SHA256.hash(data)), expected);
});

test('Bun.gzipSync output gunzips back to the input', () => {
  const out = Bun.gzipSync(Buffer.from('{"events":[]}'), { level: 1, library: 'libdeflate' });
  assert.equal(gunzipSync(out).toString(), '{"events":[]}');
});

test('Bun.Archive gzip bytes extract with tar, long names included', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const long = 'docs/' + 'n'.repeat(140) + '.md';
  const bytes = await new Bun.Archive({ 'docs/a.md': 'alpha', [long]: 'beta' }, { compress: 'gzip' }).bytes();
  assert.ok(bytes instanceof Uint8Array);
  await writeFile(join(dir, 'fill.tgz'), bytes);
  execFileSync('tar', ['-xzf', 'fill.tgz'], { cwd: dir });
  assert.equal(await readFile(join(dir, 'docs', 'a.md'), 'utf8'), 'alpha');
  assert.equal(await readFile(join(dir, long), 'utf8'), 'beta');
});

test('Bun.main is the absolute path of the entry script', () => {
  assert.equal(Bun.main, resolve(process.argv[1]));
});

test('Bun.hash.crc32 is the standard CRC-32', () => {
  assert.equal(Bun.hash.crc32('123456789'), 0xCBF43926);
});

test('Bun.hash.xxHash32 matches the reference vectors', () => {
  assert.equal(Bun.hash.xxHash32(''), 0x02CC5D05);
  assert.equal(Bun.hash.xxHash32('abc'), 0x32D153FF);
  assert.equal(Bun.hash.xxHash32('Nobody inspects the spammish repetition'), 0xE2293B2F);
  assert.equal(Bun.hash.xxHash32(new Int32Array([1, 2, 3, 4, 5])), Bun.hash.xxHash32(Buffer.from(new Int32Array([1, 2, 3, 4, 5]).buffer)));
});
