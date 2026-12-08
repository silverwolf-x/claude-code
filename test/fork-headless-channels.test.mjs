import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as acorn from 'acorn';
import { transformSync } from 'esbuild';
import { patchHeadlessChannels, headlessChannels } from '../scripts/fork/headless-channels.mjs';
import { patchForkTree } from '../scripts/fork-patches.mjs';

// ──────────────────────────────────────────────
//  F4: after a plugin reload, headless mode installs MCP clients with no turn
//  running; their channel handlers must be registered on that change.
//
//  The fixture has the 2.1.337 shape: the handler function holds the marker
//  string, `registerChannelHandler` is an arrow with three identifier
//  arguments, the elicitation subscription sits well before `let Uo`, and a
//  second subscription and a destructured `registerChannelHandler` are decoys.
// ──────────────────────────────────────────────

const FIXTURE = `
const trace = [];
export const getTrace = () => trace;
function ze(name, message) { trace.push(name + ': ' + message); }
function ep(clients) { trace.push('elicitation ' + clients.length); }
function KS() {} function sp() {} function $S() {} function RP() {} function CE() {}
function Rte(e, o) { ze(o, 'Channel notifications registered'); }
function RS(e, o, s) {
  if (e.type !== 'connected') return;
  ze(e.name, 'Channel notifications re-registered after reconnect');
  o.push(e.name + '/' + s().length);
}
class Coordinator {
  constructor({ store, registerChannelHandler: Xn }) { this.registerChannelHandler = Xn; }
}
export function dte(A, V, D, Ke, early) {
  let Ju = A().mcp.clients;
  ep(Ju), V(() => {
    let Q = A().mcp.clients;
    if (Q === Ju) return;
    if (Ju = Q, KS(Q), Q.length > 0) sp();
    ep(Q), $S(Q), RP(Q);
  });
  let Q2 = A().mcp.clients;
  V(() => { let ne = A().mcp.clients; if (ne !== Q2) Q2 = ne, CE(); });
  if (early) D([{ name: 'early', type: 'connected' }]);
  let Uo = () => A().mcp.clients, Cd = 1;
  let Ci = new Coordinator({ store: A, registerChannelHandler: (Q) => RS(Q, Ke, Uo), buildAllTools: Cd }), Jd = 2;
  return Ci;
}
`;

const MINIFIED = transformSync(FIXTURE, { minifyIdentifiers: true, minifyWhitespace: true, format: 'esm' }).code;

let loaded = 0;
const load = (code) => import('data:text/javascript,' + encodeURIComponent(`${code}\n//${loaded++}`));

function store(clients = []) {
  let state = { mcp: { clients } };
  const listeners = [];
  return {
    A: () => state,
    V: (fn) => { listeners.push(fn); },
    D: (next) => { state = { mcp: { clients: next } }; for (const fn of listeners) fn(); },
  };
}

