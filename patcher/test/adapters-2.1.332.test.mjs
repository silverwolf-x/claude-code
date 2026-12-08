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
//  The 2.1.332 adapters of three patches
//
//  59e00ae made context-limit, disable-collapse-read-search and limit-cards
//  match 2.1.332 while still matching what came before. Each case here is a
//  small minified-looking source in one of the two shapes, run through the
//  real declaration (loaded the way the CLI loads it, payloads included) and
//  the full write path: scan, splice, re-parse, write, then the patch's own
//  `verify`. What changes between the shapes is spelled out beside each
//  fixture; the decoys in them are what the matchers have to leave alone.
//
//  Fixtures are trimmed from the 2.1.337 tree for the new shapes (names kept)
//  and written from the patch descriptions for the old ones.
// ──────────────────────────────────────────────

const MARKER = /\/\*@cc:[^*]*\*\//g;
const PATCHES = loadPatches();

// Lay `files` out as a split install, run one patch from patches/*.json over
// it and write the result. `out` is each rewritten file with the markers
// stripped; `ids` the sites that matched, in scan order.
async function apply(id, files) {
  const patch = (await PATCHES).find((p) => p.id === id);
  assert.ok(patch, `no patch "${id}"`);
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'adapters-332-')));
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

// `src` with each [from, to] applied once; a `from` that is not there exactly
// once would make the expected text meaningless, so that fails first.
function swap(src, ...pairs) {
  return pairs.reduce((text, [from, to]) => {
    assert.equal(text.split(from).length - 1, 1, `fixture should hold exactly one: ${from}`);
    return text.replace(from, to);
  }, src);
}

// The source of the top-level function called `name`.
function fnText(src, name) {
  let found;
  walk(parse(src), (n) => {
    if (n.type === 'FunctionDeclaration' && n.id.name === name) found = src.slice(n.start, n.end);
  });
  assert.ok(found, `no function ${name}`);
  return found;
}

// ── context-limit ──────────────────────────────────────────────────────

const SHORT_CIRCUIT = 'var __ccppCtx=+process.env.CLAUDE_CODE_CONTEXT_LIMIT;'
  + 'if(Number.isFinite(__ccppCtx)&&__ccppCtx>0)return __ccppCtx;';

// The functions whose first statement is the short-circuit, by name.
const shortCircuited = (src) => [...src.matchAll(/function (\w+)\([^)]*\)\{var __ccppCtx=/g)].map((m) => m[1]).sort();

// Evaluate a patched (or pristine) fixture against a fake process, so the
// short-circuit is seen to answer, not only to be present.
const load = (src, names, env) => new Function('process', `${src};return{${names}}`)({ env });

// Up to 2.1.328, one resolver: (model, context). Answers the [1m] opt-in with
// 1e6, honours CLAUDE_CODE_MAX_CONTEXT_TOKENS only for some models, ends at the
// 200000 default.
const CTX_LEGACY = 'var r=process.env;'
  + 'function Rv(e,o){if(e.includes("[1m]"))return 1e6;let s=r.CLAUDE_CODE_MAX_CONTEXT_TOKENS;'
  + 'if(s!==void 0&&s>0&&e.includes("opus"))return Number(s);return 200000}'
  + 'function use(e){return Rv(e,0)}';

// 2.1.302: a two-argument entry (the [1m] opt-in, the clamp) around a
// one-argument body that holds the env var. The entry comes first, and does not
// name the variable, so resolver-guard cannot take it for the resolver.
const CTX_SPLIT = 'var r=process.env;'
  + 'function Rv(e,o){if(e.includes("[1m]"))return 1e6;let s=Lb(e);return o==="clamp"?Math.min(s,200000):s}'
  + 'function Lb(e){if(e.includes("sonnet"))return 1e6;let s=r.CLAUDE_CODE_MAX_CONTEXT_TOKENS;'
  + 'if(s!==void 0&&s>0&&e.includes("opus"))return Number(s);return 200000}';

