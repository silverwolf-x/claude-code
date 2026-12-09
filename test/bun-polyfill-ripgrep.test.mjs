import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildPolyfillModule } from '../scripts/esm-chunk-patch.mjs';

// The polyfill's vendor ripgrep lookup, which P12 and Bun.which("rg") share.
// Loaded the way a split build ships it, beside a vendor/ripgrep tree.

let dir, rg;

test.before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cc-polyfill-rg-'));
  const source = readFileSync(new URL('../templates/bun-polyfill.js', import.meta.url), 'utf8');
  await writeFile(join(dir, 'bun-polyfill.mjs'), buildPolyfillModule(source));
  const binDir = join(dir, 'vendor', 'ripgrep', `${process.arch}-${process.platform}`);
  await mkdir(binDir, { recursive: true });
  rg = join(binDir, process.platform === 'win32' ? 'rg.exe' : 'rg');
  await writeFile(rg, '');
  await import(pathToFileURL(join(dir, 'bun-polyfill.mjs')).href);
});

test.after(() => rm(dir, { recursive: true, force: true }));

function withFlag(value, fn) {
  const saved = process.env.USE_BUILTIN_RIPGREP;
  if (value === undefined) delete process.env.USE_BUILTIN_RIPGREP; else process.env.USE_BUILTIN_RIPGREP = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.USE_BUILTIN_RIPGREP; else process.env.USE_BUILTIN_RIPGREP = saved;
  }
}

test('the bundled rg is offered by default and for any value but an off one', () => {
  for (const flag of [undefined, '1', 'true', 'yes', '']) {
    assert.equal(withFlag(flag, () => globalThis.__ccVendorRipgrep()), rg, `flag=${flag}`);
  }
});

test('USE_BUILTIN_RIPGREP=0/false/no/off turns it off', () => {
  for (const flag of ['0', 'false', 'FALSE', ' no ', 'off']) {
    assert.equal(withFlag(flag, () => globalThis.__ccVendorRipgrep()), null, `flag=${flag}`);
  }
});

test('Bun.which("rg") answers with the same binary', () => {
  assert.equal(withFlag(undefined, () => Bun.which('rg')), rg);
});

test('no bundled binary, no answer', async () => {
  await rm(rg);
  try {
    assert.equal(withFlag(undefined, () => globalThis.__ccVendorRipgrep()), null);
  } finally {
    await writeFile(rg, '');
  }
});
