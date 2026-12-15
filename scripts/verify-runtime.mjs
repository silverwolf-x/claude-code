#!/usr/bin/env node
// Smoke-tests an installed Claude Code the way a user first meets it, in an
// interactive session (a pty) on a throwaway home. No login and no prompt, so
// no request to the API is ever made.
//
//   node scripts/verify-runtime.mjs <path to the installed cli.js>
//
// Two sessions, each on its own empty home:
//
//   fresh home   The onboarding screen has to come up. That is all a session
//                can show before the workspace is trusted: Claude Code loads no
//                plugin hooks module until then, so this session cannot see a
//                hooks-module failure.
//
//   hooks module A local plugin whose hooks module holds a regex and a
//                division is loaded through --plugin-dir, in a workspace the
//                config already trusts. Since 2.1.327 the main process scans
//                every hooks module with vm.SourceTextModule, which Node only
//                has under --experimental-vm-modules, and refuses any module
//                with a "/" in it without that class. The debug log has to say
//                the module loaded AND that its session.start hook ran, so a
//                session that never reached the module (an untrusted
//                workspace, a plugin directory that was not found) fails the
//                check instead of passing it.
//
// `claude plugin validate` cannot stand in for the second session: its check
// runs in a child that answers "no-runtime" under Node.
//
// The pty is `script` on Linux (always installed there) and the package's own
// node-pty elsewhere. On Windows the launcher starts Node through a child
// process instead of replacing it, so that leg is the only one that runs that
// path.
//
// Cost: each session polls its debug log and screen every POLL_MS until the
// oracle answers or TIMEOUT_MS passes, so O(P * (L + S)) time for P polls
// (about 10 when the session is healthy, at most TIMEOUT_MS / POLL_MS), L the
// log size and S the screen text; O(L + S) space.

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const POLL_MS = 200;
const TIMEOUT_MS = 60_000;
const EXIT_GRACE_MS = 5_000;

const PLUGIN = 'ci-smoke';
// What the plugin's session.start hook shows through $.ui.status: 84 / 2.
const STATUS = '42';

// Written to the plugin on every run, never kept in the repository: Claude
// Code lays its type files into the plugin folder when it loads it.
const PLUGIN_FILES = {
  '.claude-plugin/plugin.json': JSON.stringify({
    name: PLUGIN,
    version: '0.1.0',
    description: 'CI smoke test: a hooks module with a regex and a division',
  }),
  'hooks/hooks.json': JSON.stringify({ modules: ['./register.ts'] }),
  'hooks/register.ts': `import type { Register } from 'claude-code'

const DIGITS = /\\d+/

export const register: Register = on => {
  const half = (n: number) => n / 2
  on('session.start', ($, e, next) => {
    $.ui.status(DIGITS.test('42') ? \`ok \${half(84)}\` : 'no')
    return next(e)
  })
}
`,
};

const FAILED_TO_LOAD = /hooks module \S+ failed to load[^\n]*/;
const DID_NOT_LOAD = /hooks module did not load[^\n]*/;
const TRUST_GATE = /hooks modules not loaded until workspace trust is accepted[^\n]*/;

// Terminal escape sequences out, so patterns match what a person reads.
export function stripTerminal(text) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<=>]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\x1b[=>]/g, '');
}

// A judge answers { state: 'pass' | 'fail' | 'wait', detail } for what the
// session has shown so far: `screen` is its stripped terminal output, `log`
// its debug log.

function loadFailure({ screen, log }) {
  return log.match(FAILED_TO_LOAD)?.[0] ?? screen.match(DID_NOT_LOAD)?.[0];
}

export function judgeFreshHome({ screen, log }) {
  const failure = loadFailure({ screen, log });
  if (failure) return { state: 'fail', detail: failure };
  if (screen.includes('could not start')) return { state: 'fail', detail: 'the screen says "could not start"' };
  if (screen.includes('Welcome')) return { state: 'pass', detail: 'the welcome screen came up' };
  return { state: 'wait' };
}

export function judgeHooksModule({ screen, log }) {
  const failure = loadFailure({ screen, log });
  if (failure) return { state: 'fail', detail: failure };
  const gate = log.match(TRUST_GATE)?.[0];
  if (gate) {
    return { state: 'fail', detail: `the workspace trust seeded in .claude.json was not honoured, so no hooks module was tried: ${gate}` };
  }
  const loaded = log.includes(`hooks module ${PLUGIN}@inline loaded`);
  const ran = log.includes(`$.ui.status (${PLUGIN}): ok ${STATUS}`);
  if (loaded && ran) return { state: 'pass', detail: 'the hooks module loaded and its session.start hook ran' };
  return { state: 'wait' };
}

