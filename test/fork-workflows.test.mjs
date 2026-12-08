import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import { FORK_PASSES, patchForkTree } from '../scripts/fork-patches.mjs';
import { workflowsPass, OPT_IN, OPT_IN_ENV } from '../scripts/fork/workflows.mjs';

// ──────────────────────────────────────────────
//  F2: the four Bun-detector gates in front of Dynamic Workflows open on
//  Node only under CLAUDE_CODE_NODE_UNSAFE_WORKFLOWS=1.
// ──────────────────────────────────────────────

// Shaped like the 2.1.337 chunks, with the helpers they import stubbed.
const FILES = {
  // chunk-4k877b3x.js: the detector, and a sibling that calls it (mIs).
  'chunk-det.js': 'function ty(){return process.versions?.bun!==void 0}function Wy(){return typeof Bun<"u"&&Bun.isStandaloneExecutable===!0}' +
    'function mIs(){if(!ty()||Wy())return!1;return!0}\nexport{ty,Wy,mIs};\n',
  // chunk-stub.js: stands in for the config reader (r) and the feature flags (S).
  'chunk-stub.js': 'var r={CLAUDE_CODE_WORKFLOWS:void 0};function S(e,o){return o}function m(){}\nexport{r,S,m};\n',
  // chunk-2d8h3gy6.js: admission (i7a), warm-up (i4d), availability (W).
  'chunk-settings.js': 'import{r,S}from"./chunk-stub.js";import{ty}from"./chunk-det.js";' +
    'function Fhs(){return!1}function Hhs(){return!0}' +
    'function i7a(){if(!ty())return"unsupported_runtime";let e=Fhs();if(e)return"managed_settings";if(!Hhs())return"org_policy";return void 0}' +
    'function i4d(){if(!ty()||Fhs()||!Hhs())return!0;if(r.CLAUDE_CODE_WORKFLOWS===!1)return!0;return!S("tengu_workflows_enabled",!0)}' +
    'function W(){if(!ty()||r.CLAUDE_CODE_WORKFLOWS===!1)return{available:!1,defaultOn:!1};if(!S("tengu_workflows_enabled",!0))return{available:!1,defaultOn:!1};return{available:!0,defaultOn:!0}}' +
    // Not a gate: same detector, other behaviour.
    'var cachedRuntime=ty();function other(){if(!ty())return"other_runtime";return"ok"}function again(){return ty()?1:2}\n' +
    'export{i7a,i4d,W,other,again,cachedRuntime};\n',
  // chunk-dy1shxyf.js: compile (vBt).
  'chunk-compile.js': 'import{m}from"./chunk-stub.js";import{ty}from"./chunk-det.js";var yoa="runs only on the native build";' +
    'function vBt(e){if(!ty())return m("workflow_compile","unsupported_runtime"),{ok:!1,error:yoa};try{return m("workflow_compile"),{ok:!0,vmScript:e}}catch(o){return{ok:!1,error:String(o)}}}' +
    'function other(){if(!ty())return"unsupported"}\nexport{vBt,other};\n',
  // A Code Mode style gate: no Workflow marker, so it is none of our business.
  'chunk-codemode.js': 'import{ty}from"./chunk-det.js";function gate(){if(!ty())return"unsupported_runtime";return"ok"}\nexport{gate};\n',
};

const memCtx = (files) => {
  const map = new Map(Object.entries(files));
  const written = new Map();
  return {
    written,
    ctx: {
      files: [...map.keys()], version: null,
      async read(rel) { return map.get(rel); },
      write(rel, code) { map.set(rel, code); written.set(rel, code); },
    },
  };
};

const parses = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });

let root;
let mods;
const savedEnv = process.env[OPT_IN_ENV];
const withEnv = (value, fn) => {
  if (value === undefined) delete process.env[OPT_IN_ENV]; else process.env[OPT_IN_ENV] = value;
  try { return fn(); } finally { if (savedEnv === undefined) delete process.env[OPT_IN_ENV]; else process.env[OPT_IN_ENV] = savedEnv; }
};

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-fork-workflows-'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'cli.js'), 'console.log("entry");\n');
  for (const [name, code] of Object.entries(FILES)) await writeFile(join(root, name), code);
  const { report, written } = await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [workflowsPass] });
  mods = {
    report, written,
    settings: await import(pathToFileURL(join(root, 'chunk-settings.js')).href),
    compile: await import(pathToFileURL(join(root, 'chunk-compile.js')).href),
  };
});
after(() => rm(root, { recursive: true, force: true }));

test('F2: the pass is registered', () => {
  assert.ok(FORK_PASSES.includes(workflowsPass));
  assert.equal(workflowsPass.id, 'F2');
  assert.ok(workflowsPass.title.length <= 28, 'fits the report column');
});

test('F2: only the two gate chunks are rewritten and the summary names the four sites', () => {
  assert.deepEqual(mods.written, ['chunk-compile.js', 'chunk-settings.js']);
  const f2 = mods.report.find((r) => r.id === 'F2');
  assert.match(f2.summary, /4 gates \(admission, warm-up, availability, compile\)/);
  assert.match(f2.summary, new RegExp(OPT_IN_ENV));
});

