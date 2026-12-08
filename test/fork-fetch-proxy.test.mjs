import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ProxyAgent } from 'undici';
import { createProxyFetch, installFetchProxy, noProxyMatches } from '../templates/fork-fetch-proxy.mjs';
import { fetchProxy } from '../scripts/fork/fetch-proxy.mjs';
import { FORK_PASSES, TEMPLATES, patchForkTree, RUNTIME_MODULE } from '../scripts/fork-patches.mjs';

// ──────────────────────────────────────────────
//  F3: Bun's per-request fetch `proxy` option on Node.
//  Importing the template above has already wrapped this process's
//  globalThis.fetch, which the integration tests use against local servers.
// ──────────────────────────────────────────────

const INSTALLED = Symbol.for('cometix.fork.fetchProxy');

// A stand-in for fetch that records what it was called with, and for
// undici's ProxyAgent that records how it was built and closed.
function harness(options = {}) {
  const calls = [];
  const agents = [];
  class FakeAgent {
    constructor(opts) { this.opts = opts; this.closed = 0; agents.push(this); }
    async close() { this.closed++; if (harness.closeError) throw harness.closeError; }
  }
  const original = async (input, init) => { calls.push({ input, init }); return new Response('ok'); };
  const fetch = createProxyFetch(original, { loadProxyAgent: () => FakeAgent, ...options });
  return { fetch, calls, agents };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('F3 wrapper: requests it leaves alone', () => {
  test('no init, no proxy, proxy: false, empty proxy, tls without proxy', async () => {
    const { fetch, calls, agents } = harness();
    const inits = [undefined, {}, { proxy: false }, { proxy: '' }, { tls: { ca: 'x' } }, { method: 'POST', proxy: undefined }];
    for (const init of inits) await fetch('http://example.test/', init);
    assert.equal(calls.length, inits.length);
    calls.forEach((call, i) => assert.equal(call.init, inits[i], `call ${i} forwards the very same init`));
    assert.equal(agents.length, 0);
  });

  test('a dispatcher the caller chose wins over proxy', async () => {
    const { fetch, calls, agents } = harness();
    const init = { proxy: 'http://127.0.0.1:1', dispatcher: { mine: true } };
    await fetch('http://example.test/', init);
    assert.equal(calls[0].init, init);
    assert.equal(agents.length, 0);
  });
});

describe('F3 wrapper: building the dispatcher', () => {
  test('a proxy string becomes a ProxyAgent, and proxy/tls leave the init', async () => {
    const { fetch, calls, agents } = harness();
    const signal = AbortSignal.timeout(5000);
    await fetch('https://example.test/x', { method: 'POST', signal, proxy: 'http://proxy.test:3128' });
    assert.equal(agents.length, 1);
    assert.deepEqual(agents[0].opts, {
      uri: 'http://proxy.test:3128', headers: {}, token: undefined, requestTls: undefined, proxyTls: undefined, proxyTunnel: false,
    });
    assert.deepEqual(calls[0].init, { method: 'POST', signal, dispatcher: agents[0] });
    assert.equal(calls[0].input, 'https://example.test/x');
  });

  test('proxy headers go to the proxy, Proxy-Authorization as the token', async () => {
    const { fetch, agents } = harness();
    await fetch('https://example.test/', {
      proxy: { url: 'http://proxy.test:3128', headers: { 'Proxy-Authorization': 'Bearer t', 'X-Pp': '1' } },
    });
    assert.equal(agents[0].opts.token, 'Bearer t');
    assert.deepEqual(agents[0].opts.headers, { 'x-pp': '1' });
  });

  test('headers given as Headers or pairs build the same route', async () => {
    const { fetch, agents } = harness();
    const url = 'http://proxy.test:3128';
    await fetch('https://example.test/', { proxy: { url, headers: { 'X-Pp': '1' } } });
    await fetch('https://example.test/', { proxy: { url, headers: new Headers({ 'x-pp': '1' }) } });
    await fetch('https://example.test/', { proxy: { url, headers: [['X-PP', '1']] } });
    assert.equal(agents.length, 1);
  });

  test('a URL object is accepted as the proxy', async () => {
    const { fetch, agents } = harness();
    await fetch('https://example.test/', { proxy: new URL('http://proxy.test:3128') });
    assert.equal(agents[0].opts.uri, 'http://proxy.test:3128/');
  });

  test('tls becomes requestTls, as a copy', async () => {
    const { fetch, agents } = harness();
    const tls = { ca: Buffer.from('pem'), rejectUnauthorized: true };
    await fetch('https://example.test/', { proxy: 'http://proxy.test:3128', tls });
    assert.deepEqual(agents[0].opts.requestTls, tls);
    assert.notEqual(agents[0].opts.requestTls, tls);
    // An http proxy has no TLS session of its own.
    assert.equal(agents[0].opts.proxyTls, undefined);
  });

  test('an https proxy gets the tls as proxyTls too', async () => {
    // The bundle's https egress proxy route: tls meant for the proxy hop.
    const { fetch, agents } = harness();
    const tls = { ca: Buffer.from('pem'), rejectUnauthorized: true };
    await fetch('https://example.test/', { proxy: { url: 'https://egress.test:8443', headers: {} }, tls });
    assert.deepEqual(agents[0].opts.proxyTls, tls);
    assert.deepEqual(agents[0].opts.requestTls, tls);
    assert.notEqual(agents[0].opts.proxyTls, agents[0].opts.requestTls);
    await fetch('https://example.test/', { proxy: 'https://egress.test:8443' });
    assert.equal(agents[1].opts.proxyTls, undefined);
  });
});

describe('F3 wrapper: one agent per route', () => {
  test('the same route reuses the agent, deep-equal tls included', async () => {
    const { fetch, calls, agents } = harness();
    const make = () => ({ proxy: { url: 'http://proxy.test:3128', headers: { 'Proxy-Authorization': 'Bearer t' } }, tls: { ca: Buffer.from('pem') } });
    await fetch('https://a.test/', make());
    await fetch('https://b.test/', make());
    assert.equal(agents.length, 1);
    assert.equal(calls[0].init.dispatcher, calls[1].init.dispatcher);
    assert.equal(agents[0].closed, 0);
  });

  const via = (token) => ({ proxy: { url: 'http://proxy.test:3128', headers: { 'Proxy-Authorization': `Bearer ${token}` } } });

  test('a new route builds its own agent; routes used side by side do not rebuild each other', async () => {
    const { fetch, calls, agents } = harness();
    await fetch('https://a.test/', via('one'));
    await fetch('https://a.test/', via('two'));
    assert.equal(agents.length, 2);
    assert.notEqual(calls[0].init.dispatcher, calls[1].init.dispatcher);

    // Alternating between the two routes: seven requests, still two agents.
    for (const token of ['one', 'two', 'one', 'two', 'one']) await fetch('https://a.test/', via(token));
    await settle();
    assert.equal(agents.length, 2);
    assert.deepEqual(agents.map((a) => a.closed), [0, 0]);

    await fetch('https://a.test/', { proxy: 'http://proxy.test:3128', tls: { ca: 'other' } });
    assert.equal(agents.length, 3, 'a tls change is a new route');
  });

  test('past four routes the least recently used agent is closed', async () => {
    const { fetch, agents } = harness();
    for (const token of ['one', 'two', 'three', 'four']) await fetch('https://a.test/', via(token));
    await fetch('https://a.test/', via('one')); // one is now the most recently used
    await fetch('https://a.test/', via('five'));
    await settle();
    assert.equal(agents.length, 5);
    assert.deepEqual(agents.map((a) => a.closed), [0, 1, 0, 0, 0], 'two went, not one');
    await fetch('https://a.test/', via('one'));
    assert.equal(agents.length, 5, 'one survived and is reused');
  });

  test('a failure to close an evicted agent is reported as a process warning', async () => {
    const { fetch } = harness({ maxAgents: 1 });
    harness.closeError = new Error('socket stuck');
    const warnings = [];
    const emitWarning = process.emitWarning;
    process.emitWarning = (message, options) => warnings.push({ message, options });
    try {
      await fetch('https://a.test/', { proxy: 'http://one.test:1' });
      await fetch('https://a.test/', { proxy: 'http://two.test:1' });
      await settle();
    } finally {
      process.emitWarning = emitWarning;
      harness.closeError = undefined;
    }
    const ours = warnings.filter((w) => w.options?.code === 'CLAUDE_CODE_FORK_FETCH_PROXY_CLOSE');
    assert.equal(ours.length, 1);
    assert.match(ours[0].message, /closing the evicted fetch proxy agent failed: socket stuck/);
    assert.match(ours[0].options.detail, /socket stuck/);
  });

  test('onCloseError receives the failure when given', async () => {
    const seen = [];
    const { fetch } = harness({ maxAgents: 1, onCloseError: (error) => seen.push(error) });
    harness.closeError = new Error('nope');
    try {
      await fetch('https://a.test/', { proxy: 'http://one.test:1' });
      await fetch('https://a.test/', { proxy: 'http://two.test:1' });
      await settle();
    } finally {
      harness.closeError = undefined;
    }
    assert.deepEqual(seen.map((e) => e.message), ['nope']);
  });
});

describe('F3 wrapper: failures surface', () => {
  test('an agent that cannot be built rejects the request; it is not sent direct', async () => {
    const { fetch, calls } = harness({ loadProxyAgent: () => { throw new Error('Cannot find package undici'); } });
    await assert.rejects(fetch('https://a.test/', { proxy: 'http://p.test:1' }), /Cannot find package undici/);
    assert.equal(calls.length, 0);
  });

  test('a proxy object without a url is a TypeError, not a direct request', async () => {
    const { fetch, calls } = harness();
    await assert.rejects(fetch('https://a.test/', { proxy: { headers: {} } }), TypeError);
    await assert.rejects(fetch('https://a.test/', { proxy: { url: '' } }), /no url/);
    assert.equal(calls.length, 0);
  });

  test('a failed build keeps the current agent', async () => {
    let fail = false;
    const { fetch, agents } = harness({
      loadProxyAgent: () => class { constructor(o) { if (fail) throw new Error('bad'); this.o = o; agents.push(this); } close() {} },
    });
    await fetch('https://a.test/', { proxy: 'http://one.test:1' });
    fail = true;
    await assert.rejects(fetch('https://a.test/', { proxy: 'http://two.test:1' }), /bad/);
    fail = false;
    await fetch('https://a.test/', { proxy: 'http://one.test:1' });
    assert.equal(agents.length, 1, 'the first agent was never replaced');
  });
});

describe('F3 wrapper: respectNoProxy', () => {
  let saved;
  beforeEach(() => {
    saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    delete process.env.no_proxy;
    process.env.NO_PROXY = '.internal.test,10.0.0.1:8080';
  });
  afterEach(() => {
    delete process.env.no_proxy;
    delete process.env.NO_PROXY;
    for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
  });

  const proxy = (respectNoProxy) => ({ url: 'http://p.test:3128', ...(respectNoProxy === undefined ? {} : { respectNoProxy }) });

  test('true: a URL NO_PROXY names goes direct, others use the proxy', async () => {
    const { fetch, calls, agents } = harness();
    const init = { proxy: proxy(true) };
    await fetch('https://api.internal.test/v1', init);
    assert.equal(calls[0].init, init, 'forwarded untouched');
    assert.equal(agents.length, 0);
    await fetch(new URL('https://public.test/v1'), { proxy: proxy(true) });
    assert.equal(agents.length, 1);
    await fetch(new Request('http://10.0.0.1:8080/x'), { proxy: proxy(true) });
    assert.equal(agents.length, 1, 'a Request input is matched by its url');
  });

  test('false or absent: the proxy is used whatever NO_PROXY says', async () => {
    const { fetch, calls, agents } = harness();
    await fetch('https://api.internal.test/v1', { proxy: proxy(false) });
    await fetch('https://api.internal.test/v1', { proxy: proxy(undefined) });
    assert.equal(agents.length, 1);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.init.dispatcher === agents[0]));
  });
});

