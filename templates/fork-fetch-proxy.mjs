// Settings proxy for fetch, on Node.
//
// Claude Code does not read HTTPS_PROXY for its own requests. It computes the
// proxy per request (settings, env, the proxy auth helper's token) and hands
// it to Bun's fetch as an option:
//
//   fetch(url, { ...getProxyFetchOptions({ url }), ... })
//   // -> { proxy: "http://host:port" | { url, headers: { "Proxy-Authorization": … } },
//   //      tls:   { ca, cert, key, … } }
//
// Bun routes the request through that proxy. Node's fetch has no such option
// and drops it silently, so on Node every request went out direct: a proxy set
// in settings was ignored, and a network that only allows egress through the
// proxy failed.
//
// This shim wraps globalThis.fetch. A request that carries `proxy` and no
// `dispatcher` gets an undici ProxyAgent built from it, and the original fetch
// is called with that dispatcher in place of `proxy` and `tls`. Anything else
// (no `proxy`, `proxy: false`, a dispatcher the caller chose) goes through
// untouched. Loaded by fork-runtime.mjs before the bundle, so the bundle's
// first fetch is already the wrapped one.
//
// Mapping, per request:
//   proxy            string | URL | { url, headers, respectNoProxy }
//   proxy.url        ProxyAgent uri; credentials in it become Basic auth
//   proxy.headers    sent to the proxy. A Proxy-Authorization one is passed as
//                    the agent's `token`, which wins over credentials in the URL
//   tls              requestTls, the TLS session with the origin inside the
//                    tunnel; and, when the proxy url is https:, proxyTls as
//                    well, the TLS session with the proxy. The bundle sets
//                    both meanings at once: its https egress proxy route
//                    sends `tls: { ...tls, rejectUnauthorized: true }`, and
//                    a CA in that tls must verify the proxy too
//   respectNoProxy   absent/false: the proxy is used whatever NO_PROXY says.
//                    The bundle already applies NO_PROXY before it attaches a
//                    proxy, and sets `false` for the one proxy that must
//                    never be skipped. true: a URL that NO_PROXY names goes
//                    direct, matched like undici's EnvHttpProxyAgent.
//   http: origins    sent to the proxy as an absolute-form request, not through
//                    CONNECT (proxyTunnel: false), as Bun and curl do. https:
//                    origins use CONNECT.
//
// Agents are keyed by route (proxy url, proxy headers, tls) and a request with
// a known route reuses that agent's connections. A new route (a changed
// setting, a refreshed proxy token) builds a new agent. Up to four are kept,
// so two proxies in use side by side (an env proxy and a session's own) do not
// rebuild each other's tunnels on every request; the least recently used one
// beyond that is closed, which lets the requests already on it finish first.
// A close that fails is reported with process.emitWarning, never dropped.
//
// undici comes from the package's own dependencies and is loaded on the first
// proxied request, so a build without it starts, and the request that needs it
// fails with the resolution error.
//
// Not covered: `tls` on a request without `proxy` (mutual TLS and a custom CA
// for direct connections) and `unix` (ANTHROPIC_UNIX_SOCKET) are Bun-only as
// well and are still ignored by Node.

import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

const INSTALLED = Symbol.for('cometix.fork.fetchProxy');

const loadUndiciProxyAgent = () => createRequire(import.meta.url)('undici').ProxyAgent;

const warnCloseFailure = (error) => {
  process.emitWarning(`closing the evicted fetch proxy agent failed: ${error?.message ?? error}`, {
    type: 'FetchProxyWarning',
    code: 'CLAUDE_CODE_FORK_FETCH_PROXY_CLOSE',
    detail: error?.stack,
  });
};

// NO_PROXY the way undici's EnvHttpProxyAgent reads it: entries split on
// commas and whitespace, `host[:port]`, a leading `.` or `*.` ignored, a host
// matches itself and its subdomains, `*` matches everything.
export function noProxyMatches(url, noProxy = process.env.no_proxy ?? process.env.NO_PROXY ?? '') {
  const entries = String(noProxy).split(/[,\s]+/).filter(Boolean);
  if (entries.length === 0) return false;
  const { hostname, port, protocol } = new URL(url);
  const host = hostname.toLowerCase();
  const effectivePort = Number(port) || (protocol === 'https:' ? 443 : 80);
  return entries.some((entry) => {
    if (entry === '*') return true;
    const withPort = /^(.+):(\d+)$/.exec(entry);
    if (withPort && Number(withPort[2]) !== effectivePort) return false;
    const name = (withPort ? withPort[1] : entry).replace(/^\*?\./, '').toLowerCase();
    return host === name || host.endsWith(`.${name}`);
  });
}

function describeRoute(proxy, tls) {
  const spec = typeof proxy === 'object' && !(proxy instanceof URL) ? proxy : { url: proxy };
  if (spec.url == null || spec.url === '') throw new TypeError('fetch: the proxy option has no url');
  const uri = String(spec.url);
  return {
    respectNoProxy: spec.respectNoProxy,
    route: {
      uri,
      // Headers lowercases the names and takes a plain object, an array of
      // pairs or another Headers alike.
      headers: Object.fromEntries(new Headers(spec.headers ?? undefined)),
      requestTls: tls ? { ...tls } : undefined,
      proxyTls: tls && URL.parse(uri)?.protocol === 'https:' ? { ...tls } : undefined,
    },
  };
}

const requestUrl = (input) => (typeof input === 'object' && input !== null && 'url' in input ? input.url : String(input));

// `originalFetch` is wrapped; `loadProxyAgent` returns the ProxyAgent class
// and runs only when a request needs it; `onCloseError` receives a failure to
// close an evicted agent; `maxAgents` is how many routes keep an agent.
export function createProxyFetch(originalFetch, { loadProxyAgent = loadUndiciProxyAgent, onCloseError = warnCloseFailure, maxAgents = 4 } = {}) {
  const agents = []; // { route, dispatcher }, least recently used first

  const retire = async (dispatcher) => {
    try {
      await dispatcher.close();
    } catch (error) {
      onCloseError(error);
    }
  };

  const dispatcherFor = (route) => {
    const at = agents.findIndex((agent) => isDeepStrictEqual(agent.route, route));
    if (at !== -1) {
      const [hit] = agents.splice(at, 1);
      agents.push(hit);
      return hit.dispatcher;
    }
    const ProxyAgent = loadProxyAgent();
    const { 'proxy-authorization': token, ...headers } = route.headers;
    const dispatcher = new ProxyAgent({
      uri: route.uri,
      headers,
      token,
      requestTls: route.requestTls,
      proxyTls: route.proxyTls,
      proxyTunnel: false,
    });
    agents.push({ route, dispatcher });
    if (agents.length > maxAgents) void retire(agents.shift().dispatcher);
    return dispatcher;
  };

  return async function fetch(input, init) {
    if (!init?.proxy || init.dispatcher) return originalFetch(input, init);
    const { proxy, tls, ...rest } = init;
    const { route, respectNoProxy } = describeRoute(proxy, tls);
    if (respectNoProxy === true && noProxyMatches(requestUrl(input))) return originalFetch(input, init);
    return originalFetch(input, { ...rest, dispatcher: dispatcherFor(route) });
  };
}

export function installFetchProxy(target = globalThis, options) {
  const original = target.fetch;
  if (typeof original !== 'function') throw new TypeError('fork-fetch-proxy: there is no fetch to wrap');
  if (original[INSTALLED]) return original;
  const wrapped = createProxyFetch(original, options);
  Object.defineProperty(wrapped, INSTALLED, { value: true });
  target.fetch = wrapped;
  return wrapped;
}

installFetchProxy();