// 2.1.332+, as 2.1.337 ships it: kv() answers the env var while DISABLE_COMPACT
// is set; XU opens with `let _=kv();if(_!==void 0)return _;`. Htl, the
// auto-compact check, calls kv inline. Sv names the env var too, but returns
// constants rather than 1e6 and takes two arguments.
const KV = 'function kv(){if(Ie(process.env.DISABLE_COMPACT)){let e=r.CLAUDE_CODE_MAX_CONTEXT_TOKENS;if(e!==void 0&&e>0)return e}return}';
const HTL = 'function Htl(e,o=Abt()){return o&&kv()===void 0&&e>oO}';
const XU = 'function XU(e,o,s){let _=kv();if(_!==void 0)return _;if(Iws(e,o,s))return Math.max(Sv(e,s),ff);let g=O7d(e,s);return g!==null?g:Sv(e,s)}';
const SV = 'function Sv(e,o){let h=r.CLAUDE_CODE_MAX_CONTEXT_TOKENS;if(h!==void 0&&h>0)return h;return e.includes("[1m]")?VU:T5t}';
const CTX_GATED = 'var r=process.env,T5t=2e5,VU=1e6,ff=1e3,oO=5e4;'
  + 'function Ie(e){return e==="1"}function Abt(){return!0}function Iws(){return!1}function O7d(){return null}'
  + `${KV}${HTL}${XU}${SV}`;

test('context-limit, up to 2.1.328: the one resolver gets the short-circuit and nothing else is read', async () => {
  const r = await apply('context-limit', { 'chunk-a.js': CTX_LEGACY });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.values.legacyResolver, 'Rv', 'the detect stage found the legacy resolver');
  assert.equal(r.values.contextArg, 'o', 'unsplit: it still takes the context argument');
  assert.equal(r.values.splitBody, undefined);
  assert.deepEqual(r.ids, ['legacy-resolver', 'resolver-guard', 'context-arg']);
  assert.equal(r.out['chunk-a.js'], swap(CTX_LEGACY, ['function Rv(e,o){', `function Rv(e,o){${SHORT_CIRCUIT}`]));

  // Behaviour: the env var now wins for a [1m] model, which answered 1e6 before.
  const env = { CLAUDE_CODE_CONTEXT_LIMIT: '12345' };
  assert.equal(load(CTX_LEGACY, 'Rv', env).Rv('claude[1m]', 0), 1e6);
  assert.equal(load(r.out['chunk-a.js'], 'Rv', env).Rv('claude[1m]', 0), 12345);
});

test('context-limit, 2.1.302 split: the entry and the body each get the short-circuit', async () => {
  const r = await apply('context-limit', { 'chunk-a.js': CTX_SPLIT });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.values.legacyResolver, 'Lb');
  assert.equal(r.values.contextArg, undefined, 'the body takes (model) alone');
  assert.equal(r.values.splitBody, 'Lb');
  assert.deepEqual(r.ids, ['legacy-resolver', 'resolver-guard', 'context-arg', 'split-body', 'split-entry']);
  assert.deepEqual(shortCircuited(r.out['chunk-a.js']), ['Lb', 'Rv']);
  assert.equal(r.out['chunk-a.js'], swap(CTX_SPLIT,
    ['function Rv(e,o){', `function Rv(e,o){${SHORT_CIRCUIT}`],
    ['function Lb(e){', `function Lb(e){${SHORT_CIRCUIT}`]));

  // Callers reach the body only through the entry, which answers [1m] itself:
  // patching the body alone would leave this at 1e6.
  const env = { CLAUDE_CODE_CONTEXT_LIMIT: '12345' };
  assert.equal(load(r.out['chunk-a.js'], 'Rv,Lb', env).Rv('claude[1m]', 'clamp'), 12345);
  assert.equal(load(r.out['chunk-a.js'], 'Rv,Lb', env).Lb('claude'), 12345);
  assert.equal(load(CTX_SPLIT, 'Rv,Lb', env).Rv('claude[1m]', 'clamp'), 1e6, 'unpatched, for contrast');
});

test('context-limit, 2.1.332+: only the resolver behind the helper is patched', async () => {
  const r = await apply('context-limit', { 'chunk-a.js': CTX_GATED });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.values, { overrideReader: 'kv', resolver: 'XU' });
  assert.equal(r.values.legacyResolver, undefined, 'no function returns the literal 1e6 here');
  assert.deepEqual(r.ids, ['override-reader', 'resolver-entry']);
  assert.deepEqual(shortCircuited(r.out['chunk-a.js']), ['XU']);
  assert.equal(r.out['chunk-a.js'], swap(CTX_GATED, [XU, XU.replace('{let _', `{${SHORT_CIRCUIT}let _`)]));

  // The helper, its other caller and the lookalike are byte for byte as shipped.
  for (const [name, text] of [['kv', KV], ['Htl', HTL], ['Sv', SV]]) {
    assert.equal(fnText(r.out['chunk-a.js'], name), text, `${name} is untouched`);
  }

  // The limit answers for a model nothing else would have lifted it for, with
  // DISABLE_COMPACT unset: the helper alone would have said undefined.
  const env = { CLAUDE_CODE_CONTEXT_LIMIT: '12345' };
  assert.equal(load(CTX_GATED, 'XU', env).XU('claude', 0, 0), 200000);
  assert.equal(load(r.out['chunk-a.js'], 'XU', env).XU('claude', 0, 0), 12345);
});