describe('F3: noProxyMatches', () => {
  const cases = [
    ['https://api.example.com/', 'example.com', true],
    ['https://example.com/', '.example.com', true],
    ['https://notexample.com/', 'example.com', false],
    ['https://a.b.example.com/', '*.example.com', true],
    ['https://example.com.evil.test/', 'example.com', false],
    ['http://10.0.0.1:8080/', '10.0.0.1:8080', true],
    ['http://10.0.0.1:9090/', '10.0.0.1:8080', false],
    ['https://example.com/', 'example.com:443', true],
    ['http://example.com/', 'example.com:443', false],
    ['http://[::1]:3000/', '[::1]:3000', true],
    ['https://EXAMPLE.com/', 'example.COM', true],
    ['https://x.test/', 'a.test, b.test\tx.test', true],
    ['https://x.test/', '*', true],
    ['https://x.test/', '', false],
    ['https://x.test/', '   ', false],
  ];
  for (const [url, noProxy, expected] of cases) {
    test(`${url} against "${noProxy}" is ${expected}`, () => assert.equal(noProxyMatches(url, noProxy), expected));
  }
});

describe('F3: installing', () => {
  test('wraps once and marks the wrapper', () => {
    const target = { fetch: async () => new Response('x') };
    const original = target.fetch;
    const wrapped = installFetchProxy(target);
    assert.notEqual(wrapped, original);
    assert.equal(target.fetch, wrapped);
    assert.equal(wrapped[INSTALLED], true);
    assert.equal(installFetchProxy(target), wrapped, 'a second install is a no-op');
    assert.equal(target.fetch, wrapped);
  });

  test('refuses a target without fetch', () => {
    assert.throws(() => installFetchProxy({}), /no fetch to wrap/);
  });

  test('importing the template wrapped this realm\'s fetch', () => {
    assert.equal(globalThis.fetch[INSTALLED], true);
  });
});

