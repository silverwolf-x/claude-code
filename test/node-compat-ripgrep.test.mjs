import { test } from 'node:test';
import assert from 'node:assert/strict';
import { astPatch, findSites } from '../scripts/node-compat-patch.mjs';
import { mayContainPatchSite } from '../scripts/patch-sites.mjs';

// ──────────────────────────────────────────────
//  P12: the ripgrep resolver asks for the bundled vendor/ripgrep first.
//
//  Fixtures are the resolver as published, minified, in four win32 builds.
//  Up to 2.1.303 the final PATH lookup went through Bun.which, which the
//  polyfill answers with vendor/ripgrep; from 2.1.332 Windows looks a bare
//  name up itself, and the bundled rg went unused.
// ──────────────────────────────────────────────

const SHAPES = {
  '2.1.241': {
    src: 'function RUv(){if(Wp(V.USE_BUILTIN_RIPGREP)){let{cmd:r}=khi("rg",[]);if(r!=="rg")return{mode:"system",command:r,args:[]}}if(T0()){let r={mode:"embedded",command:process.execPath,args:["--no-config"],argv0:"rg"};if(Hbe(process.execPath))return r;let{cmd:n}=khi("rg",[]);if(n!=="rg")return{mode:"system",command:n,args:[]};return r}let{cmd:t}=khi("rg",[]);return{mode:"system",command:t,args:[]}}',
    fn: 'RUv', env: 'V', falsy: 'Wp', lookup: 'khi', standalone: 'T0', isFile: 'Hbe', resolve: null,
  },
  '2.1.280': {
    src: 'function HQ(){if(ko(a.USE_BUILTIN_RIPGREP)){let{cmd:n}=_m("rg",[]);if(n!=="rg")return{mode:"system",command:n,args:[]}}if(su()){let n={mode:"embedded",command:process.execPath,args:["--no-config"],argv0:"rg"};if(JN(process.execPath))return n;let{cmd:s}=_m("rg",[]);if(s!=="rg")return{mode:"system",command:s,args:[]};return n}let{cmd:r}=_m("rg",[]);return{mode:"system",command:r,args:[]}}',
    fn: 'HQ', env: 'a', falsy: 'ko', lookup: '_m', standalone: 'su', isFile: 'JN', resolve: null,
  },
  '2.1.303': {
    src: 'function Gse(){if(ws(a.USE_BUILTIN_RIPGREP)){let{cmd:r}=I0("rg",[]);if(r!=="rg")return{mode:"system",command:r,args:[]}}if(Hp()){let r={mode:"embedded",command:process.execPath,args:["--no-config"],argv0:"rg"};if(V2(process.execPath))return r;let{cmd:s}=I0("rg",[]);if(s!=="rg")return{mode:"system",command:s,args:[]};return r}let{cmd:n}=I0("rg",[]);return{mode:"system",command:n,args:[]}}',
    fn: 'Gse', env: 'a', falsy: 'ws', lookup: 'I0', standalone: 'Hp', isFile: 'V2', resolve: null,
  },
  '2.1.337': {
    src: 'function Hqa(){if(Bs(r.USE_BUILTIN_RIPGREP)){let{cmd:o}=n("rg",[]);if(o!=="rg")return{mode:"system",command:o,args:[]}}if(Wy()){let o={mode:"embedded",command:process.execPath,args:["--no-config"],argv0:"rg"};if(U8(process.execPath))return o;let{cmd:s}=n("rg",[]);if(s!=="rg")return{mode:"system",command:s,args:[]};return o}let{cmd:e}=n("rg",[]);return{mode:"system",command:PR(e),args:[]}}',
    fn: 'Hqa', env: 'r', falsy: 'Bs', lookup: 'n', standalone: 'Wy', isFile: 'U8', resolve: 'PR',
  },
};

const patch = (src) => astPatch(src, 'module');

