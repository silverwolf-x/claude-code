import * as acorn from 'acorn';
import { dirname, join } from 'node:path';

// ──────────────────────────────────────────────
//  F2: Dynamic Workflows on Node, opt-in
//
//  Workflows are gated on the Bun detector (`process.versions?.bun !== void 0`)
//  in four places, so on Node they report "unsupported_runtime" and never
//  show up. Workflow scripts run in `node:vm`, which is not a security
//  boundary, so this fork does not lift the gates by default. Setting
//  CLAUDE_CODE_NODE_UNSAFE_WORKFLOWS=1 does. Without it the gates are
//  byte-for-byte what upstream ships and keep refusing.
//
//  The four sites, each `X()` being a call of the detector's import:
//    admission     if(!X())return"unsupported_runtime"; ...
//    warm-up       if(!X()||...)return!0; ...tengu_workflows_enabled...
//    availability  if(!X()||...)return{available:!1,defaultOn:!1}; ...tengu_workflows_enabled...
//    compile       if(!X())return m("workflow_compile","unsupported_runtime"),{ok:!1,...}
//  and each call becomes `(X()||<opt-in>)`.
//
//  Minified names change every release, so nothing here names `ty`, `i7a` or
//  `vBt`: the sites are recognised by their shape and by string markers, and
//  the callee is followed through its import to the exporting chunk, whose
//  body must be the Bun check itself. Other callers of the detector (the
//  node:vm guard, Code Mode gates) are not touched.
//
//  Cost: O(total module bytes) for the substring prefilter, then O(bytes of
//  the marker-bearing chunks) to parse; memory is those ASTs plus the cache.
//
//  Credit: after y-cruce/claude-code 16c7f9d (E13, patchNodeWorkflow).
// ──────────────────────────────────────────────

export const OPT_IN_ENV = 'CLAUDE_CODE_NODE_UNSAFE_WORKFLOWS';
// Spliced into the gate. `process.versions.bun` is a string on Bun, so the
// opt-in can never change what a real Bun runtime does.
export const OPT_IN = `typeof process.versions.bun!=="string"&&process.env.${OPT_IN_ENV}==="1"`;

const SITES = ['admission', 'warm-up', 'availability', 'compile'];
const FLAG = 'tengu_workflows_enabled';
const FEATURE_ENV = 'CLAUDE_CODE_WORKFLOWS';
const BUN_CHECK = /^process\.versions\??\.bun\s*!==\s*(?:void\s+0|undefined)$/;

const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
const text = (code, node) => code.slice(node.start, node.end);
const nameOf = (node) => node.name ?? node.value;

// `if(!X()||...)return <value>` as the first statement of a function.
// Returns the call of X and the returned expression, or null.
function bunGuard(fn) {
  const guard = fn.body.body[0];
  if (guard?.type !== 'IfStatement' || guard.alternate) return null;
  const branch = guard.consequent.type === 'BlockStatement' && guard.consequent.body.length === 1
    ? guard.consequent.body[0] : guard.consequent;
  if (branch.type !== 'ReturnStatement' || !branch.argument) return null;
  let first = guard.test;
  while (first.type === 'LogicalExpression' && first.operator === '||') first = first.left;
  const call = first.type === 'UnaryExpression' && first.operator === '!' ? first.argument : null;
  if (call?.type !== 'CallExpression' || call.arguments.length !== 0 || call.callee.type !== 'Identifier') return null;
  return { call, returned: branch.argument };
}

// Top-level function declarations, whether or not they carry `export`.
const declaredFunctions = (ast) => ast.body
  .map((node) => (node.type === 'ExportNamedDeclaration' ? node.declaration : node))
  .filter((node) => node?.type === 'FunctionDeclaration');

const returnsFalseFlags = (code, object) => ['available', 'defaultOn'].every((key) =>
  object.properties.some((prop) => prop.key && nameOf(prop.key) === key && ['!1', 'false'].includes(text(code, prop.value))));

// Which of the four gates, if any, is this function? `settings` / `compile`
// say which marker set the file carries, so a lookalike elsewhere is ignored.
function classify(code, fn, { call, returned }, { settings, compile }) {
  const usesFlag = settings && text(code, fn.body).includes(FLAG);
  if (settings && returned.type === 'Literal' && returned.value === 'unsupported_runtime') return 'admission';
  if (usesFlag && ['!0', 'true'].includes(text(code, returned))) return 'warm-up';
  if (usesFlag && returned.type === 'ObjectExpression' && returnsFalseFlags(code, returned)) return 'availability';
  if (compile && returned.type === 'SequenceExpression') {
    const [first] = returned.expressions;
    if (first.type === 'CallExpression' && first.arguments[0]?.value === 'workflow_compile' &&
        first.arguments[1]?.value === 'unsupported_runtime' && returned.expressions.at(-1).type === 'ObjectExpression') {
      return 'compile';
    }
  }
  return null;
}

