import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import * as acorn from 'acorn';
import semver from 'semver';

// ──────────────────────────────────────────────
//  F5: Code Mode on Node, opt-in
//
//  After y-cruce/claude-code 3e3ef73, f7065ea.
//
//  Code Mode (2.1.323+) gives the model one REPL tool that runs scripts in a
//  vm context and calls the other tools from there. Upstream admits it only
//  on the native Bun build: its gate asks whether Bun runs as a standalone
//  executable, and its engine check loads bun:jsc. With
//  CLAUDE_CODE_NODE_UNSAFE_CODE_MODE=1 the sites below accept Node as well;
//  without the variable every one of them answers as before. Upstream's other
//  requirements (CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, the model, the server
//  flag) stay in force.
//
//  Node's vm is not a security boundary. A REPL script can climb out of the
//  context and bypass permission rules and hooks, which is why this is not on
//  by default.
//
//  Sites, each required exactly once in the tree when its marker is present:
//    admission  if(!X())return"runtime"      -> if(!(X()||optIn))return"runtime"
//    engine     if(!B())return"not_bun"      -> if(optIn)return"passed"; before it
//    active     the Code Mode active check   ┐ 2.1.334 swapped a constant for
//    prime      the engine check's prime     ├ a runtime Bun detector at these
//    switch     the /clear switch guard      ┘ three calls; each is wrapped
//
//  Runtime half: templates/fork-repl-transpiler.mjs gives Bun.Transpiler
//  the replMode the REPL tool compiles its scripts with. It parses with acorn,
//  which the shipped package does not depend on, so this pass writes a copy
//  of the build's own acorn next to the entry as fork-acorn.cjs.
// ──────────────────────────────────────────────

export const OPT_IN_ENV = 'CLAUDE_CODE_NODE_UNSAFE_CODE_MODE';
export const CODE_MODE_OPT_IN = `typeof process.versions.bun!=="string"&&process.env.${OPT_IN_ENV}==="1"`;
export const ACORN_MODULE = 'fork-acorn.cjs';

const CODE_MODE_ENV = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE';
const ENGINE_MARKER = '"not_bun"';
// Names that survive minification: a property, an export alias, a message.
const RUNTIME_MARKERS = ['primeReplEngineCheck', 'commandNetworkListsOffered'];
const RUNTIME_SITES = ['active', 'prime', 'switch'];
// The release that replaced the Bun constant with a runtime detector.
const RUNTIME_CHECKS_SINCE = '2.1.334';

const parse = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });

// Every node with its parent, without recursion.
function* descendants(root) {
  const stack = [[root, null]];
  while (stack.length > 0) {
    const [node, parent] = stack.pop();
    yield [node, parent];
    for (const key in node) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (typeof child?.type === 'string') stack.push([child, node]);
      } else if (typeof value?.type === 'string') {
        stack.push([value, node]);
      }
    }
  }
}

const isBareCall = (node) => node?.type === 'CallExpression' && node.arguments.length === 0 && node.callee.type === 'Identifier';

// if(!f())return"literal"
function returnsLiteral(node, value) {
  return node.type === 'IfStatement' && node.alternate === null &&
    node.consequent.type === 'ReturnStatement' &&
    node.consequent.argument?.type === 'Literal' && node.consequent.argument.value === value &&
    node.test.type === 'UnaryExpression' && node.test.operator === '!' && isBareCall(node.test.argument);
}