test('context-limit, 2.1.332+: with the resolver gone the helper\'s other caller is not edited in its place', async () => {
  // Htl also calls kv(). Without a resolver opening on the helper's answer, the
  // patch has to say so rather than rewrite the auto-compact check.
  const r = await apply('context-limit', { 'chunk-a.js': CTX_GATED.replace(XU, '') });
  assert.equal(r.ok, false);
  assert.equal(r.missing, 'resolver-entry');
});

test('context-limit, 2.1.332+: a zero-argument function that does not also read DISABLE_COMPACT is not the helper', async () => {
  const noGate = CTX_GATED.replace('Ie(process.env.DISABLE_COMPACT)', 'Ie(process.env.OTHER)');
  const r = await apply('context-limit', { 'chunk-a.js': noGate });
  assert.equal(r.ok, false);
  assert.equal(r.missing, 'override-reader');
});

// ── disable-collapse-read-search ───────────────────────────────────────

// `find`: the grouping pass's admit function (two parameters, names
// grouped_tool_use, toolUseIds, readPaths), and below it `if(!n)return null`.
const ADMIT = 'function Xe(e,t){let n=null;'
  + 'if(e.type==="assistant"){let M=e.message.content[0],_=LWo(M,t);if(_&&M?.type==="tool_use")n={name:M.name,..._}}'
  + 'else if(e.type==="grouped_tool_use"){let M=e.messages[0]?.message.content[0],_=LWo(M,t);if(_&&M?.type==="tool_use")n={name:e.toolName,..._}}'
  + 'if(!n)return null;return{...n,toolUseIds:X(e),readPaths:null,isAbsorbedSilently:n.isAbsorbedSilently}}';

// The settle scanner, in its own chunk as in 2.1.337: both `classify(...)
// .isCollapsible` tests, the single call and the parallel group.
const SETTLE = 'function Dy(a,u,m){for(let h=a.length-1;h>=0;h--){let b=a[h];'
  + 'if(b?.type==="assistant"){let E=b.message.content[0];'
  + 'if(E?.type==="thinking"||E?.type==="redacted_thinking"){if(Ixn(b))return h;continue}'
  + 'if(E?.type==="tool_use"){if(SCe(E.name,E.input,u).isCollapsible)continue;if(m.has(E.id))continue}return h}'
  + 'if(b?.type==="system"||b?.type==="recap_fold")continue;'
  + 'if(b?.type==="grouped_tool_use"){let E=b.messages[0]?.message.content[0]?.input;if(SCe(b.toolName,E,u).isCollapsible)continue}'
  + 'return h}return-1}';

// The classifier, (name, input, tools). Only the task-tool branch differs.
const classifier = (branch) => 'function SCe(e,t,n){'
  + 'if(Ak(e))return{isCollapsible:!0,isREPL:!0,isAbsorbedSilently:!0};'
  + `${branch}`
  + 'let o=Bqe(n,e);if(!o?.isSearchOrReadCommand)return{isCollapsible:!1};'
  + 'return{isCollapsible:!0,...o.isSearchOrReadCommand(t)}}';
const RETURN_TASK = 'return{isCollapsible:!0,isAbsorbedSilently:!0,popsOutOnError:TCt.includes(e)};';

// Up to 2.1.328: the ToolSearch test sits in the classifier, behind the
// fullscreen condition.
const CLASSIFY_OLD = classifier(`if(gm()&&e===Tr||TCt.includes(e))${RETURN_TASK}`);

// 2.1.332+: the test moved into a helper, which the renderer calls as well.
const HELPER = 'function DWo(e){return gm()&&e===Tr||TCt.includes(e)}';
const RENDERER = 'function Rnd(e){if(DWo(e.name))return null;return e}';
const CLASSIFY_NEW = classifier(`if(DWo(e))${RETURN_TASK}`);

