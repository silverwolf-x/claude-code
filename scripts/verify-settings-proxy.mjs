#!/usr/bin/env node
// Smoke test for F3 (templates/fork-fetch-proxy.mjs): a proxy configured in
// Claude Code's settings must carry the model request.
//
//   node scripts/verify-settings-proxy.mjs <path to an installed cli.js>
//
// Everything is local. A mock Messages API stands in for Anthropic, ANTHROPIC_BASE_URL
// points at it, and `claude -p` runs against a scratch config dir whose
// settings.json sets HTTP_PROXY/HTTPS_PROXY to a recording proxy. The launching
// environment carries a different proxy, which must see nothing: the settings
// value wins, as it does under Bun. The request counts only if the mock
// received it from the settings proxy.
//
// Two runs: an http origin (the proxy gets an absolute-form request) and,
// when openssl can make a throwaway certificate, an https origin (the proxy
// gets CONNECT). A build whose fetch ignores `proxy` sends the request
// straight to the origin and fails both.

import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const host = '127.0.0.1';
const cliArg = process.argv[2];
if (!cliArg) {
  console.error('usage: node scripts/verify-settings-proxy.mjs <path to an installed cli.js>');
  process.exit(2);
}
const cli = resolve(cliArg);

// A build whose F3 pass was skipped ships without the shim, by the policy in
// scripts/fork-patches.mjs, and must not be held back here either: the skip
// was already reported at build time. fork-runtime.mjs itself is written by
// F1, which never skips, so a missing one is an error.
const forkRuntime = await readFile(join(dirname(cli), 'fork-runtime.mjs'), 'utf8');
if (!forkRuntime.includes('"./fork-fetch-proxy.mjs"')) {
  const why = 'F3 was skipped at build time: fork-runtime.mjs does not load fork-fetch-proxy.mjs';
  console.log(`skipped: ${why}`);
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning title=Settings proxy not checked::${why}`);
  process.exit(0);
}

const MESSAGE = {
  id: 'msg_proxy_smoke', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn',
  stop_sequence: null, content: [{ type: 'text', text: 'proxy smoke passed' }], usage: { input_tokens: 1, output_tokens: 1 },
};
const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
const STREAM = [
  sse('message_start', { message: { ...MESSAGE, content: [], stop_reason: null } }),
  sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'proxy smoke passed' } }),
  sse('content_block_stop', { index: 0 }),
  sse('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
  sse('message_stop', {}),
].join('');

async function scenario(scheme, tls) {
  const servers = [];
  const sockets = new Set();
  const seen = []; // what the mock received: { path, via }
  const viaTunnel = new Set(); // local ports of the proxy's connections to the origin
  const counts = { forwards: 0, connects: 0, shell: 0 };
  const root = await mkdtemp(join(tmpdir(), 'cc-settings-proxy-'));
  const listen = async (server) => {
    servers.push(server);
    server.on('connection', (s) => { sockets.add(s); s.once('close', () => sockets.delete(s)); });
    server.listen(0, host);
    await once(server, 'listening');
    return server.address().port;
  };

  try {
    const onRequest = (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c)).on('end', () => {
        const isModel = req.method === 'POST' && new URL(req.url, 'http://x').pathname === '/v1/messages';
        const via = req.headers['x-via-settings-proxy'] ? 'settings proxy' : viaTunnel.has(req.socket.remotePort) ? 'settings proxy' : 'direct';
        seen.push({ path: req.url, via, model: isModel });
        if (!isModel) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"mock"}}'); return; }
        const streaming = JSON.parse(Buffer.concat(chunks).toString() || '{}').stream === true;
        res.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json' });
        res.end(streaming ? STREAM : JSON.stringify(MESSAGE));
      });
    };
    const origin = tls ? createHttpsServer(tls, onRequest) : createHttpServer(onRequest);
    const originPort = await listen(origin);

    // The proxy from settings.json. https origins: CONNECT, tunnelled to the
    // origin. http origins: an absolute-form request, forwarded with a marker.
    const settingsProxy = createHttpServer((req, res) => {
      counts.forwards++;
      const target = new URL(req.url);
      const { 'proxy-connection': _c, ...headers } = req.headers;
      const up = httpRequest({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: { ...headers, 'x-via-settings-proxy': '1' } }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      // A forward that fails is answered 502 and shows up in the report as a
      // request that never reached the mock.
      up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.on('error', () => up.destroy());
      req.pipe(up);
    }).on('connect', (req, socket) => {
      counts.connects++;
      if (req.url !== `${host}:${originPort}`) { socket.end('HTTP/1.1 502 Unexpected destination\r\n\r\n'); return; }
      const target = connect(originPort, host, () => {
        viaTunnel.add(target.localPort);
        target.once('close', () => viaTunnel.delete(target.localPort));
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        socket.pipe(target).pipe(socket);
      });
      sockets.add(target);
      target.on('error', () => socket.destroy());
      socket.on('error', () => target.destroy());
      socket.on('close', () => target.destroy());
    });
    const settingsPort = await listen(settingsProxy);

    // The proxy in the launching environment; anything it sees is a failure.
    const shellProxy = createHttpServer((_req, res) => { counts.shell++; res.writeHead(502).end(); })
      .on('connect', (_req, socket) => { counts.shell++; socket.end('HTTP/1.1 502 Wrong proxy\r\n\r\n'); });
    const shellPort = await listen(shellProxy);

    const proxyUrl = `http://${host}:${settingsPort}`;
    await writeFile(join(root, 'settings.json'), JSON.stringify({ env: { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl } }));

    // Start from the real environment (Windows needs SYSTEMROOT and friends),
    // minus anything that could steer the run.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:(?:all|https?|no)_proxy|anthropic_.*|claude.*|node_extra_ca_certs)$/i.test(k)));
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: root,
      ANTHROPIC_API_KEY: 'local-proxy-smoke-key',
      ANTHROPIC_BASE_URL: `${scheme}://${host}:${originPort}`,
      HTTP_PROXY: `http://${host}:${shellPort}`,
      HTTPS_PROXY: `http://${host}:${shellPort}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      ...(tls && { NODE_EXTRA_CA_CERTS: tls.certPath }),
    });
    const run = promisify(execFile)(process.execPath, [cli, '-p', 'Proxy smoke test', '--model', 'sonnet', '--output-format', 'text'], {
      cwd: root, env, timeout: 60000, encoding: 'utf8',
    });
    run.child.stdin.end();
    let result;
    try {
      result = await run;
    } catch (error) {
      throw new Error(`${scheme}: claude -p failed (${error.code ?? error.signal}): ${error.stderr || error.stdout || error.message}\nrequests the mock saw: ${JSON.stringify(seen)}`);
    }

    const model = seen.filter((r) => r.model);
    const report = `requests the mock saw: ${JSON.stringify(seen)}; settings proxy: ${counts.forwards} forwards, ${counts.connects} connects; launcher proxy: ${counts.shell}`;
    assert.ok(model.length > 0, `${scheme}: no model request reached the mock. ${report}`);
    assert.ok(model.every((r) => r.via === 'settings proxy'), `${scheme}: the model request did not go through the settings proxy. ${report}`);
    assert.equal(counts.shell, 0, `${scheme}: the launcher environment's proxy was used. ${report}`);
    assert.equal(result.stdout.trim(), 'proxy smoke passed', `${scheme}: unexpected output. ${report}`);
    console.log(`ok ${scheme}: ${model.length} model request(s) arrived through the settings proxy (${scheme === 'https' ? `${counts.connects} CONNECT` : `${counts.forwards} absolute-form`}); the launcher's proxy saw ${counts.shell}`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
    await rm(root, { recursive: true, force: true });
  }
}