// ──────────────────────────────────────────────
//  Real undici, real global fetch, local servers only.
// ──────────────────────────────────────────────

describe('F3: through a local HTTP proxy', () => {
  let origin, proxy, originPort, proxyPort;
  let proxyLog, originLog, proxySockets;

  const forward = (req, res) => {
    const target = new URL(req.url);
    proxyLog.push({ kind: 'forward', method: req.method, url: req.url, auth: req.headers['proxy-authorization'], pp: req.headers['x-pp'] });
    const { 'proxy-authorization': _a, 'proxy-connection': _c, ...headers } = req.headers;
    const upstream = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers }, (up) => {
      res.writeHead(up.statusCode, { ...up.headers, 'x-proxied': '1' });
      up.pipe(res);
    });
    req.pipe(upstream);
  };

  before(async () => {
    proxyLog = []; originLog = []; proxySockets = new Set();
    origin = http.createServer((req, res) => {
      originLog.push({ url: req.url, xa: req.headers['x-a'] });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ path: req.url }));
    });
    proxy = http.createServer(forward);
    proxy.on('connection', (socket) => {
      proxySockets.add(socket);
      socket.once('close', () => proxySockets.delete(socket));
    });
    // HTTPS targets: record what the CONNECT asked for and refuse it. The
    // routing is what is under test, and it needs no certificate.
    proxy.on('connect', (req, socket) => {
      proxyLog.push({ kind: 'connect', target: req.url, auth: req.headers['proxy-authorization'], pp: req.headers['x-pp'] });
      socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n');
    });
    for (const server of [origin, proxy]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
    originPort = origin.address().port;
    proxyPort = proxy.address().port;
  });
  after(async () => {
    for (const server of [origin, proxy]) { server.closeAllConnections(); server.close(); }
    await Promise.all([once(origin, 'close'), once(proxy, 'close')]);
  });
  beforeEach(() => { proxyLog.length = 0; originLog.length = 0; });

  const proxyUrl = () => `http://127.0.0.1:${proxyPort}`;
  const originUrl = (path) => `http://127.0.0.1:${originPort}${path}`;

  test('no proxy: the request goes straight to the origin', async () => {
    const res = await fetch(originUrl('/direct'));
    assert.deepEqual(await res.json(), { path: '/direct' });
    assert.equal(res.headers.get('x-proxied'), null);
    assert.deepEqual(proxyLog, []);
  });

  test('http target: an absolute-form request, with the proxy headers and the caller\'s own', async () => {
    const res = await fetch(originUrl('/a?b=1'), {
      headers: { 'x-a': 'A' },
      proxy: { url: proxyUrl(), headers: { 'Proxy-Authorization': 'Bearer t', 'X-Pp': '1' } },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-proxied'), '1');
    assert.deepEqual(await res.json(), { path: '/a?b=1' });
    assert.deepEqual(proxyLog, [{ kind: 'forward', method: 'GET', url: originUrl('/a?b=1'), auth: 'Bearer t', pp: '1' }]);
    assert.deepEqual(originLog, [{ url: '/a?b=1', xa: 'A' }]);
  });

  test('a POST body reaches the origin through the proxy', async () => {
    const received = new Promise((resolve) => origin.once('request', (req) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks).toString()));
    }));
    const res = await fetch(originUrl('/post'), { method: 'POST', body: JSON.stringify({ hello: 'world' }), proxy: proxyUrl() });
    await res.arrayBuffer();
    assert.equal(await received, '{"hello":"world"}');
    assert.equal(proxyLog[0].method, 'POST');
  });

  test('credentials in the proxy url become Basic auth; a header token wins over them', async () => {
    const withCreds = `http://user:pw@127.0.0.1:${proxyPort}`;
    await (await fetch(originUrl('/c1'), { proxy: withCreds })).arrayBuffer();
    await (await fetch(originUrl('/c2'), { proxy: { url: withCreds, headers: { 'Proxy-Authorization': 'Bearer t' } } })).arrayBuffer();
    assert.deepEqual(proxyLog.map((l) => l.auth), [`Basic ${Buffer.from('user:pw').toString('base64')}`, 'Bearer t']);
  });

  test('https target: CONNECT to the origin host, with the proxy headers', async () => {
    await assert.rejects(
      fetch('https://api.example.test:8443/v1/messages', {
        method: 'POST',
        proxy: { url: proxyUrl(), headers: { 'Proxy-Authorization': 'Bearer t', 'X-Pp': '1' } },
        tls: { rejectUnauthorized: true },
      }),
      (error) => error instanceof TypeError && error.message === 'fetch failed',
    );
    assert.deepEqual(proxyLog, [{ kind: 'connect', target: 'api.example.test:8443', auth: 'Bearer t', pp: '1' }]);
  });

  test('the same route shares one real ProxyAgent; an evicted agent closes its connections', async () => {
    // The global fetch is already wrapped; a second wrapper around it only
    // adds the counting, as the inner one sees a dispatcher and steps aside.
    const built = [];
    const counting = createProxyFetch(globalThis.fetch, {
      loadProxyAgent: () => class extends ProxyAgent { constructor(opts) { super(opts); built.push(this); } },
      maxAgents: 1,
    });
    const route = (token) => ({ url: proxyUrl(), headers: { 'Proxy-Authorization': token } });
    const get = async (path, token) => (await counting(originUrl(path), { proxy: route(token) })).arrayBuffer();

    const earlier = new Set(proxySockets); // idle connections of earlier tests' agents
    for (const n of [1, 2, 3]) await get(`/reuse${n}`, 'Bearer one');
    assert.equal(built.length, 1, 'three requests on one route build one agent');
    assert.equal(built[0].closed, false);
    const oldSockets = new Set([...proxySockets].filter((s) => !earlier.has(s)));
    assert.ok(oldSockets.size > 0);

    await get('/replaced', 'Bearer two');
    assert.equal(built.length, 2);
    const deadline = Date.now() + 5000;
    while (built[0].closed === false && Date.now() < deadline) await settle();
    assert.equal(built[0].closed, true, 'the evicted agent was closed');
    assert.equal(built[1].closed, false);
    while ([...oldSockets].some((s) => proxySockets.has(s)) && Date.now() < deadline) await settle();
    assert.deepEqual([...oldSockets].filter((s) => proxySockets.has(s)), [], 'its connections to the proxy are gone');
    assert.deepEqual(proxyLog.map((l) => l.auth), ['Bearer one', 'Bearer one', 'Bearer one', 'Bearer two']);
  });

  test('a proxy url that does not parse rejects; nothing goes direct', async () => {
    await assert.rejects(fetch(originUrl('/never'), { proxy: 'not a url' }));
    assert.deepEqual(originLog, []);
  });

  test('respectNoProxy: true sends a NO_PROXY host direct, false does not', async () => {
    const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    delete process.env.no_proxy;
    process.env.NO_PROXY = '127.0.0.1';
    try {
      const direct = await fetch(originUrl('/np1'), { proxy: { url: proxyUrl(), respectNoProxy: true } });
      assert.equal(direct.headers.get('x-proxied'), null);
      await direct.arrayBuffer();
      assert.deepEqual(proxyLog, []);
      const proxied = await fetch(originUrl('/np2'), { proxy: { url: proxyUrl(), respectNoProxy: false } });
      assert.equal(proxied.headers.get('x-proxied'), '1');
      await proxied.arrayBuffer();
      assert.equal(proxyLog.length, 1);
    } finally {
      delete process.env.NO_PROXY;
      for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
    }
  });
});

