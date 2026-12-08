import * as acorn from 'acorn';

// ──────────────────────────────────────────────
//  F4: headless channels after a plugin reload
//
//  A plugin reload in headless (-p / stream-json) mode installs new MCP
//  clients while no turn is running. Channel notification handlers are
//  registered per turn (wireTurn) and on reconnect, never when a client first
//  appears, so a channel's startup probes time out until the next user
//  message. The headless clients-change subscription already registers the
//  elicitation handlers for every change; this pass adds a second
//  subscription beside it that registers the channel handler the same way.
//
//  Anchors, all identifiers read from the AST, exactly one match each:
//    - the function holding "Channel notifications re-registered after reconnect"
//    - the `registerChannelHandler: (x) => handler(x, ...)` property calling it
//    - the clients-change callback in the same function (`let rows =
//      getState().mcp.clients; if (rows === previous) return; previous = rows; ...`)
//
//  Why a second subscription instead of a line in that callback: in 2.1.337
//  the callback is registered ~12 KB before `let Uo = ...`, which the handler
//  call needs. A store change in that window would hit the temporal dead zone
//  inside a store subscriber. The new subscription goes right after the
//  statement holding the registration, where everything it names exists.
//  Clients already present when that statement runs (session setup, before
//  anything has connected) are left to wireTurn, as before.
//  After y-cruce/claude-code a7f10d8, f7767c1.
//
//  Core path: O(B) `includes` prefilter over all module bytes, then one
//  O(N) parse and walk of the matching module; O(N) space for its AST.
// ──────────────────────────────────────────────

const MARKER = 'Channel notifications re-registered after reconnect';
const PROPERTY = 'registerChannelHandler';
// Names introduced by the edit. CLIENT also marks a patched module.
const CLIENT = '__ccChannelClient';
const PREVIOUS = '__ccChannelRows';
const NEXT = '__ccChannelNext';

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
// Anything that can bind names between a top-level statement and a node in it.
const SCOPES = new Set([...FUNCTIONS, 'BlockStatement', 'ForStatement', 'ForInStatement',
  'ForOfStatement', 'SwitchStatement', 'CatchClause', 'ClassBody', 'StaticBlock']);

const fail = (message) => new Error(`F4: ${message}`);

// Depth first; visit(node, ancestors) where ancestors runs from the program
// down to the node's parent. The array is shared: copy it to keep it.
function walk(node, visit, ancestors = []) {
  visit(node, ancestors);
  ancestors.push(node);
  for (const key in node) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) if (item && typeof item.type === 'string') walk(item, visit, ancestors);
    } else if (child && typeof child.type === 'string') {
      walk(child, visit, ancestors);
    }
  }
  ancestors.pop();
}

function nearestFunction(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i--) if (FUNCTIONS.has(ancestors[i].type)) return ancestors[i];
  return null;
}

const isMember = (node, name) => node?.type === 'MemberExpression' && !node.computed && node.property.name === name;

// `let rows = getState().mcp.clients; if (rows === previous) return; ...; previous = rows; ...`
// as the whole body of a one-argument subscribe call. Returns the pieces or null.
function clientsCallback(call) {
  const [arrow] = call.arguments;
  if (call.callee.type !== 'Identifier' || call.arguments.length !== 1 ||
      arrow.type !== 'ArrowFunctionExpression' || arrow.params.length !== 0 ||
      arrow.body.type !== 'BlockStatement') return null;
  const body = arrow.body;
  for (const statement of body.body) {
    if (statement.type !== 'VariableDeclaration') continue;
    for (const { id, init } of statement.declarations) {
      if (id.type !== 'Identifier' || !isMember(init, 'clients') || !isMember(init.object, 'mcp')) continue;
      const read = init.object.object;
      if (read.type !== 'CallExpression' || read.callee.type !== 'Identifier' || read.arguments.length !== 0) continue;
      let previous = null;
      for (const guard of body.body) {
        if (guard.type !== 'IfStatement' || guard.test.type !== 'BinaryExpression' || guard.test.operator !== '===' ||
            guard.consequent.type !== 'ReturnStatement' || guard.consequent.argument !== null) continue;
        const { left, right } = guard.test;
        if (left.type === 'Identifier' && right.type === 'Identifier' && (left.name === id.name) !== (right.name === id.name)) {
          previous = left.name === id.name ? right.name : left.name;
          break;
        }
      }
      if (previous === null) continue;
      let updates = false;
      walk(body, (node) => {
        if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left.type === 'Identifier' &&
            node.left.name === previous && node.right.type === 'Identifier' && node.right.name === id.name) updates = true;
      });
      if (updates) return { call, init };
    }
  }
  return null;
}

// The top-level statement of `fn`'s body that holds the node, provided no
// scope sits between them: the names it uses then mean the same thing right
// after that statement.
function topLevelStatement(ancestors, fn, what) {
  const at = ancestors.lastIndexOf(fn);
  const statement = ancestors[at + 2];
  if (fn.body.type !== 'BlockStatement' || ancestors[at + 1] !== fn.body || statement === undefined ||
      !['VariableDeclaration', 'ExpressionStatement'].includes(statement.type) ||
      ancestors.slice(at + 3).some((node) => SCOPES.has(node.type))) {
    throw fail(`the ${what} is not in a plain top-level statement of its function`);
  }
  return statement;
}

