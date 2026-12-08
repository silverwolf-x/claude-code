// Bun.Transpiler({ replMode: true }) for Code Mode's REPL tool, on Node.
// Loaded by fork-runtime.mjs right after bun-polyfill.mjs; written into the
// package by scripts/fork/code-mode.mjs, which also ships ./fork-acorn.cjs.
//
// The polyfill's Transpiler ignores replMode, so a REPL script would reach the
// vm context as written: its `const`s die with the call, `await` is a syntax
// error and nothing is returned. This subclass answers replMode with the form
// Bun's transpiler emits, which the REPL tool then checks against the script
// (see "REPL would have run it differently" in the bundle) and runs:
//
//   var x, y;                          top-level bindings hoisted, so the
//   (async () => {                     next call sees them; body in an async
//     x = (40);                        arrow for top-level await
//     this.twice = twice;              a function keeps its place and is
//     function twice(n) { ... }        copied onto the context's global
//     return {                         the last expression statement is the
//       __proto__: null,               result
//       value: (x + 1)
//     };
//   })();
//
// What the bundle accepts is fixed by its own model of Bun's output, so the
// shapes above are not free to change: a `let y;` without initialiser emits
// nothing (the bundle re-initialises it itself), a function declaration is
// preceded by `this.name = name;`, and a `var` below the top level is an
// assignment to a hoisted name.
//
// Not covered: a function declared in a block at the top level (an `if`, a
// `try`). Bun turns it into a `let`; this leaves it be, which runs, but the
// bundle's stricter check of model-written scripts refuses it. Declare such a
// function at the top level of the script, or inside another function.
//
// acorn is read lazily, on the first replMode call: Code Mode is opt-in, so
// ordinary starts never load it.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let acornModule;
const acorn = () => (acornModule ??= require('./fork-acorn.cjs'));

const PARSE = {
  ecmaVersion: 'latest',
  allowAwaitOutsideFunction: true,
  allowReturnOutsideFunction: true,
  allowHashBang: true,
};

// The REPL tool shows `position` ({ line, column, lineText }, column 1-based)
// next to each parse error, the way Bun reports them.
function parseScript(code, sourceType = 'script') {
  try {
    return acorn().parse(code, { ...PARSE, sourceType });
  } catch (error) {
    if (error instanceof SyntaxError && error.loc) {
      error.message = error.message.replace(/ \(\d+:\d+\)$/, '');
      error.position = { line: error.loc.line, column: error.loc.column + 1, lineText: code.split(acorn().lineBreak)[error.loc.line - 1] };
    }
    throw error;
  }
}

// Every node of a tree, without recursion: a long `a + b + c + ...` nests as
// deep as it is long.
function* walk(root) {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    yield node;
    for (const key in node) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (typeof child?.type === 'string') stack.push(child);
      } else if (typeof value?.type === 'string') {
        stack.push(value);
      }
    }
  }
}

function bindingNames(node, out) {
  switch (node?.type) {
    case 'Identifier': out.add(node.name); break;
    case 'ObjectPattern': for (const p of node.properties) bindingNames(p.type === 'RestElement' ? p.argument : p.value, out); break;
    case 'ArrayPattern': for (const e of node.elements) bindingNames(e, out); break;
    case 'AssignmentPattern': bindingNames(node.left, out); break;
    case 'RestElement': bindingNames(node.argument, out); break;
  }
}

const OWN_VAR_SCOPE = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'StaticBlock']);

