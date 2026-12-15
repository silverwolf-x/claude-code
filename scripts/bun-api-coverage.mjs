import { readFile } from 'node:fs/promises';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import { buildPolyfillModule } from './esm-chunk-patch.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ──────────────────────────────────────────────
//  Bun API coverage
//
//  templates/bun-polyfill.js is written by hand, so its contents track what
//  we happened to notice breaking. Nothing checks it against what the bundle
//  actually calls, and a missing global does not fail the build — it throws
//  at runtime, on whichever feature path first reaches it.
//
//  So read both sides instead of maintaining the list by memory: collect
//  every Bun.* the extracted chunks touch, collect what the polyfill defines,
//  and report the difference. Both sides are read from the AST — Bun is a
//  global, so `Bun.x` survives minification as a member expression, but a
//  substring scan also matches it inside strings, comments and longer
//  member chains, and misses shorthand properties on the polyfill side.
//
//  Compressed assets get the same treatment (see collectCompressedAssets):
//  since 2.1.251 embedded text ships zstd-framed, and the loader sniffs the
//  magic rather than the extension, so the only way to know what needs
//  Bun.zstdDecompress* is to look at the bytes.
// ──────────────────────────────────────────────

// Members left out on purpose, so the report keeps pointing at real gaps.
// These need something JS cannot reach; every call site degrades without
// them, unlike Bun.ant.CellSegmenter, which is pure computation and throws.
const DELIBERATE_GAPS = {
  ant: new Set([
    'getPeerUid',           // SO_PEERCRED / LOCAL_PEERCRED
    'getPeerPid',           // as above
    'memoryPressureLevel',  // macOS memory-pressure source
    'waitForUrlEvent',      // native URL-scheme event pump
    // Windows-native; the sites the scanner reads as unguarded degrade anyway:
    'windowsFsAt',          // close() runs only after an open() made inside try
    'windowsPolicyValue',   // registry policy read; both callers catch
    'windowsProcessList',   // Toolhelp walk; behind typeof, or in Pan(), whose caller catches
  ]),
  unsafe: new Set([
    'setJITPolicy',         // Bun JIT tuning; no Node equivalent
  ]),
};

function isDeliberate(api, member) {
  return DELIBERATE_GAPS[api]?.has(member) === true;
}

// zstd frame magic — what the bundle's own loader checks for.
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

export function isZstdFramed(buf) {
  return buf.length >= 4 && ZSTD_MAGIC.every((b, i) => buf[i] === b);
}

// ──────────────────────────────────────────────
//  What the bundle calls
// ──────────────────────────────────────────────

function walk(node, visit) {
  visit(node);
  for (const key of Object.keys(node)) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) if (item && typeof item.type === 'string') walk(item, visit);
    } else if (child && typeof child.type === 'string') {
      walk(child, visit);
    }
  }
}

// Bun.x / Bun.x.y / Bun["x"] — the object has to be the global itself, which
// keeps `foo.Bun.bar` and the string "Bun.spawn" out of the results.
//
// Also records whether the call site can survive the API being absent. An
// unguarded call throws where it stands; one behind `typeof`, `?.` or a
// try/catch degrades instead, which is the difference between a missing
// polyfill entry that breaks startup and one that quietly disables a
// feature. Bun.ant is only ever reached through such guards, for instance,
// while Bun.TOML.parse is not.
const isBunTypeof = (n) => n?.type === 'UnaryExpression' && n.operator === 'typeof' &&
  n.argument?.type === 'Identifier' && n.argument.name === 'Bun';
const testsTypeofBun = (n) => n?.type === 'BinaryExpression' && (isBunTypeof(n.left) || isBunTypeof(n.right));
const isBunRead = (n) => n?.type === 'MemberExpression' &&
  n.object?.type === 'Identifier' && n.object.name === 'Bun';

