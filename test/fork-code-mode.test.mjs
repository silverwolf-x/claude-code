import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { patchForkTree, FORK_PASSES, RUNTIME_MODULE } from '../scripts/fork-patches.mjs';
import { codeMode, patchCodeModeSource, CODE_MODE_OPT_IN, ACORN_MODULE } from '../scripts/fork/code-mode.mjs';

// ──────────────────────────────────────────────
//  F5: Code Mode on Node, opt-in (CLAUDE_CODE_NODE_UNSAFE_CODE_MODE=1)
//
//  The fixtures reproduce the shapes of 2.1.337's chunks, minified the way
//  the bundle is: the admission gate (chunk-q8h9wc1w), the engine check
//  (chunk-vhmsyx3g), and the three runtime checks 2.1.334 added around the
//  Bun detector (chunk-kcb2gja9). The Bun detector itself lives in its own
//  chunk and is imported, as upstream has it.
// ──────────────────────────────────────────────

const BUN = 'function ty(){return process.versions?.bun!==void 0}function Wy(){return typeof Bun<"u"&&Bun.isStandaloneExecutable===!0}export{ty,Wy};';

const ADMISSION = `import{Wy}from"./chunk-bun.js";
const gate="CLAUDE_CODE_EXPERIMENTAL_CODE_MODE";
function ae(){return Wy()}
function Ec(){return!1}
function I(e,n){if(!ae())return"runtime";if(!Ec())return"no_bash";return}
export{I,gate};`;

const ENGINE = `import{ty}from"./chunk-bun.js";
const calls={jsc:0};
function Yt(){calls.jsc++;throw new Error("bun:jsc is Bun only")}
function d(){if(!ty())return"not_bun";try{let{drainMicrotasks:e}=Yt("bun:jsc");return"passed"}catch(e){return"threw"}}
export{d,calls};`;

const RUNTIME = `import{ty}from"./chunk-bun.js";
const state={offered:!1,primed:0};
const __ccRequire=()=>({isEngineCheckDone:()=>!1,doesEngineResultHold:()=>!1,engineCheckResult:()=>"passed"});
var d;
function he(){return!0}
function S(){return!0}
function qus(){return!1}
function Osr(){return he()&&state.commandNetworkListsOffered===!0}
function h(){return he()&&!qus()&&(d??S())&&!Osr()}
function c6a(){return!0}
function v(){return}
function ll(){if(he()){if(!ty()||!h())return!1;let{isEngineCheckDone:e}=__ccRequire("./chunk-jxy6460z.js"),n=e();if(!c6a())return!1;return n||h()}return!1}
function u6a(){if(he()){if(ty()&&v()!==!1){let{doesEngineResultHold:e,engineCheckResult:n}=__ccRequire("./chunk-jxy6460z.js"),s=n();state.primed++}}}
function g6a(){return he()&&ty()&&!qus()&&(d??S())&&Osr()&&c6a()}
const note="no start-up call (primeReplEngineCheck) had made it";
export{ll,u6a,g6a,state};`;

// Stands in for bun-polyfill.mjs, which fork-runtime.mjs imports first.
const POLYFILL = `globalThis.Bun = { Transpiler: class StubTranspiler {
  constructor(options) { this.loader = options?.loader; }
  transformSync(code) { return \`stub:\${this.loader}:\${code}\`; }
  scanImports() { return [{ path: 'stub', kind: 'stub' }]; }
} };
`;

const BASE = { 'chunk-bun.js': BUN, 'chunk-adm.js': ADMISSION, 'chunk-eng.js': ENGINE, 'chunk-rt.js': RUNTIME };

const roots = [];
async function makeTree(files, { passes = [codeMode], version = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cc-fork-codemode-'));
  roots.push(root);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'cli.js'), '// entry\n');
  await writeFile(join(root, 'bun-polyfill.mjs'), POLYFILL);
  for (const [name, code] of Object.entries(files)) await writeFile(join(root, name), code);
  const result = await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes, version, strict: true });
  return { root, result };
}
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const load = (root, name) => import(pathToFileURL(join(root, name)).href);
const exists = (path) => access(path).then(() => true, () => false);