function boundNames(pattern, into = new Set()) {
  if (!pattern) return into;
  switch (pattern.type) {
    case 'Identifier': into.add(pattern.name); break;
    case 'ObjectPattern': for (const p of pattern.properties) boundNames(p.type === 'RestElement' ? p.argument : p.value, into); break;
    case 'ArrayPattern': for (const e of pattern.elements) boundNames(e, into); break;
    case 'AssignmentPattern': boundNames(pattern.left, into); break;
    case 'RestElement': boundNames(pattern.argument, into); break;
  }
  return into;
}

export function patchHeadlessChannels(code) {
  if (code.includes(CLIENT)) return { code, patched: 0 };
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const handlers = new Set();
  const registrations = [];
  const callbacks = [];
  walk(ast, (node, ancestors) => {
    if (node.type === 'Literal' && node.value === MARKER) {
      const fn = nearestFunction(ancestors);
      handlers.add(fn?.type === 'FunctionDeclaration' && fn.id ? fn.id.name : null);
    } else if (node.type === 'Property' && !node.computed && (node.key.name ?? node.key.value) === PROPERTY) {
      registrations.push({ node, ancestors: [...ancestors] });
    } else if (node.type === 'CallExpression') {
      const found = clientsCallback(node);
      if (found) callbacks.push({ ...found, ancestors: [...ancestors] });
    }
  });

  const registered = registrations.filter(({ node }) => {
    const arrow = node.value;
    if (arrow.type !== 'ArrowFunctionExpression' || arrow.params.length !== 1 || arrow.params[0].type !== 'Identifier' ||
        arrow.body.type !== 'CallExpression') return false;
    const { callee, arguments: args } = arrow.body;
    return callee.type === 'Identifier' && handlers.has(callee.name) && args.every((a) => a.type === 'Identifier') &&
      args[0]?.name === arrow.params[0].name;
  });
  if (handlers.size !== 1 || handlers.has(null) || registered.length !== 1) {
    throw fail(`expected one headless ${PROPERTY} anchor, found ${handlers.size} handler function(s) and ${registered.length} registration(s)`);
  }

  const { node: property, ancestors: propertyAncestors } = registered[0];
  const fn = nearestFunction(propertyAncestors);
  if (fn === null) throw fail(`the ${PROPERTY} registration is not inside a function`);
  const sameScope = callbacks.filter((c) => nearestFunction(c.ancestors) === fn);
  if (sameScope.length !== 1) {
    throw fail(`expected one headless MCP clients-change callback, found ${sameScope.length}`);
  }
  const { call, init, ancestors: callAncestors } = sameScope[0];

  // The edit runs `subscribe(...)`, `getState()` and the handler call right
  // after `statement`: each name must resolve there, not be declared later.
  const statement = topLevelStatement(propertyAncestors, fn, `${PROPERTY} registration`);
  topLevelStatement(callAncestors, fn, 'clients-change subscription');
  const handler = property.value.body;
  const used = new Set([call.callee.name, init.object.object.callee.name, handler.callee.name,
    ...handler.arguments.slice(1).map((a) => a.name)]);
  for (const later of fn.body.body) {
    if (later.start <= statement.start) continue;
    const names = later.type === 'VariableDeclaration' ? later.declarations.flatMap((d) => [...boundNames(d.id)])
      : later.type === 'ClassDeclaration' ? [later.id.name] : [];
    const clash = names.find((n) => used.has(n));
    if (clash) throw fail(`${clash} is declared after the ${PROPERTY} registration; the new subscription would run before it exists`);
  }

  const rows = code.slice(init.start, init.end);
  const args = [CLIENT, ...handler.arguments.slice(1).map((a) => a.name)].join(',');
  const insert = `${code[statement.end - 1] === ';' ? '' : ';'}{let ${PREVIOUS}=${rows};${call.callee.name}(()=>{let ${NEXT}=${rows};` +
    `if(${NEXT}===${PREVIOUS})return;${PREVIOUS}=${NEXT};` +
    `${NEXT}.forEach((${CLIENT})=>${handler.callee.name}(${args}))})}`;
  return { code: code.slice(0, statement.end) + insert + code.slice(statement.end), patched: 1 };
}

export const headlessChannels = {
  id: 'F4',
  title: 'Headless channels on reload',
  async run(ctx) {
    const hits = [];
    for (const rel of ctx.files) {
      const code = await ctx.read(rel);
      if (code.includes(MARKER) && code.includes(PROPERTY)) hits.push(rel);
    }
    if (hits.length !== 1) {
      throw fail(`expected the channel handler in one module, found ${hits.length}${hits.length ? `: ${hits.join(', ')}` : ''}`);
    }
    const [rel] = hits;
    const { code, patched } = patchHeadlessChannels(await ctx.read(rel));
    if (!patched) return `${rel}: already applied`;
    acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
    ctx.write(rel, code);
    return `${rel}: ${patched} site`;
  },
};