// The three 2.1.334+ calls of the imported Bun detector. Each is found by
// what its function does with the engine check, not by a minified name:
//   active  if(X){if(!bun()||...)return ...; ...isEngineCheckDone...}
//   prime   if(X){if(bun()&&...){...doesEngineResultHold...engineCheckResult...}}
//   switch  return X&&bun()&&...&&guard()&&..., guard reading commandNetworkListsOffered;
//           bun is the import the active and prime checks call
// Each `if` test may chain more operands; the detector is the leftmost one.
function runtimeCalls(code, ast) {
  const calls = { active: [], prime: [], switch: [] };
  const switchCandidates = [];
  const source = (node) => code.slice(node.start, node.end);
  const imported = new Set(ast.body.filter((node) => node.type === 'ImportDeclaration')
    .flatMap((node) => node.specifiers.filter((s) => s.type === 'ImportSpecifier').map((s) => s.local.name)));
  const functions = ast.body.filter((node) => node.type === 'FunctionDeclaration');
  const networkGuards = new Set(functions.filter((fn) => source(fn).includes('.commandNetworkListsOffered')).map((fn) => fn.id.name));
  const isDetectorCall = (node) => isBareCall(node) && imported.has(node.callee.name);
  const add = (site, call) => {
    if (isDetectorCall(call)) calls[site].push(call);
  };
  // `a op b op c` parses as `(a op b) op c`: the first operand is at the far left.
  const leftmost = (node, operator) => {
    while (node.type === 'LogicalExpression' && node.operator === operator) node = node.left;
    return node;
  };

  for (const fn of functions) {
    const fnSource = source(fn);
    for (const statement of fn.body.body) {
      if (statement.type === 'IfStatement' && statement.consequent.type === 'BlockStatement') {
        for (const inner of statement.consequent.body) {
          if (inner.type !== 'IfStatement') continue;
          const { test } = inner;
          if (test.type !== 'LogicalExpression') continue;
          const first = leftmost(test, test.operator);
          if (test.operator === '||' && first.type === 'UnaryExpression' && first.operator === '!' &&
              inner.consequent.type === 'ReturnStatement' && fnSource.includes('isEngineCheckDone')) {
            add('active', first.argument);
          }
          const innerSource = source(inner);
          if (test.operator === '&&' && innerSource.includes('doesEngineResultHold') && innerSource.includes('engineCheckResult')) {
            add('prime', first);
          }
        }
      }
      if (statement.type !== 'ReturnStatement' || statement.argument === null) continue;
      const operands = [];
      let part = statement.argument;
      while (part.type === 'LogicalExpression' && part.operator === '&&') {
        operands.unshift(part.right);
        part = part.left;
      }
      operands.unshift(part);
      // Every imported bare call ahead of the guard, with or without a
      // leading `X&&`: 2.1.337 reads `he()&&ty()&&...&&guard()` and both are
      // imports. The one that is the detector is settled below.
      const guard = operands.findIndex((operand) => networkGuards.has(operand.callee?.name));
      if (guard > 0) switchCandidates.push(operands.slice(0, guard).filter(isDetectorCall));
    }
  }
  // The detector is the import the active and prime checks call. Without
  // them no switch site is taken, and the pass fails on their counts.
  const detectors = new Set([...calls.active, ...calls.prime].map((call) => call.callee.name));
  for (const candidates of switchCandidates) {
    for (const call of candidates) if (detectors.has(call.callee.name)) calls.switch.push(call);
  }
  const bindings = new Set(Object.values(calls).flat().map((call) => call.callee.name));
  if (bindings.size > 1) {
    throw new Error(`F5: the Code Mode runtime checks call different imports (${[...bindings].join(', ')}), expected one Bun detector`);
  }
  return calls;
}

// Inserts the opt-in into one file. `want` names the sites this file may
// hold; the counts come back for the caller to hold against what the tree
// as a whole must contain.
export function patchCodeModeSource(code, want) {
  const found = { admission: 0, engine: 0, active: 0, prime: 0, switch: 0 };
  const edits = [];
  const wrap = (call) => edits.push({ at: call.start, text: '(' }, { at: call.end, text: `||${CODE_MODE_OPT_IN})` });
  const ast = parse(code);

  for (const [node, parent] of descendants(ast)) {
    if (want.admission && returnsLiteral(node, 'runtime')) {
      wrap(node.test.argument);
      found.admission++;
    }
    if (want.engine && returnsLiteral(node, 'not_bun')) {
      // A statement placed in front of a bare `if` body would change what it guards.
      if (parent.type !== 'BlockStatement') throw new Error('F5: the engine check is not a statement of a block');
      edits.push({ at: node.start, text: `if(${CODE_MODE_OPT_IN})return"passed";` });
      found.engine++;
    }
  }
  if (want.runtime) {
    const calls = runtimeCalls(code, ast);
    for (const site of RUNTIME_SITES) {
      for (const call of calls[site]) wrap(call);
      found[site] = calls[site].length;
    }
  }

  // Back to front, so the offsets still being applied are the ones parsed.
  let out = code;
  for (const { at, text } of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, at) + text + out.slice(at);
  if (edits.length > 0) parse(out);
  return { code: out, found };
}