async function throwawayCertificate() {
  const dir = await mkdtemp(join(tmpdir(), 'cc-settings-proxy-cert-'));
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  // A config of our own: Git for Windows' openssl looks for its default one at
  // a build-machine path that does not exist.
  const configPath = join(dir, 'openssl.cnf');
  await writeFile(configPath, '[req]\ndistinguished_name = dn\n[dn]\n');
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${host}`,
    '-addext', `subjectAltName=IP:${host}`, '-config', configPath, '-keyout', keyPath, '-out', certPath],
  { stdio: 'pipe', timeout: 20000, encoding: 'utf8' });
  if (made.error || made.status !== 0) {
    await rm(dir, { recursive: true, force: true });
    return { dir, reason: made.error?.message ?? made.stderr };
  }
  return { dir, certPath, key: await readFile(keyPath), cert: await readFile(certPath) };
}

// Both runs happen even if the first fails, so one report shows which routes
// are broken; any failure still ends the process with status 1.
async function attempt(scheme, tls) {
  try {
    await scenario(scheme, tls);
  } catch (error) {
    console.error(`FAIL ${error.message}`);
    process.exitCode = 1;
  }
}

await attempt('http');
const cert = await throwawayCertificate();
try {
  if (cert.cert) await attempt('https', cert);
  else {
    // CONNECT is the route the real API takes; CI must not go green without it.
    const why = `https not run: openssl could not make a certificate (${String(cert.reason).trim().split('\n')[0]})`;
    if (process.env.CI) { console.error(`FAIL ${why}`); process.exitCode = 1; } else console.log(`skipped: ${why}`);
  }
} finally {
  await rm(cert.dir, { recursive: true, force: true });
}