// A `var` below the top level (in a for, an if, a try) would be the arrow's
// own and die with the call; Bun hoists it, so it becomes an assignment to a
// name declared outside. Returns `node`'s source with those rewritten.
function withNestedVarsHoisted(node, code, names) {
  const text = (n) => code.slice(n.start, n.end);
  const edits = [];
  const stack = [[node, null]];
  while (stack.length > 0) {
    const [current, parent] = stack.pop();
    if (current.type === 'VariableDeclaration' && current.kind === 'var') {
      for (const d of current.declarations) bindingNames(d.id, names);
      const loopHead = (parent.type === 'ForStatement' && parent.init === current) || ((parent.type === 'ForInStatement' || parent.type === 'ForOfStatement') && parent.left === current);
      let replacement;
      if (loopHead && parent.type !== 'ForStatement') {
        replacement = text(current.declarations[0].id);
      } else {
        replacement = current.declarations.filter((d) => d.init)
          .map((d) => (d.id.type === 'Identifier' ? `${d.id.name} = (${text(d.init)})` : `(${text(d.id)} = (${text(d.init)}))`)).join(', ');
        if (!loopHead) {
          // In a statement list a leading `(` would continue the statement
          // before it, so a `;` goes first.
          const inList = parent.type === 'BlockStatement' || parent.type === 'SwitchCase';
          replacement = replacement === '' ? ';' : `${inList && replacement.startsWith('(') ? ';' : ''}${replacement};`;
        }
      }
      edits.push({ start: current.start, end: current.end, replacement });
      continue; // its initialisers hold no `var` outside a function
    }
    if (current !== node && OWN_VAR_SCOPE.has(current.type)) continue;
    for (const key in current) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = current[key];
      if (Array.isArray(value)) {
        for (const child of value) if (typeof child?.type === 'string') stack.push([child, current]);
      } else if (typeof value?.type === 'string') {
        stack.push([value, current]);
      }
    }
  }
  edits.sort((a, b) => a.start - b.start);
  let out = '';
  let at = node.start;
  for (const { start, end, replacement } of edits) {
    out += code.slice(at, start) + replacement;
    at = end;
  }
  return out + code.slice(at, node.end);
}

export function replTransform(code) {
  const ast = parseScript(code);
  const text = (node) => code.slice(node.start, node.end);
  const names = new Set();
  // Only the last declaration of a name is the one that sticks.
  const lastDeclaration = new Map();
  for (const node of ast.body) if (node.type === 'FunctionDeclaration') lastDeclaration.set(node.id.name, node);

  const body = ast.body.map((node, i) => {
    switch (node.type) {
      case 'VariableDeclaration':
        return node.declarations.map((d) => {
          bindingNames(d.id, names);
          if (!d.init) return '';
          return d.id.type === 'Identifier' ? `${d.id.name} = (${text(d.init)});` : `;(${text(d.id)} = (${text(d.init)}));`;
        }).filter(Boolean).join('\n');
      case 'FunctionDeclaration':
        return lastDeclaration.get(node.id.name) === node ? `this.${node.id.name} = ${node.id.name};\n${text(node)}` : text(node);
      case 'ClassDeclaration':
        names.add(node.id.name);
        return `${node.id.name} = ${text(node)};`;
      case 'ExpressionStatement':
        if (i === ast.body.length - 1 && node.directive === undefined) {
          return `return {\n__proto__: null,\nvalue: (${text(node.expression)})\n};`;
        }
        return text(node);
      default:
        return withNestedVarsHoisted(node, code, names);
    }
  });
  const vars = names.size > 0 ? `var ${[...names].join(', ')};\n` : '';
  return `${vars}(async () => {\n${body.filter(Boolean).join('\n')}\n})();\n`;
}

// Bun's scanImports kinds, for the three the REPL tool turns into "module
// loading is not available". A script with `import` only parses as a module.
export function scanImports(code) {
  let ast;
  try {
    ast = parseScript(code);
  } catch (scriptError) {
    try {
      ast = parseScript(code, 'module');
    } catch {
      throw scriptError;
    }
  }
  const found = [];
  const literal = (node) => (node?.type === 'Literal' && typeof node.value === 'string' ? node.value : '');
  for (const node of walk(ast)) {
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || (node.type === 'ExportNamedDeclaration' && node.source)) {
      found.push({ at: node.start, path: literal(node.source), kind: 'import-statement' });
    } else if (node.type === 'ImportExpression') {
      found.push({ at: node.start, path: literal(node.source), kind: 'dynamic-import' });
    } else if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      found.push({ at: node.start, path: literal(node.arguments[0]), kind: 'require-call' });
    }
  }
  return found.sort((a, b) => a.at - b.at).map(({ path, kind }) => ({ path, kind }));
}

const Base = globalThis.Bun?.Transpiler;
if (typeof Base !== 'function') {
  throw new Error('fork-repl-transpiler: Bun.Transpiler is missing; bun-polyfill.mjs has to load first');
}

globalThis.Bun.Transpiler = class ReplTranspiler extends Base {
  #repl;
  constructor(options = {}) {
    super(options);
    this.#repl = options?.replMode === true;
  }
  transformSync(code, loader) {
    return this.#repl && typeof code === 'string' ? replTransform(code) : super.transformSync(code, loader);
  }
  scanImports(code) {
    return this.#repl && typeof code === 'string' ? scanImports(code) : super.scanImports(code);
  }
};