function summarize(total) {
  return `admission ${total.admission}, engine ${total.engine}, runtime checks ${RUNTIME_SITES.map((s) => total[s]).join('/')} (active/prime/switch)`;
}

// The build's own acorn: one self-contained file, which the shipped package
// has no dependency to provide. require() resolves to it; the dist/ path is
// closed off by acorn's exports map.
async function acornSource() {
  const require = createRequire(import.meta.url);
  const { version } = require('acorn');
  const header = `/*! acorn ${version} | MIT License | Copyright (C) 2012-2022 by various contributors | https://github.com/acornjs/acorn | copied by scripts/fork/code-mode.mjs */\n`;
  return header + await readFile(require.resolve('acorn'), 'utf8');
}

export const codeMode = {
  id: 'F5',
  title: 'Code Mode on Node (opt-in)',
  runtime: 'fork-repl-transpiler.mjs',
  async run(ctx) {
    const required = { admission: 0, engine: 0, active: 0, prime: 0, switch: 0 };
    const total = { admission: 0, engine: 0, active: 0, prime: 0, switch: 0 };
    let codeModePresent = false;
    let runtimeMarkers = RUNTIME_MARKERS.map(() => false);
    const candidates = [];

    for (const rel of ctx.files) {
      const code = await ctx.read(rel);
      const hasEnv = code.includes(CODE_MODE_ENV);
      const hasEngine = code.includes(ENGINE_MARKER);
      const markers = RUNTIME_MARKERS.map((marker) => code.includes(marker));
      codeModePresent ||= hasEnv;
      runtimeMarkers = runtimeMarkers.map((seen, i) => seen || markers[i]);
      const want = {
        admission: hasEnv && code.includes('"runtime"'),
        engine: hasEngine,
        runtime: markers.every(Boolean),
      };
      if (hasEngine) required.engine = 1;
      if (want.admission || want.engine || want.runtime) candidates.push([rel, want]);
    }
    // Both exist in every build that has Code Mode; a renamed marker must not
    // turn into a site nobody asked for.
    if (codeModePresent) required.admission = required.engine = 1;
    // A build with the 2.1.334 detector but without its markers renamed away
    // would otherwise come out with a REPL that never turns on.
    const runtimeChecksExpected = runtimeMarkers.every(Boolean) ||
      (codeModePresent && semver.valid(ctx.version) !== null && semver.gte(ctx.version, RUNTIME_CHECKS_SINCE));
    if (runtimeChecksExpected) for (const site of RUNTIME_SITES) required[site] = 1;

    if (!codeModePresent && !required.engine && !runtimeChecksExpected) return 'no Code Mode in this build, left alone';

    const where = { admission: [], engine: [], active: [], prime: [], switch: [] };
    for (const [rel, want] of candidates) {
      let patched;
      try {
        patched = patchCodeModeSource(await ctx.read(rel), want);
      } catch (error) {
        throw new Error(`${error.message} (in ${rel})`, { cause: error });
      }
      for (const site of Object.keys(total)) {
        total[site] += patched.found[site];
        if (patched.found[site] > 0) where[site].push(rel);
      }
      if (Object.values(patched.found).some(Boolean)) ctx.write(rel, patched.code);
    }
    for (const site of Object.keys(required)) {
      if (total[site] !== required[site]) {
        throw new Error(`F5: expected ${required[site]} Code Mode ${site} site, patched ${total[site]} in ${where[site].join(', ') || 'no file'} (${summarize(total)})`);
      }
    }

    ctx.write(join(dirname(ctx.entryRel), ACORN_MODULE), await acornSource());
    return summarize(total);
  },
};