export function collectBunApis(code, sourceType = 'module') {
  const found = new Map();   // name → { guarded }
  if (!code.includes('Bun')) return found;
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType });

  const propName = (node) => (node.computed
    ? (node.property?.type === 'Literal' ? node.property.value : null)
    : node.property?.name);

  (function visit(node, guarded) {
    if (node.type === 'MemberExpression' &&
        node.object?.type === 'Identifier' && node.object.name === 'Bun') {
      const name = propName(node);
      if (typeof name === 'string') {
        const safe = guarded || node.optional === true;
        const prev = found.get(name);
        // One unguarded site is enough to make the API load-bearing.
        found.set(name, {
          guarded: prev ? prev.guarded && safe : safe,
          members: prev?.members ?? new Map(),   // member → guarded
        });
      }
    }
    // Bun.X.Y — a namespace being polyfilled says nothing about the method
    // actually called on it. Bun.hash existed while Bun.hash.xxHash64 did
    // not, and only the second-level name shows that.
    if (node.type === 'MemberExpression' &&
        node.object?.type === 'MemberExpression' &&
        node.object.object?.type === 'Identifier' &&
        node.object.object.name === 'Bun') {
      const ns = propName(node.object);
      const member = propName(node);
      if (typeof ns === 'string' && typeof member === 'string') {
        const entry = found.get(ns) ?? { guarded: true, members: new Map() };
        const safe = guarded || node.optional === true || node.object.optional === true;
        entry.members.set(member, (entry.members.get(member) ?? true) && safe);
        found.set(ns, entry);
      }
    }
    for (const key of Object.keys(node)) {
      const child = node[key];
      let g = guarded;
      // typeof Bun>"u"?void 0:Bun.X — a read the caller then checks for undefined.
      if (node.type === 'ConditionalExpression' && key !== 'test' &&
          testsTypeofBun(node.test) && isBunRead(child)) g = true;
      if (node.type === 'TryStatement' && key === 'block') g = true;
      if (node.type === 'ChainExpression') g = true;
      if (node.type === 'UnaryExpression' && node.operator === 'typeof') g = true;
      if (Array.isArray(child)) {
        for (const item of child) if (item && typeof item.type === 'string') visit(item, g);
      } else if (child && typeof child.type === 'string') {
        visit(child, g);
      }
    }
  })(ast, false);

  return found;
}

// ──────────────────────────────────────────────
//  What the polyfill defines
//
//  Reads the object assigned to globalThis.Bun, plus any later
//  `Bun.foo = ...` patches, so shorthand and getters are counted too.
// ──────────────────────────────────────────────

export function collectPolyfillApis(polyfillSource) {
  const defined = new Set();
  const ast = acorn.parse(polyfillSource, { ecmaVersion: 'latest', sourceType: 'script' });
  walk(ast, (node) => {
    if (node.type !== 'AssignmentExpression' || node.left?.type !== 'MemberExpression') return;
    const target = node.left;
    // globalThis.Bun = { … }
    if (target.property?.name === 'Bun' && node.right?.type === 'ObjectExpression') {
      for (const prop of node.right.properties) {
        const key = prop.key;
        if (!key) continue;
        defined.add(key.name ?? key.value);
      }
      return;
    }
    // Bun.foo = …
    if (target.object?.type === 'Identifier' && target.object.name === 'Bun') {
      const name = target.computed
        ? (target.property?.type === 'Literal' ? target.property.value : null)
        : target.property?.name;
      if (typeof name === 'string') defined.add(name);
    }
  });
  return defined;
}

// ──────────────────────────────────────────────
//  Scanning a tree
// ──────────────────────────────────────────────

