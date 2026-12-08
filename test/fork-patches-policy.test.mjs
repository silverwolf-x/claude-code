import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { patchForkTree, formatForkReport, RUNTIME_MODULE } from '../scripts/fork-patches.mjs';

// ──────────────────────────────────────────────
//  A registered pass that falls out of step with upstream is skipped whole,
//  so the weekly release still ships; FORK_PATCHES_STRICT=1 makes it fatal.
// ──────────────────────────────────────────────

let root;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-fork-policy-'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'cli.js'), 'import"./chunk-a.js";\n');
  await writeFile(join(root, 'bun-polyfill.mjs'), '');
  await writeFile(join(root, 'chunk-a.js'), 'export const a=1;\n');
  await writeFile(join(root, 'chunk-b.js'), 'export const b=2;\n');
});
afterEach(() => rm(root, { recursive: true, force: true }));

// Writes chunk-a, then fails before its second edit: a half-done pass.
const halfDone = {
  id: 'FX', title: 'half done', runtime: 'fork-launcher.mjs',
  async run(ctx) {
    ctx.write('chunk-a.js', (await ctx.read('chunk-a.js')) + '// FX\n');
    throw new Error('FX: expected one gate, found 0');
  },
};
const good = {
  id: 'FY', title: 'good',
  async run(ctx) {
    ctx.write('chunk-b.js', (await ctx.read('chunk-b.js')) + '// FY\n');
    return 'chunk-b.js: 1 site';
  },
};

test('a failing pass is skipped whole: no edit, no runtime shim', async () => {
  const r = await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [halfDone, good], strict: false });
  assert.equal(await readFile(join(root, 'chunk-a.js'), 'utf8'), 'export const a=1;\n');
  assert.equal(await readFile(join(root, 'chunk-b.js'), 'utf8'), 'export const b=2;\n// FY\n');
  assert.deepEqual(r.written, ['chunk-b.js']);
  assert.deepEqual(r.runtimes, []);
  assert.doesNotMatch(await readFile(join(root, RUNTIME_MODULE), 'utf8'), /fork-launcher/);
  assert.deepEqual(r.skipped.map((s) => [s.id, s.summary]), [['FX', 'FX: expected one gate, found 0']]);
  assert.match(formatForkReport(r), /\[!!\] FX .*SKIPPED — FX: expected one gate/);
  assert.match(formatForkReport(r), /\[OK\] FY .*chunk-b\.js: 1 site/);
});

test('later passes read the edits of earlier ones, never of a skipped one', async () => {
  let seen;
  const reader = { id: 'FZ', title: 'reader', async run(ctx) { seen = await ctx.read('chunk-a.js'); return 'read'; } };
  const writerA = { id: 'FW', title: 'writer', async run(ctx) { ctx.write('chunk-a.js', 'export const a=3;\n'); return 'ok'; } };
  await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [halfDone, reader], strict: false });
  assert.equal(seen, 'export const a=1;\n');
  await rm(join(root, 'cli-entry.js'));
  await writeFile(join(root, 'cli.js'), 'import"./chunk-a.js";\n');
  await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [writerA, reader], strict: false });
  assert.equal(seen, 'export const a=3;\n');
});

test('FORK_PATCHES_STRICT turns a skip into a build failure', async () => {
  await assert.rejects(
    patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [halfDone, good], strict: true }),
    /FX: expected one gate/,
  );
  // The tree is as it was, so it can be patched again once the pass is fixed.
  assert.equal(await readFile(join(root, 'cli.js'), 'utf8'), 'import"./chunk-a.js";\n');
  assert.equal(await readFile(join(root, 'chunk-b.js'), 'utf8'), 'export const b=2;\n');
  await assert.rejects(readFile(join(root, 'cli-entry.js')), { code: 'ENOENT' });
  const r = await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [good], strict: true });
  assert.deepEqual(r.written, ['chunk-b.js']);
});

test('on GitHub Actions a skip becomes a warning annotation', async () => {
  const r = await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [halfDone], strict: false });
  const saved = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  try {
    assert.match(formatForkReport(r), /^::warning title=Fork patch skipped::FX half done not applied: FX: expected one gate, found 0$/m);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = saved;
  }
});