async function withOptIn(value, fn) {
  const saved = process.env.CLAUDE_CODE_NODE_UNSAFE_CODE_MODE;
  if (value === undefined) delete process.env.CLAUDE_CODE_NODE_UNSAFE_CODE_MODE;
  else process.env.CLAUDE_CODE_NODE_UNSAFE_CODE_MODE = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_NODE_UNSAFE_CODE_MODE;
    else process.env.CLAUDE_CODE_NODE_UNSAFE_CODE_MODE = saved;
  }
}

const probe = async (root) => {
  const adm = await load(root, 'chunk-adm.js');
  const eng = await load(root, 'chunk-eng.js');
  const rt = await load(root, 'chunk-rt.js');
  eng.calls.jsc = 0;
  rt.state.primed = 0;
  rt.state.commandNetworkListsOffered = false;
  const out = { admission: adm.I(), engine: eng.d(), jsc: eng.calls.jsc };
  out.active = rt.ll();
  rt.u6a();
  out.primed = rt.state.primed;
  out.switchOpenNetwork = rt.g6a();
  rt.state.commandNetworkListsOffered = true;
  out.switchLockedNetwork = rt.g6a();
  return out;
};

// ──────────────────────────────────────────────
//  The gates
// ──────────────────────────────────────────────

const REFUSED = { admission: 'runtime', engine: 'not_bun', jsc: 0, active: false, primed: 0, switchOpenNetwork: false, switchLockedNetwork: false };

test('F5: Node answers as upstream does unless the opt-in is exactly 1', async () => {
  const { root } = await makeTree(BASE);
  for (const value of [undefined, '', '0', 'true', 'yes']) {
    assert.deepEqual(await withOptIn(value, () => probe(root)), REFUSED, `CLAUDE_CODE_NODE_UNSAFE_CODE_MODE=${value}`);
  }
});

test('F5: with the opt-in all five checks accept Node, and bun:jsc is never loaded', async () => {
  const { root } = await makeTree(BASE);
  assert.deepEqual(await withOptIn('1', () => probe(root)), {
    admission: 'no_bash', // past the runtime gate, stopped by the next requirement
    engine: 'passed',
    jsc: 0,
    active: true,
    primed: 1,
    // the switch guard still needs the sandbox to list network commands
    switchOpenNetwork: false,
    switchLockedNetwork: true,
  });
});

test('F5: the opt-in is read when asked, not when the module loads', async () => {
  const { root } = await makeTree(BASE);
  const eng = await load(root, 'chunk-eng.js');
  assert.equal(await withOptIn(undefined, () => eng.d()), 'not_bun');
  assert.equal(await withOptIn('1', () => eng.d()), 'passed');
  assert.equal(await withOptIn(undefined, () => eng.d()), 'not_bun');
});

test('F5: without the pass the same fixtures refuse even with the variable set', async () => {
  const { root } = await makeTree(BASE, { passes: [] });
  assert.deepEqual(await withOptIn('1', () => probe(root)), REFUSED);
});

test('F5: the pass reports each site once and rewrites only the chunks that hold one', async () => {
  const { root, result } = await makeTree({ ...BASE, 'chunk-other.js': 'export const unrelated = "runtime";' });
  const summary = result.report.find(({ id }) => id === 'F5').summary;
  assert.equal(summary, 'admission 1, engine 1, runtime checks 1/1/1 (active/prime/switch)');
  assert.deepEqual(result.written, ['chunk-adm.js', 'chunk-eng.js', 'chunk-rt.js', ACORN_MODULE]);
  assert.equal(await readFile(join(root, 'chunk-bun.js'), 'utf8'), BUN);
  assert.equal(await readFile(join(root, 'chunk-other.js'), 'utf8'), 'export const unrelated = "runtime";');
  const patched = await readFile(join(root, 'chunk-adm.js'), 'utf8');
  assert.ok(patched.includes(`if(!(ae()||${CODE_MODE_OPT_IN}))return"runtime"`));
  assert.ok((await readFile(join(root, 'chunk-eng.js'), 'utf8')).includes(`function d(){if(${CODE_MODE_OPT_IN})return"passed";if(!ty())return"not_bun"`));
  assert.equal(result.runtimes.join(), 'fork-repl-transpiler.mjs');
  assert.equal(await readFile(join(root, RUNTIME_MODULE), 'utf8'),
    '// Written by scripts/fork-patches.mjs.\nimport "./bun-polyfill.mjs";\nimport "./fork-repl-transpiler.mjs";\n');
});