export async function scanBunApis(extractDir, files) {
  const used = new Map();   // api → { files, guarded, members }
  for (const rel of files) {
    const code = await readFile(join(extractDir, rel), 'utf8');
    let apis;
    try {
      apis = collectBunApis(code, rel.endsWith('.cjs') ? 'script' : 'module');
    } catch (e) {
      throw new Error(`bun-api-coverage: cannot parse ${rel}: ${e.message}`);
    }
    for (const [api, info] of apis) {
      const prev = used.get(api);
      if (prev) {
        prev.files.push(rel);
        prev.guarded = prev.guarded && info.guarded;
        for (const [m, g] of info.members) prev.members.set(m, (prev.members.get(m) ?? true) && g);
      } else {
        used.set(api, { files: [rel], guarded: info.guarded, members: new Map(info.members) });
      }
    }
  }

  const polyfill = readFileSync(join(__dirname, '..', 'templates', 'bun-polyfill.js'), 'utf8');
  const defined = collectPolyfillApis(polyfill);
  const missing = [...used.keys()].filter((api) => !defined.has(api)).sort();
  // Unguarded and unpolyfilled: throws as soon as that code path runs.
  const fatal = missing.filter((api) => !used.get(api).guarded);

  // Second-level names need the shim actually loaded — Bun.hash.xxHash64 is
  // attached with Object.assign, which reading the source cannot see.
  const asked = Object.fromEntries([...used]
    .filter(([api, { members }]) => defined.has(api) && members.size > 0)
    .map(([api, { members }]) => [api, [...members.keys()]]));
  const shallow = [];
  for (const [api, members] of Object.entries(probePolyfill(polyfill, asked))) {
    const gaps = members.filter((m) => !isDeliberate(api, m)).sort();
    for (const guarded of [false, true]) {
      const group = gaps.filter((m) => used.get(api).members.get(m) === guarded);
      if (group.length) shallow.push({ api, members: group, guarded });
    }
  }

  return { used, defined, missing, fatal, shallow };
}

// Which of the asked members the loaded polyfill leaves undefined, per API.
// The shim is loaded as it ships, bun-polyfill.mjs, in a child process: it
// installs module hooks and patches ws, which do not belong in the build.
// Some entries are lazy getters that pull in a build-time bundle sitting
// beside the shipped polyfill, not in the temp dir; those namespaces cannot
// be probed here and are left out, since the entry itself is present.
function probePolyfill(source, asked) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-coverage-'));
  try {
    const polyfill = join(dir, 'bun-polyfill.mjs');
    writeFileSync(polyfill, buildPolyfillModule(source));
    const probe = `await import(${JSON.stringify(pathToFileURL(polyfill).href)});
const out = {};
for (const [api, members] of Object.entries(${JSON.stringify(asked)})) {
  let ns;
  try { ns = Bun[api]; } catch { continue; }
  out[api] = members.filter((m) => ns?.[m] === undefined);
}
process.stdout.write(JSON.stringify(out), () => process.exit(0));`;
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe],
      { encoding: 'utf8', timeout: 60_000 }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Gaps that throw where they stand: an API or member the polyfill lacks,
// reached with no guard in front of it.
export function unguardedGaps({ fatal, shallow }) {
  return [
    ...fatal.map((api) => `Bun.${api}`),
    ...shallow.filter((s) => !s.guarded).flatMap((s) => s.members.map((m) => `Bun.${s.api}.${m}`)),
  ];
}

// Which extracted assets arrive zstd-framed. The loader sniffs the magic
// rather than trusting the name, so ".md" and ".md.zst" can both be framed.
export async function collectCompressedAssets(extractDir, names) {
  const compressed = [];
  for (const name of names) {
    try {
      const buf = await readFile(join(extractDir, name));
      if (isZstdFramed(buf)) compressed.push(name);
    } catch {}
  }
  return compressed;
}

export function formatCoverageReport({ used, missing, fatal, shallow = [] }, compressed = []) {
  const lines = [`  Bun APIs called: ${used.size}, polyfilled: ${used.size - missing.length}`];
  for (const api of missing) {
    const { files, guarded, members } = used.get(api);
    const detail = members.size ? ` {${[...members.keys()].sort().join(', ')}}` : '';
    lines.push(`  [${guarded ? '--' : '!!'}] Bun.${api}${detail} — ${files.length} file(s), ` +
      `e.g. ${files[0]}${guarded ? '  (guarded, degrades)' : '  (unguarded)'}`);
  }
  for (const { api, members, guarded } of shallow) {
    lines.push(`  [${guarded ? '--' : '!!'}] Bun.${api} is polyfilled but ` +
      `${members.map((m) => `.${m}`).join(', ')} ${members.length > 1 ? 'are' : 'is'} missing`);
  }
  if (fatal.length > 0) {
    lines.push(`  Unpolyfilled and unguarded: ${fatal.join(', ')}`);
  }
  if (compressed.length > 0) {
    lines.push(`  zstd-framed assets: ${compressed.length}`);
  }
  return lines.join('\n');
}