for (const [shape, source] of [['readable', FIXTURE], ['minified', MINIFIED]]) {
  test(`F4 (${shape}): a client installed with no turn running gets its channel handler`, async () => {
    const patched = patchHeadlessChannels(source);
    assert.equal(patched.patched, 1);
    const { dte, getTrace } = await load(patched.code);
    const s = store();
    const queue = [];
    dte(s.A, s.V, s.D, queue, false);

    const a = { name: 'a', type: 'connected' };
    const b = { name: 'b', type: 'pending' };
    s.D([a, b]);
    // Elicitation first, as wireTurn does, then the channel for connected rows only.
    const trace = getTrace();
    assert.deepEqual(trace.slice(trace.indexOf('elicitation 2')),
      ['elicitation 2', 'a: Channel notifications re-registered after reconnect']);
    assert.deepEqual(queue, ['a/2']);
  });

  test(`F4 (${shape}): the same clients array registers nothing again, a new one registers all connected`, async () => {
    const { dte } = await load(patchHeadlessChannels(source).code);
    const s = store();
    const queue = [];
    dte(s.A, s.V, s.D, queue, false);
    const a = { name: 'a', type: 'connected' };
    const next = [a, { name: 'c', type: 'connected' }];
    s.D(next);
    assert.deepEqual(queue, ['a/2', 'c/2']);
    s.D(next);
    assert.deepEqual(queue, ['a/2', 'c/2']);
    s.D([...next]);
    assert.deepEqual(queue, ['a/2', 'c/2', 'a/2', 'c/2']);
  });

  test(`F4 (${shape}): a store change before the handler's inputs exist does not throw`, async () => {
    // The elicitation subscription fires here, while Uo is still in its
    // temporal dead zone. The channel subscription does not exist yet.
    const { dte, getTrace } = await load(patchHeadlessChannels(source).code);
    const s = store();
    const queue = [];
    dte(s.A, s.V, s.D, queue, true);
    assert.deepEqual(queue, []);
    assert.ok(getTrace().includes('elicitation 1'));
    const b = { name: 'b', type: 'connected' };
    s.D([...s.A().mcp.clients, b]);
    assert.deepEqual(queue, ['early/2', 'b/2']);
  });
}

test('F4: the edit is one new subscription after the registration, wired from the AST names', () => {
  const { code } = patchHeadlessChannels(FIXTURE);
  assert.match(code, /Jd = 2;\{let __ccChannelRows=A\(\)\.mcp\.clients;V\(\(\)=>\{let __ccChannelNext=A\(\)\.mcp\.clients;/);
  assert.match(code, /__ccChannelNext\.forEach\(\(__ccChannelClient\)=>RS\(__ccChannelClient,Ke,Uo\)\)/);
  // The elicitation callback is left alone.
  assert.ok(code.includes('ep(Q), $S(Q), RP(Q);\n  });'));
  acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
});

test('F4: applying the edit twice changes nothing', () => {
  for (const source of [FIXTURE, MINIFIED]) {
    const once = patchHeadlessChannels(source);
    const twice = patchHeadlessChannels(once.code);
    assert.equal(twice.patched, 0);
    assert.equal(twice.code, once.code);
  }
});

test('F4: a moved or ambiguous anchor throws instead of shipping unpatched', () => {
  const marker = "ze(e.name, 'Channel notifications re-registered after reconnect');";
  const registration = 'registerChannelHandler: (Q) => RS(Q, Ke, Uo)';
  const callback = 'if (Q === Ju) return;';
  assert.ok(FIXTURE.includes(marker) && FIXTURE.includes(registration) && FIXTURE.includes(callback));

  // No handler function / no registration / registration calls something else.
  assert.throws(() => patchHeadlessChannels('export {};'), /F4: expected one headless registerChannelHandler anchor/);
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace(marker, '')), /F4: expected one headless registerChannelHandler anchor/);
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace(registration, 'registerChannelHandler: (Q) => other(Q, Ke, Uo)')),
    /F4: expected one headless registerChannelHandler anchor/);
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace(registration, 'registerChannelHandler: (Q) => RS(Ke, Q, Uo)')),
    /F4: expected one headless registerChannelHandler anchor/);

  // Two registrations of the handler.
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace('buildAllTools: Cd }),', 'buildAllTools: Cd, again: { registerChannelHandler: (Z) => RS(Z, Ke, Uo) } }),')),
    /F4: expected one headless registerChannelHandler anchor/);

  // The clients-change callback is gone, or there are two.
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace(callback, '')), /F4: expected one headless MCP clients-change callback, found 0/);
  const second = '  V(() => { let X = A().mcp.clients; if (X === Ju) return; Ju = X; });\n';
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace('  let Q2 =', second + '  let Q2 =')),
    /F4: expected one headless MCP clients-change callback, found 2/);

  // The marker in an anonymous function, or a computed key: still the F4 error.
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace(marker, '') + `export default function () { ze('x', 'Channel notifications re-registered after reconnect'); }`),
    /F4: expected one headless registerChannelHandler anchor/);
  assert.throws(() => patchHeadlessChannels(FIXTURE.replace(registration, '[registerChannelHandler]: (Q) => RS(Q, Ke, Uo)')),
    /F4: expected one headless registerChannelHandler anchor/);

  // Two handler functions carrying the marker.
  assert.throws(() => patchHeadlessChannels(FIXTURE + `function RS2() { ze('x', 'Channel notifications re-registered after reconnect'); }`),
    /F4: expected one headless registerChannelHandler anchor/);
});