test('F2: without the env the four gates refuse as before', () => withEnv(undefined, () => {
  assert.equal(mods.settings.i7a(), 'unsupported_runtime');
  assert.equal(mods.settings.i4d(), true);
  assert.deepEqual(mods.settings.W(), { available: false, defaultOn: false });
  const out = mods.compile.vBt('script');
  assert.equal(out.ok, false);
  assert.equal(out.error, 'runs only on the native build');
}));

test('F2: only "1" opens them', () => {
  for (const value of ['', '0', 'true', 'yes', ' 1']) {
    withEnv(value, () => {
      assert.equal(mods.settings.i7a(), 'unsupported_runtime', `value ${JSON.stringify(value)}`);
      assert.equal(mods.compile.vBt('s').ok, false);
    });
  }
});

test('F2: with CLAUDE_CODE_NODE_UNSAFE_WORKFLOWS=1 admission, warm-up, availability and compile pass', () => withEnv('1', () => {
  assert.equal(mods.settings.i7a(), undefined);
  assert.equal(mods.settings.i4d(), false);
  assert.deepEqual(mods.settings.W(), { available: true, defaultOn: true });
  assert.deepEqual(mods.compile.vBt('script'), { ok: true, vmScript: 'script' });
}));

test('F2: the other callers of the detector are byte-identical', async () => {
  const settings = await readFile(join(root, 'chunk-settings.js'), 'utf8');
  for (const piece of ['var cachedRuntime=ty();', 'function other(){if(!ty())return"other_runtime";return"ok"}', 'function again(){return ty()?1:2}']) {
    assert.ok(settings.includes(piece), piece);
  }
  const compile = await readFile(join(root, 'chunk-compile.js'), 'utf8');
  assert.ok(compile.includes('function other(){if(!ty())return"unsupported"}'));
  for (const name of ['chunk-det.js', 'chunk-stub.js', 'chunk-codemode.js']) {
    assert.equal(await readFile(join(root, name), 'utf8'), FILES[name], name);
  }
  // Under the env the Code Mode style gate still refuses.
  const gate = (await import(pathToFileURL(join(root, 'chunk-codemode.js')).href)).gate;
  withEnv('1', () => assert.equal(gate(), 'unsupported_runtime'));
});

test('F2: exactly the four calls are wrapped and the chunks still parse', async () => {
  const settings = await readFile(join(root, 'chunk-settings.js'), 'utf8');
  const compile = await readFile(join(root, 'chunk-compile.js'), 'utf8');
  parses(settings); parses(compile);
  const wrapped = (code) => code.split(`(ty()||${OPT_IN})`).length - 1;
  assert.equal(wrapped(settings), 3);
  assert.equal(wrapped(compile), 1);
  // Undoing the wrap gives the fixture back.
  assert.equal(settings.replaceAll(`(ty()||${OPT_IN})`, 'ty()'), FILES['chunk-settings.js']);
  assert.equal(compile.replaceAll(`(ty()||${OPT_IN})`, 'ty()'), FILES['chunk-compile.js']);
});

test('F2: the opt-in expression is false on Bun, on Node without the env, and true only for "1"', () => {
  const opt = (process) => new Function('process', `return ${OPT_IN}`)(process);
  assert.equal(opt({ versions: { bun: '1.3.0' }, env: { [OPT_IN_ENV]: '1' } }), false);
  assert.equal(opt({ versions: {}, env: {} }), false);
  assert.equal(opt({ versions: {}, env: { [OPT_IN_ENV]: '0' } }), false);
  assert.equal(opt({ versions: {}, env: { [OPT_IN_ENV]: '1' } }), true);
});

// ── the pass refuses shapes it cannot place ────────────────────────────

const rejects = (files, pattern) => assert.rejects(workflowsPass.run(memCtx(files).ctx), pattern);

test('F2: a tree without Workflow markers is left alone', async () => {
  const { ctx, written } = memCtx({ 'chunk-det.js': FILES['chunk-det.js'], 'chunk-codemode.js': FILES['chunk-codemode.js'] });
  assert.match(await workflowsPass.run(ctx), /nothing to patch/);
  assert.equal(written.size, 0);
});

test('F2: the feature switch without any gate marker means the shape has moved', async () => {
  await rejects({
    'chunk-det.js': FILES['chunk-det.js'],
    'chunk-env.js': 'var on=process.env.CLAUDE_CODE_WORKFLOWS;function avail(){return on}\nexport{avail};\n',
  }, /none of the Workflow gate markers/);
});

test('F2: a missing gate fails the build', async () => {
  const { 'chunk-compile.js': _, ...withoutCompile } = FILES;
  await rejects(withoutCompile, /admission 1, warm-up 1, availability 1, compile 0/);
  const noAdmission = FILES['chunk-settings.js'].replace('if(!ty())return"unsupported_runtime";', '');
  await rejects({ ...FILES, 'chunk-settings.js': noAdmission }, /admission 0, warm-up 1, availability 1, compile 1/);
});