// Shapes a later release may move to: longer chains around the detector, an
// imported first operand in the switch guard (as 2.1.337's `he` could be),
// and a switch guard that starts with the detector.
const RESHAPED = [
  ['longer active and prime chains', (rt) => rt
    .replace('if(!ty()||!h())return!1;', 'if(!ty()||!h()||!c6a())return!1;')
    .replace('if(ty()&&v()!==!1)', 'if(ty()&&v()!==!1&&c6a())')],
  ['an imported call ahead of the detector in the switch guard', (rt) => rt
    .replace('import{ty}from"./chunk-bun.js";', 'import{ty,Wy}from"./chunk-bun.js";')
    .replace('function g6a(){return he()&&ty()', 'function g6a(){return Wy()&&ty()')],
  ['a switch guard with no leading operand', (rt) => rt
    .replace('function g6a(){return he()&&ty()', 'function g6a(){return ty()')],
];
for (const [name, reshape] of RESHAPED) {
  test(`F5: finds the Bun detector with ${name}`, async () => {
    const rt = reshape(RUNTIME);
    assert.notEqual(rt, RUNTIME, 'the fixture changed');
    const { root, result } = await makeTree({ ...BASE, 'chunk-rt.js': rt });
    assert.equal(result.report.find(({ id }) => id === 'F5').summary, 'admission 1, engine 1, runtime checks 1/1/1 (active/prime/switch)');
    const patched = await readFile(join(root, 'chunk-rt.js'), 'utf8');
    // Every wrapped call is ty(), never another import.
    assert.equal(patched.split(`||${CODE_MODE_OPT_IN})`).length - 1, 3);
    assert.equal(patched.split(`(ty()||${CODE_MODE_OPT_IN})`).length - 1, 3);
  });
}

test('F5: the pass is registered', () => {
  assert.ok(FORK_PASSES.includes(codeMode));
  assert.equal(codeMode.id, 'F5');
});

test('F5: a build without Code Mode is left alone', async () => {
  const files = { 'chunk-bun.js': BUN, 'chunk-a.js': 'export const a = () => "runtime";' };
  const { root, result } = await makeTree(files);
  assert.match(result.report.find(({ id }) => id === 'F5').summary, /^no Code Mode in this build/);
  assert.deepEqual(result.written, []);
  assert.equal(await exists(join(root, ACORN_MODULE)), false);
  assert.equal(await readFile(join(root, 'chunk-a.js'), 'utf8'), files['chunk-a.js']);
});

test('F5: before 2.1.334 only the admission gate and the engine check exist', async () => {
  const old = { ...BASE };
  delete old['chunk-rt.js'];
  const { result } = await makeTree(old, { version: '2.1.330' });
  assert.equal(result.report.find(({ id }) => id === 'F5').summary, 'admission 1, engine 1, runtime checks 0/0/0 (active/prime/switch)');
});

