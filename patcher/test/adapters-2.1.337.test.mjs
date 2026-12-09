import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, realpath, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectLayout } from '../core/layout.mjs';
import { createScanContext, scanPatch, parse } from '../core/scan.mjs';
import { walk } from '../core/match.mjs';
import { compilePatch, mergeByFile, writeFiles, verifyPatch } from '../core/apply.mjs';
import { loadPatches } from '../core/registry.mjs';

// ──────────────────────────────────────────────
//  The 2.1.337 adapters of three patches
//
//  2.1.337 broke file-read-limit, transcript-dialog-replay and
//  voice-asr-backend for three unrelated reasons:
//
//  - the read-limit constant moved to another chunk and is imported;
//  - the minifier started handing out `$`-prefixed names (`subscribe($e)`),
//    which a `\w+` regex in `contains` does not match;
//  - the voice connector gained a fourth parameter and a three-parameter
//    wrapper that calls it.
//
//  Each case runs the real declaration over a fixture trimmed from the 2.1.337
//  tree (names kept) and over the shape before it, through scan, splice,
//  re-parse, write and the patch's own `verify`.
// ──────────────────────────────────────────────

const MARKER = /\/\*@cc:[^*]*\*\//g;
const PATCHES = loadPatches();

async function apply(id, files) {
  const patch = (await PATCHES).find((p) => p.id === id);
  assert.ok(patch, `no patch "${id}"`);
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'adapters-337-')));
  try {
    const all = { 'cli.js': 'import"./chunk-a.js";\n', ...files };
    for (const [name, text] of Object.entries(all)) {
      await mkdir(join(dir, name, '..'), { recursive: true });
      await writeFile(join(dir, name), text);
    }
    const layout = await detectLayout(join(dir, 'cli.js'));
    const result = await scanPatch(patch, createScanContext(layout));
    const ids = result.sites.map((s) => s.site.id);
    if (!result.ok) return { ok: false, missing: result.missing, ids, values: result.values, out: {} };

    const merged = mergeByFile([compilePatch(patch, result)]);
    await writeFiles(dir, merged);
    const problems = await verifyPatch(dir, patch, merged, result.values);
    const out = {};
    for (const file of merged.keys()) out[file] = (await readFile(join(dir, file), 'utf8')).replace(MARKER, '');
    return { ok: true, ids, values: result.values, out, problems, rewritten: Object.keys(out).sort() };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function swap(src, ...pairs) {
  return pairs.reduce((text, [from, to]) => {
    assert.equal(text.split(from).length - 1, 1, `fixture should hold exactly one: ${from}`);
    return text.replace(from, to);
  }, src);
}

function fnText(src, name) {
  let found;
  walk(parse(src), (n) => {
    if (n.type === 'FunctionDeclaration' && n.id.name === name) found = src.slice(n.start, n.end);
  });
  assert.ok(found, `no function ${name}`);
  return found;
}

// ── file-read-limit ────────────────────────────────────────────────────

const READ = 'maxTokens:o()??aAs';
const reader = (head) => `${head}var r={};function wo(){return{}}`
  + 'function o(){let e=r.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS;if(e!==void 0&&e>0)return e;return}'
  + `function BL(){let e=wo();return e.defaultFileReadingLimits??={maxSizeBytes:262144,${READ}},e.defaultFileReadingLimits}`;

// 2.1.337: declared and exported elsewhere; a second importer scales it into
// an unrelated cap, which the patch must not move.
const READER_337 = reader('import{aAs}from"./chunk-b.js";');
const DECL_337 = 'var Ce="Read",aAs=25000;export{Ce,aAs};';
const OTHER_337 = 'import{aAs}from"./chunk-b.js";var sle=4,tRs=aAs*sle;export{tRs};';
// Before: the constant sat beside its reader.
const READER_OLD = reader('var aAs=25000;');

test('file-read-limit, 2.1.337: the read is raised, the moved declaration and its other importer are not', async () => {
  const r = await apply('file-read-limit', { 'chunk-a.js': READER_337, 'chunk-b.js': DECL_337, 'chunk-c.js': OTHER_337 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.rewritten, ['chunk-a.js']);
  assert.equal(r.out['chunk-a.js'], swap(READER_337, [READ, 'maxTokens:o()??100000']));
});

test('file-read-limit, before 2.1.337: the same read site is rewritten with the constant beside it', async () => {
  const r = await apply('file-read-limit', { 'chunk-a.js': READER_OLD });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.out['chunk-a.js'], swap(READER_OLD, [READ, 'maxTokens:o()??100000']));
});

// ── transcript-dialog-replay ───────────────────────────────────────────

const EMITTER = 'function je(){let t=new Set;return{subscribe(n){t.add(n);return()=>t.delete(n)},emit(n){for(let o of t)o(n)}}}';
// d9e as 2.1.337 ships it, with the request's option list trimmed.
const FACTORY_337 = 'function d9e(){let h=je(),U=je(),z=je(),de=new Map,ge=0,Se=0;return{'
  + 'subscribe($e){Se+=1;let Ze=h.subscribe($e),it=!1;return()=>{if(it)return;it=!0,Se-=1,Ze()}},'
  + 'onCancel:U.subscribe,onUpdate:z.subscribe,'
  + 'reply($e){let Ze=de.get($e.id);if(!Ze)return;de.delete($e.id),Ze($e)},'
  + 'request({kind:$e,payload:Ze},Et){ge+=1;let Lt=`dialog-${ge}`,{promise:Wt,resolve:Kt}=Promise.withResolvers(),Qt=Et?.signal;'
  + 'if(Qt?.aborted||Se===0)return queueMicrotask(()=>Kt({id:Lt,cancelled:!0})),{id:Lt,replied:Wt,update:()=>{}};'
  + 'let Yt;if(de.set(Lt,(Gt)=>{if(Qt&&Yt)Qt.removeEventListener("abort",Yt);Kt(Gt)}),Qt)'
  + 'Yt=()=>{if(de.delete(Lt))Kt({id:Lt,cancelled:!0}),U.emit(Lt)},Qt.addEventListener("abort",Yt,{once:!0});'
  + 'return h.emit({id:Lt,kind:$e,payload:Ze,onFirstReveal:Et?.onFirstReveal}),'
  + '{id:Lt,replied:Wt,update:(Gt)=>{if(de.has(Lt))z.emit({id:Lt,payload:Gt})}}}}}';
// Before: the same function with plain word names.
const FACTORY_OLD = FACTORY_337.replaceAll('$e', 'q');

const makeChannel = (src) => new Function(`${src};return d9e()`)();

for (const [label, factory, listener] of [['2.1.337 ($-names)', FACTORY_337, '$e'], ['before 2.1.337', FACTORY_OLD, 'q']]) {
  test(`transcript-dialog-replay, ${label}: a request raised with no subscriber is replayed to the next one`, async () => {
    const src = `${EMITTER}${factory}`;
    const r = await apply('transcript-dialog-replay', { 'chunk-a.js': src });
    assert.equal(r.ok, true);
    assert.deepEqual(r.problems, []);
    assert.equal(r.values.pending, 'de');
    assert.equal(r.values.listener, listener);
    assert.deepEqual(r.ids, ['factory', 'no-cancel-without-subscriber', 'remember-event', 'replay-on-subscribe', 'forget-on-reply']);

    // Shipped: cancelled on the spot.
    const stock = makeChannel(src).request({ kind: 'perm', payload: 1 });
    assert.deepEqual(await stock.replied, { id: 'dialog-1', cancelled: true });

    // Patched: kept, shown to the next subscriber, answered once.
    const ch = makeChannel(r.out['chunk-a.js']);
    const req = ch.request({ kind: 'perm', payload: 1 });
    const seen = [];
    ch.subscribe((ev) => seen.push(ev.id));
    await new Promise((res) => setTimeout(res, 0));
    assert.deepEqual(seen, ['dialog-1']);
    ch.reply({ id: 'dialog-1', ok: true });
    assert.deepEqual(await req.replied, { id: 'dialog-1', ok: true });
    const late = [];
    ch.subscribe((ev) => late.push(ev.id));
    await new Promise((res) => setTimeout(res, 0));
    assert.deepEqual(late, [], 'an answered request is not replayed');
  });
}

// ── voice-asr-backend ──────────────────────────────────────────────────

const CONNECT_BODY = 'let u=fo();if(!u?.accessToken)return t("[voice_stream] No OAuth token available"),null;'
  + 'let C=new URLSearchParams({encoding:"linear16",sample_rate:"16000"});return{C}';
const CONNECTOR_337 = `async function R(e,o,l,d){${CONNECT_BODY}}`;
// 2.1.337: the exported entry wraps the connector for the proxy-407 retry.
const WRAPPER_337 = 'async function uzo(e,o,l){if(Rye()===void 0)return R(e,o,l,void 0);'
  + 'let d=await R({onTranscript:e.onTranscript,onReady:()=>e.onReady(d)},o,l,void 0);return d}';
const VOICE_337 = `function t(){}function fo(){return null}function Rye(){return}${WRAPPER_337}${CONNECTOR_337}export{uzo};`;
const VOICE_OLD = `function t(){}function fo(){return null}async function R(e,o,l){${CONNECT_BODY}}export{R};`;
const DIVERT = 'if(process.env.CLAUDE_CODE_ASR!=="0")return __ccppAsrConnect(e,o);';

test('voice-asr-backend, 2.1.337: the four-parameter connector is diverted, its wrapper is left as shipped', async () => {
  const r = await apply('voice-asr-backend', { 'chunk-a.js': VOICE_337 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.values, { connector: 'R', cbArg: 'e', optArg: 'o' });
  const out = r.out['chunk-a.js'];
  assert.ok(fnText(out, 'R').startsWith(`async function R(e,o,l,d){${DIVERT}`));
  assert.equal(fnText(out, 'uzo'), WRAPPER_337);
  assert.ok(out.indexOf('async function __ccppAsrConnect(') < out.indexOf('async function R('), 'adapter sits ahead of the connector');
});

test('voice-asr-backend, before 2.1.337: the three-parameter connector still matches', async () => {
  const r = await apply('voice-asr-backend', { 'chunk-a.js': VOICE_OLD });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.ok(fnText(r.out['chunk-a.js'], 'R').startsWith(`async function R(e,o,l){${DIVERT}`));
});

test('voice-asr-backend: a two-parameter lookalike is not taken for the connector', async () => {
  const r = await apply('voice-asr-backend', { 'chunk-a.js': VOICE_OLD.replace('R(e,o,l)', 'R(e,o)') });
  assert.equal(r.ok, false);
  assert.equal(r.missing, 'transport');
});