const COLLAPSE_SETTLE = (v) => `((__ccppK)=>__ccppK.isAbsorbedSilently===!0&&__ccppK.isREPL!==!0)(${v})`;
const ADMIT_GUARD = [
  'if(!n)return null',
  'if(!n||n.isAbsorbedSilently!==!0||n.isREPL===!0)return null',
];
const SETTLE_REWRITE = [
  ['SCe(E.name,E.input,u).isCollapsible', COLLAPSE_SETTLE('SCe(E.name,E.input,u)')],
  ['SCe(b.toolName,E,u).isCollapsible', COLLAPSE_SETTLE('SCe(b.toolName,E,u)')],
];

test('disable-collapse-read-search, up to 2.1.328: the fullscreen condition is dropped from the classifier\'s own test', async () => {
  const chunkA = `${ADMIT}${CLASSIFY_OLD}`;
  const r = await apply('disable-collapse-read-search', { 'chunk-a.js': chunkA, 'chunk-b.js': SETTLE });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.values.taskToolFn, undefined, 'there is no helper to find');
  assert.ok(r.ids.includes('toolsearch-inline'));
  assert.ok(!r.ids.includes('toolsearch-call') && !r.ids.includes('task-tool-helper'));
  assert.equal(r.out['chunk-a.js'], swap(chunkA, ADMIT_GUARD,
    ['if(gm()&&e===Tr||TCt.includes(e))', 'if(e===Tr||TCt.includes(e))']));
  assert.equal(r.out['chunk-b.js'], swap(SETTLE, ...SETTLE_REWRITE));
});

test('disable-collapse-read-search, 2.1.332+: the classifier\'s call to the helper is widened and the helper is left as shipped', async () => {
  const chunkA = `${RENDERER}${HELPER}${ADMIT}${CLASSIFY_NEW}`;
  const r = await apply('disable-collapse-read-search', { 'chunk-a.js': chunkA, 'chunk-b.js': SETTLE });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.equal(r.values.taskToolFn, 'DWo');
  assert.equal(r.values.toolSearchName, 'Tr');
  assert.ok(r.ids.includes('task-tool-helper') && r.ids.includes('toolsearch-call'));
  assert.ok(!r.ids.includes('toolsearch-inline'), 'the inline stage does not run');

  assert.equal(r.out['chunk-a.js'], swap(chunkA, ADMIT_GUARD,
    [`if(DWo(e))${RETURN_TASK}`, `if(e===Tr||DWo(e))${RETURN_TASK}`]));
  assert.equal(r.out['chunk-b.js'], swap(SETTLE, ...SETTLE_REWRITE));

  // The helper keeps its fullscreen condition, and so does the renderer's call
  // to it: only the classifier is widened.
  assert.equal(fnText(r.out['chunk-a.js'], 'DWo'), HELPER);
  assert.equal(fnText(r.out['chunk-a.js'], 'Rnd'), RENDERER);
});

test('disable-collapse-read-search, 2.1.332+: a helper of another shape is not taken for it', async () => {
  // `.has` instead of `.includes`: the helper site finds nothing, so the
  // inline stage is the one asked for, and the classifier has no inline test.
  const chunkA = `${HELPER.replace('.includes(e)', '.has(e)')}${ADMIT}${CLASSIFY_NEW}`;
  const r = await apply('disable-collapse-read-search', { 'chunk-a.js': chunkA, 'chunk-b.js': SETTLE });
  assert.equal(r.ok, false);
  assert.equal(r.missing, 'toolsearch-inline');
});

// ── limit-cards ────────────────────────────────────────────────────────

// The usage reader lives in another chunk; the status fetch imports it under a
// local name. `opts` is the second argument of the call to it.
const statusFetch = (opts) => 'async function oPr(e,{read:r="at_wall",surface:a}={}){try{if(!hf())return{kind:"no_profile_scope"};'
  + `let o=await i0(e,${opts});if(!zZe(o))return{kind:"failed"};return{kind:"answered",status:o?.cedar_ember}}`
  + 'catch(o){if(t(`[cedar-ember] status fetch failed: ${L(o).message}`,{level:"warn"}),Bco(o))return{kind:"not_authorized"};return{kind:"failed"}}}';