// A site that is missing, doubled or moved fails the build, never ships
// half the gates.
const without = (source, text) => {
  assert.ok(source.includes(text), `fixture lacks ${text}`);
  return source.replace(text, '');
};
const BROKEN = [
  ['no admission gate', { 'chunk-adm.js': ADMISSION.replace('return"runtime"', 'return"other"') }, null, /expected 1 Code Mode admission site, patched 0/],
  ['two admission gates', { 'chunk-adm.js': `${ADMISSION}function J(){if(!ae())return"runtime"}` }, null, /expected 1 Code Mode admission site, patched 2 in chunk-adm\.js/],
  ['no engine check', { 'chunk-eng.js': `${ENGINE}\nconst label="not_bun";`.replace('if(!ty())return"not_bun";', '') }, null, /expected 1 Code Mode engine site, patched 0/],
  ['an engine check whose marker was renamed', { 'chunk-eng.js': ENGINE.replaceAll('not_bun', 'not_jsc') }, null, /expected 1 Code Mode engine site, patched 0 in no file/],
  ['engine check as a bare if body', { 'chunk-eng.js': ENGINE.replace('function d(){if(!ty())return"not_bun";', 'function d(){if(globalThis.x)if(!ty())return"not_bun";') }, null, /not a statement of a block \(in chunk-eng\.js\)/],
  ['no active check', { 'chunk-rt.js': RUNTIME.replace('if(!ty()||!h())return!1;', 'if(!h())return!1;') }, null, /expected 1 Code Mode active site, patched 0/],
  ['no prime', { 'chunk-rt.js': RUNTIME.replace('if(ty()&&v()!==!1)', 'if(v()!==!1)') }, null, /expected 1 Code Mode prime site, patched 0/],
  ['no switch guard', { 'chunk-rt.js': RUNTIME.replace('he()&&ty()&&!qus()&&(d??S())&&Osr()&&c6a()', 'he()&&!qus()&&Osr()&&c6a()') }, null, /expected 1 Code Mode switch site, patched 0/],
  ['two Bun detectors', { 'chunk-rt.js': RUNTIME.replace('import{ty}from"./chunk-bun.js";', 'import{ty,Wy}from"./chunk-bun.js";').replace('if(ty()&&v()!==!1)', 'if(Wy()&&v()!==!1)') }, null, /different imports/],
  ['a switch guard calling another import', { 'chunk-rt.js': RUNTIME.replace('import{ty}from"./chunk-bun.js";', 'import{ty,Wy}from"./chunk-bun.js";').replace('function g6a(){return he()&&ty()', 'function g6a(){return he()&&Wy()') }, null, /expected 1 Code Mode switch site, patched 0/],
  ['2.1.334+ without the markers the checks hide behind', { 'chunk-rt.js': without(RUNTIME, 'const note="no start-up call (primeReplEngineCheck) had made it";') }, '2.1.337', /expected 1 Code Mode (active|prime|switch) site, patched 0/],
];
for (const [name, replaced, version, error] of BROKEN) {
  test(`F5: fails the build on ${name}`, async () => {
    await assert.rejects(makeTree({ ...BASE, ...replaced }, { version }), error);
  });
}

test('F5: patchCodeModeSource leaves a file without a site as it was', () => {
  const code = 'export function f(){return"runtime"}';
  assert.deepEqual(patchCodeModeSource(code, { admission: true, engine: true, runtime: false }),
    { code, found: { admission: 0, engine: 0, active: 0, prime: 0, switch: 0 } });
});

// ──────────────────────────────────────────────
//  The runtime half: Bun.Transpiler({ replMode: true })
// ──────────────────────────────────────────────

let tree;
before(async () => {
  tree = (await makeTree(BASE)).root;
  // What the launcher does: the polyfill, then the shims. This puts the
  // stand-in Bun.Transpiler, wrapped, on globalThis.
  await load(tree, RUNTIME_MODULE);
});

const replTranspiler = () => new Bun.Transpiler({ loader: 'js', replMode: true });
const fresh = () => vm.createContext({ setTimeout, fetchPair: async () => ({ a: 1, b: [2, { c: 3 }] }) });
// What the REPL tool does with the output: run it in the session's context
// and unwrap the envelope (only an object with no prototype and the one key
// `value` is one; a top-level `return` gives its operand as is).
const run = async (context, code) => {
  const result = await vm.runInContext(replTranspiler().transformSync(code), context);
  const enveloped = result !== null && typeof result === 'object' && Object.getPrototypeOf(result) === null &&
    Reflect.ownKeys(result).length === 1 && 'value' in result;
  const value = enveloped ? result.value : result;
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
};

