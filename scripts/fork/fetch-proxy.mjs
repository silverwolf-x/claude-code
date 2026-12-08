import { dirname, join } from 'node:path';
import * as acorn from 'acorn';

// ──────────────────────────────────────────────
//  F3: settings proxy for fetch
//
//  Claude Code hands its per-request proxy to Bun's fetch as an option
//  (`fetch(url, { ...getProxyFetchOptions({ url }) })`), which Node's fetch
//  ignores. templates/fork-fetch-proxy.mjs wraps globalThis.fetch at startup
//  and turns the option into an undici dispatcher; nothing in the bundle is
//  rewritten.
//
//  What this pass does is keep that shim honest. The shim is written for the
//  shape `getProxyFetchOptions` has today, `{ proxy: url | { url, headers } }`.
//  If a release moves to something else (a dispatcher of its own, a renamed
//  export), the shim would sit unused, or double up, and nothing would say so.
//  The pass throws in that case instead: the pass and its shim are skipped
//  with a warning, or the build fails under FORK_PATCHES_STRICT=1 (see
//  scripts/fork-patches.mjs).
//
//  The export is `Jd as getProxyFetchOptions` in one chunk and the function is
//  defined in another, under a minified name that changes each release, so the
//  pass follows the export and import declarations to the top-level function
//  declaration and reads its AST. Minified names repeat in nested scopes;
//  only module-level declarations count.
// ──────────────────────────────────────────────

const EXPORT_NAME = 'getProxyFetchOptions';
const MAX_HOPS = 8;

const posix = (rel) => rel.replaceAll('\\', '/');
const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
const nameOf = (node) => node.name ?? node.value; // an Identifier, or a string-literal export name

// exported name -> { local } for this module's own binding,
//                  { from, imported } for `export {…} from`.
function exportsOf(ast) {
  const found = new Map();
  for (const node of ast.body) {
    if (node.type !== 'ExportNamedDeclaration') continue;
    if (node.declaration?.type === 'FunctionDeclaration') found.set(node.declaration.id.name, { local: node.declaration.id.name });
    for (const spec of node.specifiers) {
      found.set(nameOf(spec.exported), node.source
        ? { from: node.source.value, imported: nameOf(spec.local) }
        : { local: nameOf(spec.local) });
    }
  }
  return found;
}

// local name -> { from, imported }
function importsOf(ast) {
  const found = new Map();
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') continue;
    for (const spec of node.specifiers) {
      found.set(spec.local.name, { from: node.source.value, imported: spec.type === 'ImportSpecifier' ? nameOf(spec.imported) : 'default' });
    }
  }
  return found;
}

// Module-level function declarations, `export function` included.
function functionsOf(ast) {
  const found = new Map();
  for (const node of ast.body) {
    const fn = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
    if (fn?.type === 'FunctionDeclaration') found.set(fn.id.name, fn);
  }
  return found;
}

function* walk(node) {
  if (!node || typeof node.type !== 'string') return;
  yield node;
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) yield* walk(child);
    else if (value && typeof value.type === 'string') yield* walk(value);
  }
}

const keyName = (property) => property.key.name ?? property.key.value;

// The function's object literals must still carry `proxy` with a `url` and
// `headers` inside it, the shape the shim reads.
function checkProxyShape(fn, where) {
  const proxies = [...walk(fn.body)].filter((n) => n.type === 'Property' && !n.computed && keyName(n) === 'proxy');
  if (proxies.length === 0) {
    throw new Error(`F3: ${EXPORT_NAME} (${fn.id.name} in ${where}) no longer returns a "proxy" option; the fetch shim would never apply. Review templates/fork-fetch-proxy.mjs against the new shape.`);
  }
  const keys = new Set(proxies.flatMap((p) => [...walk(p.value)].filter((n) => n.type === 'Property' && !n.computed).map(keyName)));
  for (const need of ['url', 'headers']) {
    if (!keys.has(need)) {
      throw new Error(`F3: the "proxy" option of ${EXPORT_NAME} (${fn.id.name} in ${where}) has no "${need}" key any more; the fetch shim reads { url, headers }. Review templates/fork-fetch-proxy.mjs.`);
    }
  }
}

// Cheap text filter before parsing: only a module that seems to export it.
const EXPORT_LIST = new RegExp(String.raw`export\s*\{[^}]*\b${EXPORT_NAME}\b[^}]*\}|export\s+function\s+${EXPORT_NAME}\b`);

export const fetchProxy = {
  id: 'F3',
  title: 'Settings proxy for fetch',
  runtime: 'fork-fetch-proxy.mjs',

  async run(ctx) {
    const byPath = new Map(ctx.files.map((rel) => [posix(rel), rel]));
    const codes = new Map();
    for (const rel of ctx.files) codes.set(posix(rel), await ctx.read(rel));

    const holders = [...codes].filter(([, code]) => code.includes(EXPORT_NAME));
    let file, ast;
    for (const [path, code] of holders) {
      if (!EXPORT_LIST.test(code)) continue;
      const parsed = parse(code);
      if (exportsOf(parsed).has(EXPORT_NAME)) { file = path; ast = parsed; break; }
    }
    if (!file) {
      throw new Error(`F3: no module exports ${EXPORT_NAME} any more (${holders.length} mention it). The bundle changed how it builds fetch proxy options; review templates/fork-fetch-proxy.mjs.`);
    }

    // Export -> local binding -> top-level function declaration, across chunks.
    let name = EXPORT_NAME;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const entry = exportsOf(ast).get(name);
      if (!entry) throw new Error(`F3: ${file} does not export ${name}`);
      let next = entry; // { from, imported } when the name lives in another module
      if (!entry.from) {
        const fn = functionsOf(ast).get(entry.local);
        if (fn) {
          checkProxyShape(fn, file);
          const consumers = holders.length - 1;
          return `${EXPORT_NAME} = ${entry.local}() in ${file} returns { proxy: url | { url, headers } }; referenced by ${consumers} other module${consumers === 1 ? '' : 's'}`;
        }
        next = importsOf(ast).get(entry.local);
        if (!next) throw new Error(`F3: ${entry.local} (${EXPORT_NAME} in ${file}) is neither a function declaration nor an import`);
      }
      const target = posix(join(dirname(file), next.from));
      if (!byPath.has(target)) throw new Error(`F3: ${file} imports ${next.from}, which is not in the tree`);
      file = target;
      ast = parse(codes.get(target));
      name = next.imported;
    }
    throw new Error(`F3: gave up following ${EXPORT_NAME} after ${MAX_HOPS} re-exports`);
  },
};