// Where the callee comes from: an import of another chunk, or a function
// declared in the same chunk. Anything else is not a binding we can verify.
function bindingOf(ast, rel, name, kind, files) {
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') continue;
    const spec = node.specifiers.find((s) => s.local.name === name);
    if (!spec) continue;
    if (spec.type !== 'ImportSpecifier') throw new Error(`F2: ${kind} gate in ${rel} calls ${name}(), a ${spec.type} rather than a named import`);
    const source = String(node.source.value);
    if (!source.startsWith('.')) throw new Error(`F2: ${kind} gate in ${rel} imports ${name} from ${source}, not a sibling chunk`);
    const target = join(dirname(rel), source);
    if (!files.has(target)) throw new Error(`F2: ${kind} gate in ${rel} imports ${name} from ${source}, which is not in the tree`);
    return { rel: target, exported: nameOf(spec.imported) };
  }
  if (declaredFunctions(ast).some((n) => n.id.name === name)) return { rel, local: name };
  throw new Error(`F2: ${kind} gate in ${rel} calls ${name}(), which is neither imported nor declared there`);
}

// The exporting chunk must define the callee as exactly the Bun check.
async function verifyDetector(binding, kind, ctx, parsed) {
  const { rel } = binding;
  if (!parsed.has(rel)) {
    const code = await ctx.read(rel);
    parsed.set(rel, { code, ast: parse(code) });
  }
  const { code, ast } = parsed.get(rel);
  let local = binding.local;
  if (!local) {
    for (const node of ast.body) {
      if (node.type !== 'ExportNamedDeclaration') continue;
      if (node.declaration?.type === 'FunctionDeclaration' && node.declaration.id.name === binding.exported) local = binding.exported;
      if (!node.source) for (const s of node.specifiers) if (nameOf(s.exported) === binding.exported) local = s.local.name;
    }
  }
  const fn = declaredFunctions(ast).find((n) => n.id.name === local);
  const [only, ...extra] = fn?.body.body ?? [];
  if (!only || extra.length || only.type !== 'ReturnStatement' || !only.argument ||
      !BUN_CHECK.test(text(code, only.argument))) {
    throw new Error(`F2: the ${kind} gate calls ${binding.exported ?? binding.local} from ${rel}, which is not the Bun runtime check`);
  }
}

function insertAll(code, edits) {
  let out = '';
  let last = 0;
  for (const { at, text: piece } of [...edits].sort((a, b) => a.at - b.at)) {
    out += code.slice(last, at) + piece;
    last = at;
  }
  return out + code.slice(last);
}

export const workflowsPass = {
  id: 'F2',
  title: 'Workflows on Node (opt-in)',
  async run(ctx) {
    const files = new Set(ctx.files);
    const found = Object.fromEntries(SITES.map((kind) => [kind, []]));
    const parsed = new Map();
    let markers = 0;
    let featureSeen = false;

    for (const rel of ctx.files) {
      const code = await ctx.read(rel);
      if (code.includes(FEATURE_ENV)) featureSeen = true;
      const settings = code.includes(FLAG);
      const compile = code.includes('workflow_compile') && code.includes('unsupported_runtime');
      if (!settings && !compile) continue;
      markers++;
      const ast = parse(code);
      parsed.set(rel, { code, ast });
      for (const fn of declaredFunctions(ast)) {
        const guard = bunGuard(fn);
        const kind = guard && classify(code, fn, guard, { settings, compile });
        if (kind) found[kind].push({ rel, call: guard.call });
      }
    }

    if (!markers) {
      // A version without Workflows has none of these strings. One that still
      // reads the feature's env switch but lost every gate marker has moved.
      if (featureSeen) throw new Error(`F2: ${FEATURE_ENV} is still read but none of the Workflow gate markers (${FLAG}, workflow_compile) are left; the chunk shape has moved`);
      return 'no Dynamic Workflows in this version, nothing to patch';
    }
    const counts = SITES.map((kind) => `${kind} ${found[kind].length}`);
    if (SITES.some((kind) => found[kind].length !== 1)) {
      throw new Error(`F2: the Workflow runtime gates must each appear exactly once (${counts.join(', ')}); the chunk shape has moved`);
    }

    const edits = new Map();
    for (const kind of SITES) {
      const [{ rel, call }] = found[kind];
      const binding = bindingOf(parsed.get(rel).ast, rel, call.callee.name, kind, files);
      await verifyDetector(binding, kind, ctx, parsed);
      if (!edits.has(rel)) edits.set(rel, []);
      edits.get(rel).push({ at: call.start, text: '(' }, { at: call.end, text: `||${OPT_IN})` });
    }

    const patched = new Map();
    for (const [rel, list] of edits) {
      const code = insertAll(parsed.get(rel).code, list);
      parse(code); // a splice that broke the chunk must throw here, not ship
      patched.set(rel, code);
    }
    for (const [rel, code] of patched) ctx.write(rel, code);
    return `${SITES.length} gates (${SITES.join(', ')}) open under ${OPT_IN_ENV}=1`;
  },
};