// ──────────────────────────────────────────────
//  The pass: it guards the shape the shim is written for.
// ──────────────────────────────────────────────

const BUNDLE = {
  'chunk-exports.js': 'import{ab,Jd}from"./chunk-impl.js";export{ab as other,Jd as getProxyFetchOptions};',
  'chunk-impl.js': 'function Jd(e){let i={};let c=e.u;if(c){let u=nTs();return{...i,proxy:u?{url:c,headers:{"Proxy-Authorization":u}}:c}}return i}function ab(){}export{ab,Jd};',
  'chunk-user.js': 'let{getProxyFetchOptions:T}=await import("./chunk-exports.js");fetch(a,{...T({url:a})});',
  'chunk-other.js': 'export const x = 1;',
};
const ctxOf = (files) => ({ files: Object.keys(files), read: async (rel) => files[rel] });

describe('F3 pass', () => {
  test('is registered and names a template that exists', () => {
    assert.ok(FORK_PASSES.includes(fetchProxy));
    assert.equal(fetchProxy.id, 'F3');
    assert.ok(existsSync(join(TEMPLATES, fetchProxy.runtime)));
  });

  test('follows the export across chunks to the function and accepts the shape', async () => {
    assert.equal(await fetchProxy.run(ctxOf(BUNDLE)),
      'getProxyFetchOptions = Jd() in chunk-impl.js returns { proxy: url | { url, headers } }; referenced by 1 other module');
  });

  test('follows renamed re-exports and nested directories with either separator', async () => {
    const files = {
      'a\\exports.js': 'import{Zq as $s}from"../impl/b.js";export{$s as getProxyFetchOptions};',
      'impl/b.js': 'function Jd(){return{proxy:{url:1,headers:2}}}export{Jd as Zq};',
    };
    assert.match(await fetchProxy.run(ctxOf(files)), /^getProxyFetchOptions = Jd\(\) in impl\/b\.js /);
  });

  test('reads the module-level declaration, not a nested one with the same minified name', async () => {
    const nestedGood = 'function Qq(){function Jd(){return{proxy:{url:1,headers:2}}}return Jd}function Jd(e){return{dispatcher:e}}export{Jd};';
    await assert.rejects(fetchProxy.run(ctxOf({ ...BUNDLE, 'chunk-impl.js': nestedGood })), /no longer returns a "proxy" option/);
    const nestedBad = 'function Qq(){function Jd(){return 1}return Jd}function Jd(e){return{proxy:{url:e,headers:{}}}}export{Jd};';
    assert.match(await fetchProxy.run(ctxOf({ ...BUNDLE, 'chunk-impl.js': nestedBad })), /^getProxyFetchOptions = Jd\(\) in chunk-impl\.js /);
  });

  test('accepts export function and export-from forms', async () => {
    const direct = { 'a.js': 'export function getProxyFetchOptions(e){return{proxy:{url:e,headers:{}}}}' };
    assert.match(await fetchProxy.run(ctxOf(direct)), /^getProxyFetchOptions = getProxyFetchOptions\(\) in a\.js /);
    const reexport = {
      'a.js': 'export{Jd as getProxyFetchOptions}from"./b.js";',
      'b.js': 'export function Jd(e){return{proxy:{url:e,headers:{}}}}',
    };
    assert.match(await fetchProxy.run(ctxOf(reexport)), /^getProxyFetchOptions = Jd\(\) in b\.js /);
  });

  test('a string that merely looks like the export is not taken for it', async () => {
    const files = { 'a.js': 'const s="export{Jd as getProxyFetchOptions}";export{s};' };
    await assert.rejects(fetchProxy.run(ctxOf(files)), /no module exports getProxyFetchOptions/);
  });

  test('throws when nothing exports getProxyFetchOptions', async () => {
    const { 'chunk-exports.js': _, ...files } = BUNDLE;
    await assert.rejects(fetchProxy.run(ctxOf(files)), /no module exports getProxyFetchOptions any more \(1 mention it\)/);
  });

  test('throws when the function stopped returning a proxy option', async () => {
    const files = { ...BUNDLE, 'chunk-impl.js': 'function Jd(e){return{dispatcher:e.d}}export{Jd};' };
    await assert.rejects(fetchProxy.run(ctxOf(files)), /no longer returns a "proxy" option/);
  });

  test('throws when the proxy option lost url or headers', async () => {
    const noHeaders = { ...BUNDLE, 'chunk-impl.js': 'function Jd(e){return{proxy:{url:e}}}export{Jd};' };
    await assert.rejects(fetchProxy.run(ctxOf(noHeaders)), /no "headers" key/);
    const noUrl = { ...BUNDLE, 'chunk-impl.js': 'function Jd(e){return{proxy:{href:e,headers:{}}}}export{Jd};' };
    await assert.rejects(fetchProxy.run(ctxOf(noUrl)), /no "url" key/);
  });

  test('throws when the export is not a function declaration nor an import', async () => {
    const files = { ...BUNDLE, 'chunk-exports.js': 'const Jd=()=>({proxy:{url:1,headers:2}});export{Jd as getProxyFetchOptions};' };
    await assert.rejects(fetchProxy.run(ctxOf(files)), /neither a function declaration nor an import/);
  });

  test('throws when an import leads outside the tree', async () => {
    const files = { ...BUNDLE, 'chunk-exports.js': 'import{Jd}from"./gone.js";export{Jd as getProxyFetchOptions};' };
    await assert.rejects(fetchProxy.run(ctxOf(files)), /gone\.js, which is not in the tree/);
  });
});