test('F5: the shim leaves acorn alone until a script is compiled', async () => {
  const require = createRequire(import.meta.url);
  const cached = () => Object.keys(require.cache).filter((path) => path.endsWith(ACORN_MODULE));
  for (const path of cached()) delete require.cache[path];
  // A second copy of the shim, over a Transpiler of its own, so the state it
  // keeps starts empty whatever ran before.
  const saved = globalThis.Bun;
  globalThis.Bun = { Transpiler: class { transformSync() { return ''; } scanImports() { return []; } } };
  try {
    await import(`${pathToFileURL(join(tree, 'fork-repl-transpiler.mjs')).href}?lazy`);
    assert.equal(new Bun.Transpiler({ loader: 'js', replMode: true }).constructor.name, 'ReplTranspiler');
    assert.deepEqual(cached(), []);
    new Bun.Transpiler({ loader: 'js', replMode: true }).transformSync('1');
    assert.equal(cached().length, 1);
  } finally {
    globalThis.Bun = saved;
  }
});

test('F5: bindings persist across calls in one context, with the last expression as the value', async () => {
  const context = fresh();
  const calls = [
    ['1+1', 2],
    ['const x = 40; let y; var z = 1; x + 1', 41],
    ['x + z', 41],
    ['y', undefined],
    ['const { a, b: [first, { c = 0, d = 9 }], ...rest } = await fetchPair(); [a, first, c, d, rest]', [1, 2, 3, 9, {}]],
    ['const [p, , ...more] = [1, 2, 3, 4]; ({ p, more })', { p: 1, more: [3, 4] }],
    ['[a, first, c, d, p, more.length]', [1, 2, 3, 9, 1, 2]],
    ['const t = twice(4)\nfunction twice(n) { return n * 2 }\nt', 8],
    ['class Box { constructor(v) { this.v = v } }\nnew Box(twice(x)).v', 80],
    ['await new Promise((r) => setTimeout(r, 1)); x', 40],
    ['const done = 1', undefined],
    ['done + 1', 2],
    ['x = x + 1; x', 41],
    ['async function later() { return 5 }\nawait later()', 5],
    ['function* gen() { yield 1; yield 2 }\n[...gen()]', [1, 2]],
    ['"use strict"; const s = 1; s', 1],
    ['a1 = 1, b1 = 2', 2],
    ['// leading\n/* block */ 1 + 2 // trailing', 3],
    ['return 5', 5],
  ];
  for (const [code, expected] of calls) assert.deepEqual(await run(context, code), expected, code);
});

test('F5: a declaration that throws midway leaves the earlier ones in place', async () => {
  const context = fresh();
  await assert.rejects(run(context, 'const first = 1; const second = nope(); const third = 3'), /nope is not defined/);
  assert.equal(await run(context, 'first'), 1);
});

test('F5: a var below the top level persists too', async () => {
  const context = fresh();
  assert.equal(await run(context, 'for (var i = 0; i < 3; i++) {}\ni'), 3);
  assert.equal(await run(context, 'i'), 3);
  assert.equal(await run(context, 'if (true) { var { q } = { q: 7 } } else var never = 1\nq'), 7);
  assert.equal(await run(context, 'q'), 7);
  assert.deepEqual(await run(context, 'for (var k in { a: 1, b: 2 }) {}\nfor (var [m, n] of [[1, 2]]) {}\n[k, m, n]'), ['b', 1, 2]);
  assert.deepEqual(await run(context, 'switch (1) { case 1: var sw = 9; break }\ntry { var tv = 4 } catch {}\n[sw, tv]'), [9, 4]);
  assert.deepEqual(await run(context, '[k, m, n, sw, tv]'), ['b', 1, 2, 9, 4]);
  // a statement before it that ends without a semicolon must not call into it
  assert.equal(await run(context, '{ const before = 1\n var { w } = { w: before + 1 } }\nw'), 2);
});