test('F2: a gate that appears twice fails the build', async () => {
  await rejects({ ...FILES, 'chunk-more.js': FILES['chunk-compile.js'] }, /admission 1, warm-up 1, availability 1, compile 2/);
  const twice = FILES['chunk-settings.js'].replace('function other()',
    'function i7b(){if(!ty())return"unsupported_runtime";return 1}function other()');
  await rejects({ ...FILES, 'chunk-settings.js': twice }, /admission 2, warm-up 1/);
});

test('F2: availability is recognised behind an || chain and a bare guard alike', async () => {
  const bare = FILES['chunk-settings.js'].replace('if(!ty()||r.CLAUDE_CODE_WORKFLOWS===!1)return{available', 'if(!ty())return{available');
  const { ctx, written } = memCtx({ ...FILES, 'chunk-settings.js': bare });
  assert.match(await workflowsPass.run(ctx), /4 gates/);
  assert.equal(written.size, 2);
});

test('F2: a detector with another body fails the build', async () => {
  await rejects({ ...FILES, 'chunk-det.js': 'function ty(){return typeof window<"u"}\nexport{ty};\n' }, /not the Bun runtime check/);
  await rejects({ ...FILES, 'chunk-det.js': 'function ty(){return process.versions?.bun!==void 0&&globalThis.x}\nexport{ty};\n' }, /not the Bun runtime check/);
  await rejects({ ...FILES, 'chunk-det.js': 'function ty(){log();return process.versions?.bun!==void 0}function log(){}\nexport{ty};\n' }, /not the Bun runtime check/);
  await rejects({ ...FILES, 'chunk-det.js': 'function other(){return 1}\nexport{other};\n' }, /not the Bun runtime check/);
});

test('F2: a callee that is not a sibling import fails the build', async () => {
  const missing = FILES['chunk-compile.js'].replace('./chunk-det.js', './chunk-gone.js');
  await rejects({ ...FILES, 'chunk-compile.js': missing }, /not in the tree/);
  const pkg = FILES['chunk-compile.js'].replace('./chunk-det.js', 'bun-detect');
  await rejects({ ...FILES, 'chunk-compile.js': pkg }, /not a sibling chunk/);
  const stray = FILES['chunk-compile.js'].replace('import{ty}from"./chunk-det.js";', 'var ty=()=>!0;');
  await rejects({ ...FILES, 'chunk-compile.js': stray }, /neither imported nor declared/);
});

test('F2: renamed bindings, an aliased export and a detector in the same chunk are followed', async () => {
  const rename = (code) => code.replaceAll('{ty}', '{Zq as bun}').replaceAll('ty()', 'bun()');
  const aliased = {
    ...FILES,
    'chunk-det.js': FILES['chunk-det.js'].replace('export{ty,Wy,mIs}', 'export{ty as Zq,Wy,mIs}'),
    'chunk-settings.js': rename(FILES['chunk-settings.js']),
    'chunk-compile.js': rename(FILES['chunk-compile.js']),
  };
  const first = memCtx(aliased);
  assert.match(await workflowsPass.run(first.ctx), /4 gates/);
  assert.ok(first.written.get('chunk-compile.js').includes(`!(bun()||${OPT_IN})`));
  assert.ok(first.written.get('chunk-settings.js').includes(`!(bun()||${OPT_IN})`));

  const inline = FILES['chunk-compile.js'].replace('import{ty}from"./chunk-det.js";', 'function ty(){return process.versions?.bun!==void 0}');
  const second = memCtx({ ...FILES, 'chunk-compile.js': inline });
  assert.match(await workflowsPass.run(second.ctx), /4 gates/);
  assert.ok(second.written.get('chunk-compile.js').includes(`!(ty()||${OPT_IN})`));

  const exported = inline.replace('function ty()', 'export function ty()');
  const third = memCtx({ ...FILES, 'chunk-compile.js': exported });
  assert.match(await workflowsPass.run(third.ctx), /4 gates/);
});

test('F2: a gate declared as `export function` is found too', async () => {
  const exported = FILES['chunk-compile.js'].replace('function vBt(', 'export function vBt(').replace('export{vBt,other};', 'export{other};');
  const { ctx, written } = memCtx({ ...FILES, 'chunk-compile.js': exported });
  assert.match(await workflowsPass.run(ctx), /4 gates/);
  assert.ok(written.get('chunk-compile.js').includes(`export function vBt(e){if(!(ty()||${OPT_IN}))`));
});

test('F2: a tree this pass already patched is refused instead of patched twice', async () => {
  const first = memCtx(FILES);
  await workflowsPass.run(first.ctx);
  const patched = Object.fromEntries(first.ctx.files.map((rel) => [rel, first.written.get(rel) ?? FILES[rel]]));
  await rejects(patched, /exactly once/);
});

test('F2: a syntax error in a Workflow chunk is reported, not skipped', async () => {
  await rejects({ ...FILES, 'chunk-settings.js': FILES['chunk-settings.js'] + 'function(' }, /Unexpected token|SyntaxError/);
});