describe('F3 in a patched tree', () => {
  let root;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'cc-fork-fetch-proxy-'));
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await writeFile(join(root, 'cli.js'),
      `const w = globalThis.fetch[Symbol.for('cometix.fork.fetchProxy')] === true;\nconsole.log(JSON.stringify({ w }));\n`);
    await writeFile(join(root, 'bun-polyfill.mjs'), '');
    for (const [name, code] of Object.entries(BUNDLE)) await writeFile(join(root, name), code);
    await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [fetchProxy] });
  });
  after(() => rm(root, { recursive: true, force: true }));

  test('the runtime module loads the shim after the polyfill and the template is copied beside it', async () => {
    assert.equal(await readFile(join(root, RUNTIME_MODULE), 'utf8'),
      '// Written by scripts/fork-patches.mjs.\nimport "./bun-polyfill.mjs";\nimport "./fork-fetch-proxy.mjs";\n');
    assert.equal(await readFile(join(root, 'fork-fetch-proxy.mjs'), 'utf8'),
      await readFile(join(TEMPLATES, 'fork-fetch-proxy.mjs'), 'utf8'));
  });

  test('the bundle entry starts with fetch already wrapped', () => {
    const res = spawnSync(process.execPath, [join(root, 'cli.js')], {
      encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_FORK_VM_REEXEC: '' },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { w: true });
  });
});