test('F5: a var inside a function stays inside it', async () => {
  const context = fresh();
  assert.equal(await run(context, 'function count() { for (var j = 0; j < 2; j++); return j }\ncount()'), 2);
  assert.equal(await run(context, 'typeof j'), 'undefined');
});

test('F5: the output has the envelope the REPL tool expects', () => {
  const transpile = (code) => replTranspiler().transformSync(code);
  assert.match(transpile('const { a } = f()\nlet [b] = g()\na + b'), /^var a, b;\n\(async \(\) => \{\n/);
  assert.match(transpile('1 + 1'), /^\(async \(\) => \{\nreturn \{\n__proto__: null,\nvalue: \(1 \+ 1\)\n\};\n\}\)\(\);\n$/);
  // a `let` without a value is only declared: re-initialising it is the caller's job
  assert.equal(transpile('let y;\n5'), 'var y;\n(async () => {\nreturn {\n__proto__: null,\nvalue: (5)\n};\n})();\n');
  // a function keeps its place, preceded by the copy onto the context's global
  assert.match(transpile('twice(2)\nfunction twice(n) { return n * 2 }'), /\(async \(\) => \{\ntwice\(2\)\nthis\.twice = twice;\nfunction twice\(n\) \{ return n \* 2 \}\n\}\)\(\);\n$/);
  // only the last of two declarations of a name is copied
  assert.equal(transpile('function f() { return 1 }\nfunction f() { return 2 }').match(/this\.f = f;/g).length, 1);
  // a script that is only a statement has no value
  assert.doesNotMatch(transpile('const done = 1'), /__proto__/);
  // a directive is not a result
  assert.doesNotMatch(transpile('"use strict"'), /__proto__/);
});

test('F5: a syntax error carries the position Code Mode shows', () => {
  const transpile = (code) => replTranspiler().transformSync(code);
  assert.throws(() => transpile('const = 1\nfoo('), (error) => {
    assert.equal(error.name, 'SyntaxError');
    assert.equal(error.message, 'Unexpected token');
    assert.deepEqual(error.position, { line: 1, column: 7, lineText: 'const = 1' });
    return true;
  });
  assert.throws(() => transpile('const ok = 1\nconst bad = ;'), (error) => {
    assert.deepEqual(error.position, { line: 2, column: 13, lineText: 'const bad = ;' });
    return true;
  });
});

test('F5: scanImports names the module loading Code Mode refuses', () => {
  const scan = (code) => replTranspiler().scanImports(code);
  assert.deepEqual(scan('1 + 1'), []);
  assert.deepEqual(scan('const fs = require("fs")'), [{ path: 'fs', kind: 'require-call' }]);
  assert.deepEqual(scan('await import("node:path")'), [{ path: 'node:path', kind: 'dynamic-import' }]);
  assert.deepEqual(scan('import a from "a"\nexport * from "b"\nrequire(name)'), [
    { path: 'a', kind: 'import-statement' }, { path: 'b', kind: 'import-statement' }, { path: '', kind: 'require-call' },
  ]);
  assert.throws(() => scan('const = 1'), SyntaxError);
});

test('F5: without replMode the polyfill answers', () => {
  for (const options of [{ loader: 'ts' }, { loader: 'js', replMode: false }, { loader: 'tsx', replMode: 'yes' }]) {
    const transpiler = new Bun.Transpiler(options);
    assert.equal(transpiler.transformSync('1 + 1'), `stub:${options.loader}:1 + 1`);
    assert.deepEqual(transpiler.scanImports('1 + 1'), [{ path: 'stub', kind: 'stub' }]);
  }
  // not a string: replMode has nothing to compile, the polyfill decides
  assert.equal(replTranspiler().transformSync(undefined), 'stub:js:undefined');
});

test('F5: the shim refuses to load without the polyfill it wraps', async () => {
  const saved = globalThis.Bun;
  delete globalThis.Bun;
  try {
    await assert.rejects(import(`${pathToFileURL(join(tree, 'fork-repl-transpiler.mjs')).href}?missing`), /Bun\.Transpiler is missing/);
  } finally {
    globalThis.Bun = saved;
  }
});