test('F4: a name the edit needs that is declared after the registration throws', () => {
  const late = FIXTURE.replace('let Uo = () => A().mcp.clients, Cd = 1;', 'let Cd = 1;')
    .replace('Jd = 2;', 'Jd = 2;\n  let Uo = () => A().mcp.clients;');
  assert.throws(() => patchHeadlessChannels(late), /F4: Uo is declared after the registerChannelHandler registration/);
});

test('F4: a registration or subscription inside a nested block throws', () => {
  const nested = FIXTURE.replace(/  let Ci = new Coordinator[^\n]*\n/, (m) => `  { ${m} }\n`);
  assert.throws(() => patchHeadlessChannels(nested), /F4: the registerChannelHandler registration is not in a plain top-level statement/);
  const blockSub = FIXTURE.replace('  ep(Ju), V(() => {', '  if (true) { V(() => {').replace('ep(Q), $S(Q), RP(Q);\n  });', 'ep(Q), $S(Q), RP(Q);\n  }); }');
  assert.notEqual(blockSub, FIXTURE);
  assert.throws(() => patchHeadlessChannels(blockSub), /F4: the clients-change subscription is not in a plain top-level statement/);
});

// ── The pass inside the tree runner ──

const ctxOf = (files) => {
  const store = new Map(Object.entries(files));
  return {
    files: [...store.keys()],
    written: new Map(),
    async read(rel) { return this.written.get(rel) ?? store.get(rel); },
    write(rel, code) { this.written.set(rel, code); },
  };
};

test('F4 pass: patches the one module that holds the anchors and reports it', async () => {
  const ctx = ctxOf({ 'chunk-a.js': 'export const a = 1;', 'chunk-b.js': FIXTURE, 'sub/chunk-c.js': 'registerChannelHandler;' });
  const summary = await headlessChannels.run(ctx);
  assert.equal(summary, 'chunk-b.js: 1 site');
  assert.deepEqual([...ctx.written.keys()], ['chunk-b.js']);
  assert.equal(ctx.written.get('chunk-b.js'), patchHeadlessChannels(FIXTURE).code);
  // A second run over its own output reports instead of editing.
  assert.equal(await headlessChannels.run(ctxOf({ 'chunk-b.js': ctx.written.get('chunk-b.js') })), 'chunk-b.js: already applied');
});

test('F4 pass: zero or two modules with the anchors fail the build', async () => {
  await assert.rejects(headlessChannels.run(ctxOf({ 'a.js': 'export {};' })), /F4: expected the channel handler in one module, found 0/);
  await assert.rejects(headlessChannels.run(ctxOf({ 'a.js': FIXTURE, 'b.js': FIXTURE })), /F4: expected the channel handler in one module, found 2: a\.js, b\.js/);
});

test('F4 pass: patchForkTree writes the patched module and the file still parses', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cc-fork-channels-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'cli.js'), 'export {};\n');
  await writeFile(join(root, 'chunk-x.js'), FIXTURE);
  const { report, written } = await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [headlessChannels] });
  assert.deepEqual(report.map((r) => [r.id, r.summary]), [['F1', 'cli.js → cli-entry.js'], ['F4', 'chunk-x.js: 1 site']]);
  assert.deepEqual(written, ['chunk-x.js']);
  const code = await readFile(join(root, 'chunk-x.js'), 'utf8');
  acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.equal(code, patchHeadlessChannels(FIXTURE).code);
});
