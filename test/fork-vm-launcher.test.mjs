import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { installVmLauncher, patchForkTree, ENTRY_MODULE, RUNTIME_MODULE } from '../scripts/fork-patches.mjs';

// ──────────────────────────────────────────────
//  F1: the launcher gives the main process vm.SourceTextModule, which
//  2.1.327+ needs to scan plugin hooks modules before they load.
// ──────────────────────────────────────────────

// Stands in for the bundle's entry: reports what the process it runs in has.
const ENTRY = `#!/usr/bin/env node
import vm from 'node:vm';
console.log(JSON.stringify({
  stm: typeof vm.SourceTextModule,
  args: process.argv.slice(2),
  argv1: process.argv[1],
  marker: process.env.CLAUDE_CODE_FORK_VM_REEXEC ?? null,
}));
process.exitCode = Number(process.env.FIXTURE_EXIT ?? 0);
`;

let root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-fork-launcher-'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'cli.js'), ENTRY);
  // fork-runtime.mjs imports the polyfill first; a stub stands in for it.
  await writeFile(join(root, 'bun-polyfill.mjs'), 'globalThis.__forkPolyfillLoaded = true;\n');
  await patchForkTree({ extractDir: root, entryRel: 'cli.js', passes: [] });
});
after(() => rm(root, { recursive: true, force: true }));

const run = (args = [], { env = {}, nodeArgs = [] } = {}) => {
  const res = spawnSync(process.execPath, [...nodeArgs, join(root, 'cli.js'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_FORK_VM_REEXEC: '', ...env },
  });
  return { ...res, out: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null };
};

test('F1: the entry moves aside and the launcher takes its name', async () => {
  assert.equal(await readFile(join(root, ENTRY_MODULE), 'utf8'), ENTRY);
  assert.match(await readFile(join(root, 'cli.js'), 'utf8'), /^#!\/usr\/bin\/env node\n/);
});

test('F1: a plain node start reaches the entry with SourceTextModule', () => {
  const { status, stderr, out } = run(['a', 'b c', '--flag']);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  assert.equal(out.stm, 'function');
  assert.deepEqual(out.args, ['a', 'b c', '--flag']);
  // Background sessions respawn process.argv[1]: it must stay the launcher.
  assert.equal(out.argv1, join(root, 'cli.js'));
  // Children the session starts must be free to restart again.
  assert.equal(out.marker, null);
});

// Stands in for a long session: records its PID, then waits to be ended.
const LONG_ENTRY = `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.FIXTURE_PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`;

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};

test('F1: killing the launcher outright ends the session too', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-fork-launcher-kill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(join(dir, 'cli.js'), LONG_ENTRY);
  await writeFile(join(dir, 'bun-polyfill.mjs'), '');
  await patchForkTree({ extractDir: dir, entryRel: 'cli.js', passes: [] });
  const pidFile = join(dir, 'session.pid');
  const launcher = spawn(process.execPath, [join(dir, 'cli.js')], {
    stdio: 'ignore', env: { ...process.env, CLAUDE_CODE_FORK_VM_REEXEC: '', FIXTURE_PID_FILE: pidFile },
  });
  let session = 0;
  for (let i = 0; i < 100 && !session; i++) {
    await delay(100);
    session = Number(await readFile(pidFile, 'utf8').catch((error) => { if (error.code === 'ENOENT') return 0; throw error; }));
  }
  assert.ok(session > 0, 'the session never started');
  // SIGKILL on POSIX, TerminateProcess on Windows: no handler in the launcher
  // runs. POSIX keeps one PID through execve. On Windows the session is a
  // child, and libuv puts every non-detached child in a job object that ends
  // it when the launcher's handle to the job closes.
  launcher.kill('SIGKILL');
  for (let i = 0; i < 80 && alive(session); i++) await delay(100);
  const left = alive(session);
  if (left) process.kill(session, 'SIGKILL');
  assert.equal(left, false, `session ${session} outlived its launcher`);
});

test('F1: the exit status of the restarted process is passed through', () => {
  const { status, stderr } = run([], { env: { FIXTURE_EXIT: '7' } });
  assert.equal(status, 7, stderr);
});

test('F1: started with the flag already, the entry runs in this process', () => {
  const { status, stderr, out } = run(['x'], { nodeArgs: ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning'] });
  assert.equal(status, 0, stderr);
  assert.equal(out.stm, 'function');
  assert.deepEqual(out.args, ['x']);
});

test('F1: a restart that still lacks the class fails loudly instead of looping', () => {
  const { status, stderr, out } = run([], { env: { CLAUDE_CODE_FORK_VM_REEXEC: '1' } });
  assert.equal(status, 1);
  assert.equal(out, null);
  assert.match(stderr, /SourceTextModule is still missing/);
});

test('F1: fork-runtime.mjs loads the polyfill before the entry', async () => {
  assert.equal(await readFile(join(root, RUNTIME_MODULE), 'utf8'),
    '// Written by scripts/fork-patches.mjs.\nimport "./bun-polyfill.mjs";\n');
});

test('F1: patching the same tree twice is refused', async () => {
  await assert.rejects(installVmLauncher({ extractDir: root, entryRel: 'cli.js' }), /patched twice/);
});