// Calls the status fetch with {read:…} before it is defined: the first call in
// the chunk that passes `read`, and not the reader.
const CARD_CALLER = 'async function claim(e){return await oPr(e,{read:"cedar_ember"})}';
const cardsReader = (opts) => 'import{t as i0}from"./chunk-usage.js";import{hf,t}from"./chunk-host.js";'
  + `${CARD_CALLER}${statusFetch(opts)}`;

// /limit-reset, its alias, and the 24-entry command list that holds the alias.
const NAMES = Array.from({ length: 24 }, (_, i) => `c${i}`);
const LIST = `var cmds=[${[...NAMES.slice(0, 10), 'J9n', ...NAMES.slice(10)].join(',')}];`;
const DECLARATION = 'var ETs={type:"local-jsx",name:gte,get description(){return C1e()?"Use an available limit reset and keep working":"Reset your 5-hour limit now"},'
  + 'isEnabled:()=>Ot()&&(SZe()||C1e()),isHidden:!0},J9n=ETs;';
const AFTER = `var RTs={type:"prompt",name:"statusline"};${LIST}`;
const COMMANDS = DECLARATION + AFTER;
const USAGE = 'async function t(){return{}}export{t};';

const OBJECT_LITERAL = '{read:r}';                              // up to 2.1.328
const TERNARY = 'r==="at_wall"?{read:r,surface:a}:{read:r}';     // 2.1.332

for (const [label, opts] of [['an object literal (up to 2.1.328)', OBJECT_LITERAL], ['a ternary (2.1.332)', TERNARY]]) {
  test(`limit-cards: the reader call is found with its options as ${label}`, async () => {
    const r = await apply('limit-cards', {
      'chunk-a.js': cardsReader(opts), 'chunk-b.js': COMMANDS, 'chunk-usage.js': USAGE,
    });
    assert.equal(r.ok, true);
    assert.deepEqual(r.problems, []);
    // i0, the reader: not oPr, whose caller passes {read:…} first in the chunk.
    assert.equal(r.values.localReader, 'i0');
    assert.equal(r.values.usagePath, './chunk-usage.js');
    assert.equal(r.values.usageExport, 't', 'the name the reader\'s chunk exports, behind the import\'s alias');
    assert.equal(r.values.cmdVar, 'ETs');
    assert.equal(r.values.cmdAlias, 'J9n');
    assert.deepEqual(r.rewritten, ['chunk-b.js'], 'the status fetch\'s chunk is read, not written');

    // The command is declared right after /limit-reset's own declaration and
    // listed right after its alias; everything else is as it was.
    const out = r.out['chunk-b.js'];
    assert.ok(out.startsWith(DECLARATION), 'the declaration is untouched, the command follows it');
    assert.ok(out.endsWith(swap(AFTER, [',J9n,c10', ',J9n,__ccppLimitCardsCmd,c10'])));
    const declared = out.slice(DECLARATION.length, out.length - AFTER.length - ',__ccppLimitCardsCmd'.length);
    assert.ok(declared.includes('var __ccppLimitCardsCmd={'));
    assert.ok(declared.includes('load:()=>import("./chunk-usage.js")'), 'the command loads the reader\'s chunk');
    assert.ok(declared.includes('__ccppLimitCards(__ccppMod.t,'), 'and calls the export under its own name');
  });
}

test('limit-cards: both shapes of the reader call produce the same command', async () => {
  const run = (opts) => apply('limit-cards', { 'chunk-a.js': cardsReader(opts), 'chunk-b.js': COMMANDS, 'chunk-usage.js': USAGE });
  const [literal, ternary] = [await run(OBJECT_LITERAL), await run(TERNARY)];
  assert.deepEqual([literal.ok, ternary.ok], [true, true]);
  assert.ok(literal.out['chunk-b.js']);
  assert.equal(ternary.out['chunk-b.js'], literal.out['chunk-b.js']);
});

test('limit-cards: options that never carry read leave the reader call unfound', async () => {
  // `read` is in the status fetch's parameters and in its caller, but in no
  // call to the reader. Without that the patch must fail, not guess.
  const r = await apply('limit-cards', {
    'chunk-a.js': cardsReader('{surface:a}'), 'chunk-b.js': COMMANDS, 'chunk-usage.js': USAGE,
  });
  assert.equal(r.ok, false);
  assert.equal(r.missing, 'reader-call');
});