export function shellQuote(word) {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

// A terminal for the session: { output(), exit(), error(), kill() }.
function openTerminal({ file, args, cwd, env, cli }) {
  let output = '';
  let exit;
  let error;

  if (process.platform === 'linux') {
    // The child's stdin stays an open pipe, as `{ sleep 20; } | script` does:
    // a closed one would send it an end-of-file. With no terminal on stdin
    // script has no size to give the pty, so the command sets one, the size
    // the other platforms use. Killing script closes the pty, which hangs up
    // the session under it.
    const command = `stty cols 120 rows 40 && exec ${[file, ...args].map(shellQuote).join(' ')}`;
    const child = spawn('script', ['-qfec', command, '/dev/null'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
    child.on('error', (e) => { error = e; });
    child.on('close', (code, signal) => { exit = { code, signal }; });
    return { output: () => output, exit: () => exit, error: () => error, kill: () => child.kill('SIGKILL') };
  }

  // From the real path, as Node resolves the package's own requires: a pnpm
  // install reaches the package through a symlink, and its dependencies sit
  // beside the target, not beside the link.
  const nodePty = createRequire(join(realpathSync(dirname(cli)), 'package.json'))('node-pty');
  const pty = nodePty.spawn(file, args, { name: 'xterm-256color', cols: 120, rows: 40, cwd, env });
  pty.onData((chunk) => { output += chunk; });
  pty.onExit((e) => { exit = { code: e.exitCode, signal: e.signal }; });
  return {
    output: () => output,
    exit: () => exit,
    error: () => error,
    kill: () => {
      try {
        pty.kill();
      } catch (e) {
        // Already gone; anything else is worth knowing.
        if (exit === undefined) throw e;
      }
    },
  };
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function readLog(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
}

// Claude Code's own variables out of the environment, so a runner's or a
// developer's login, key or endpoint cannot change what a fresh home shows.
// NODE_OPTIONS goes too: with --experimental-vm-modules in it the launcher
// would have nothing to restart for, and a broken launcher would pass.
// Telemetry, update checks and the like stay off: the sessions make no
// request that the check does not need, and what they load cannot depend on
// an answer from the network.
function sessionEnv({ home, config }) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(ANTHROPIC_|CLAUDE|NODE_OPTIONS$)/i.test(name)) env[name] = value;
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    TERM: 'xterm-256color',
  };
}

async function runSession({ cli, name, judge, seed }) {
  const root = mkdtempSync(join(tmpdir(), 'cc-verify-'));
  const home = join(root, 'home');
  const config = join(home, 'config');
  const work = join(root, 'work');
  const plugin = join(root, 'plugin');
  const logPath = join(root, 'debug.log');
  mkdirSync(config, { recursive: true });
  mkdirSync(work);

  const args = [cli, `--debug-file=${logPath}`];
  if (seed) {
    for (const [file, text] of Object.entries(PLUGIN_FILES)) {
      mkdirSync(dirname(join(plugin, file)), { recursive: true });
      writeFileSync(join(plugin, file), text);
    }
    // Onboarding done, the workspace trusted. The key is the path with forward
    // slashes, which is how Claude Code spells it on Windows too.
    const key = (path) => path.replaceAll('\\', '/');
    const projects = {};
    for (const dir of new Set([work, realpathSync.native(work)])) projects[key(dir)] = { hasTrustDialogAccepted: true };
    writeFileSync(join(config, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects }));
    args.push('--plugin-dir', plugin);
  }

  const started = Date.now();
  const term = openTerminal({ file: process.execPath, args, cwd: work, env: sessionEnv({ home, config }), cli });
  try {
    for (;;) {
      // Exit state first: whatever the session wrote before it ended is then
      // already in the view the judge gets.
      const exit = term.exit();
      const error = term.error();
      const view = { screen: stripTerminal(term.output()), log: readLog(logPath) };
      const verdict = judge(view);
      const done = verdict.state !== 'wait';
      let result = verdict;
      if (!done && error) result = { state: 'fail', detail: `could not start the terminal: ${error.message}` };
      else if (!done && exit) result = { state: 'fail', detail: `Claude Code exited (code ${exit.code}, signal ${exit.signal}) before the check could pass` };
      else if (!done && Date.now() - started > TIMEOUT_MS) result = { state: 'fail', detail: `nothing conclusive within ${TIMEOUT_MS / 1000} s` };
      if (result.state !== 'wait') return { name, ...result, ms: Date.now() - started, view };
      await sleep(POLL_MS);
    }
  } finally {
    term.kill();
    const until = Date.now() + EXIT_GRACE_MS;
    while (!term.exit() && !term.error() && Date.now() < until) await sleep(50);
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      console.warn(`warning: could not remove ${root}: ${e.message}`);
    }
  }
}

function dump({ screen, log }) {
  const interesting = log
    .split('\n')
    .filter((line) => /failed to load|did not load|workspace trust|ci-smoke/.test(line))
    .slice(0, 12);
  return [
    '--- screen (tail) ---',
    screen.slice(-3000),
    `--- debug log (${log.length} chars; lines naming the plugin, a hooks-module failure or the trust gate) ---`,
    ...interesting.map((line) => line.slice(0, 600)),
  ].join('\n');
}

async function main() {
  const [arg] = process.argv.slice(2);
  if (!arg) {
    console.error('usage: node scripts/verify-runtime.mjs <path to the installed cli.js>');
    return 2;
  }
  const cli = resolve(arg);

  const checks = [
    { name: 'fresh home shows the welcome screen', judge: judgeFreshHome, seed: false },
    { name: 'plugin hooks module loads and runs', judge: judgeHooksModule, seed: true },
  ];
  let failed = 0;
  for (const check of checks) {
    const result = await runSession({ cli, ...check });
    const seconds = (result.ms / 1000).toFixed(1);
    if (result.state === 'pass') {
      console.log(`ok   ${result.name} (${seconds} s): ${result.detail}`);
    } else {
      failed++;
      console.log(`FAIL ${result.name} (${seconds} s): ${result.detail}`);
      console.log(dump(result.view));
    }
  }
  return failed === 0 ? 0 : 1;
}

// Run only as the program, not when a test imports the judges. Both sides are
// real paths: Node resolves the module's URL through links, argv[1] is as typed,
// and a mismatch must not end in a run that checked nothing and exited 0.
const isProgram = process.argv[1] !== undefined && realpathSync.native(fileURLToPath(import.meta.url)) === realpathSync.native(resolve(process.argv[1]));
if (isProgram) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