// Run a resolver with Node's view of the world: not a standalone binary, a
// PATH lookup that finds `pathRg` (or nothing), and a given vendor helper.
function run(shape, code, { flag, pathRg = null, vendor }) {
  const g = globalThis;
  const saved = g.__ccVendorRipgrep;
  if (vendor === undefined) delete g.__ccVendorRipgrep; else g.__ccVendorRipgrep = vendor;
  try {
    const stubs = [
      `const ${shape.env}={USE_BUILTIN_RIPGREP:${JSON.stringify(flag)}};`,
      `const ${shape.falsy}=(v)=>v!==undefined&&["0","false","no","off"].includes(String(v).toLowerCase());`,
      `const ${shape.lookup}=(c,a)=>({cmd:${JSON.stringify(pathRg)}??c,args:a});`,
      `const ${shape.standalone}=()=>false;`,
      `const ${shape.isFile}=()=>false;`,
      shape.resolve ? `const ${shape.resolve}=(e)=>e;` : '',
    ].join('');
    return new Function(`${stubs}${code}return ${shape.fn}();`)();
  } finally {
    if (saved === undefined) delete g.__ccVendorRipgrep; else g.__ccVendorRipgrep = saved;
  }
}

const VENDOR = 'C:\\Program Files\\nodejs\\node_modules\\@cometix\\claude-code\\vendor\\ripgrep\\x64-win32\\rg.exe';

for (const [version, shape] of Object.entries(SHAPES)) {
  test(`P12 ${version}: patched once, and the scanner no longer sees a site`, () => {
    const { code, stats } = patch(shape.src);
    assert.equal(stats.p12, 1);
    assert.ok(code.includes('globalThis.__ccVendorRipgrep?.()'));
    assert.equal(mayContainPatchSite(shape.src), true);
    assert.equal(findSites(shape.src, 'module').p12, true);
    assert.equal(findSites(code, 'module').p12, undefined);
    assert.equal(patch(code).stats.p12, 0, 'a second pass must not inject again');
  });

  test(`P12 ${version}: the bundled rg wins when the helper offers one`, () => {
    const { code } = patch(shape.src);
    assert.deepEqual(run(shape, code, { pathRg: 'D:\\tools\\rg.exe', vendor: () => VENDOR }),
      { mode: 'system', command: VENDOR, args: [] });
  });

  test(`P12 ${version}: without a bundled rg the resolver runs as upstream wrote it`, () => {
    const { code } = patch(shape.src);
    for (const opts of [
      { pathRg: 'D:\\tools\\rg.exe', vendor: () => null },
      { pathRg: 'D:\\tools\\rg.exe', vendor: undefined }, // polyfill absent
      { pathRg: null, vendor: () => null },
    ]) {
      assert.deepEqual(run(shape, code, opts), run(shape, shape.src, opts));
    }
  });

  test(`P12 ${version}: USE_BUILTIN_RIPGREP=0 reaches upstream's system branch`, () => {
    const { code } = patch(shape.src);
    // The helper honours the flag (tested with the polyfill), so it yields null.
    const out = run(shape, code, { flag: '0', pathRg: 'D:\\tools\\rg.exe', vendor: () => null });
    assert.deepEqual(out, { mode: 'system', command: 'D:\\tools\\rg.exe', args: [] });
  });
}

test('P12: functions missing either signal are not the resolver', () => {
  for (const src of [
    // the embedded config without the env read
    'function f(){let r={mode:"embedded",command:process.execPath,args:[],argv0:"rg"};return r}',
    // the env read without the embedded config
    'function f(){if(Bs(r.USE_BUILTIN_RIPGREP))return null;return{mode:"system",command:"rg",args:[]}}',
    // argv0 for another binary
    'function f(){if(Bs(r.USE_BUILTIN_RIPGREP))return null;return{argv0:"bfs"}}',
    // takes a parameter
    'function f(x){if(Bs(r.USE_BUILTIN_RIPGREP))return null;return{argv0:"rg"}}',
  ]) {
    const { code, stats } = patch(src);
    assert.equal(stats.p12, 0, src);
    assert.equal(code, src);
  }
});
