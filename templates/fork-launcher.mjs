#!/usr/bin/env node
// Launcher written over the split build's entry by scripts/fork-patches.mjs.
// The real entry sits beside it as cli-entry.js.
//
// Since 2.1.327 Claude Code scans every plugin hooks module in the main
// process with vm.SourceTextModule before handing it to the hooks worker.
// Node only exposes that class under --experimental-vm-modules, and a
// package's bin cannot pass node flags, so without them every hooks module
// that contains a "/" (a regex or a division) is refused:
//
//   this build cannot ask the JavaScript engine how it reads a "/" in this
//   file, so it cannot load it (SourceTextModule is not a constructor)
//
// When the class is missing the launcher restarts Node with the flags. On
// POSIX process.execve replaces the process, so the PID that background
// sessions and the daemon record stays the same. Windows has no execve: a
// child runs with inherited stdio and its exit status is passed through.
//
// Only this file is loaded before the restart, never the bundle, so the
// restart costs one bare Node start.

import vm from 'node:vm';

const REEXEC = 'CLAUDE_CODE_FORK_VM_REEXEC';
const FLAGS = ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning'];

async function start() {
  if (typeof vm.SourceTextModule === 'function') {
    // Children the session starts with a plain `node cli.js` must be free to
    // restart in turn, so the marker does not outlive this check.
    delete process.env[REEXEC];
    // The fork's runtime shims (written by scripts/fork-patches.mjs), then
    // the bundle itself.
    await import('./fork-runtime.mjs');
    await import('./cli-entry.js');
    return;
  }
  if (process.env[REEXEC]) {
    throw new Error('vm.SourceTextModule is still missing after restarting Node with --experimental-vm-modules');
  }

  const args = [...process.execArgv, ...FLAGS, process.argv[1], ...process.argv.slice(2)];
  const env = { ...process.env, [REEXEC]: '1' };
  // Windows defines process.execve but throws when it is called. Elsewhere it
  // replaces the process before its experimental-feature warning, which is
  // only printed on the next tick, gets the chance to appear.
  if (process.platform !== 'win32' && typeof process.execve === 'function') {
    try {
      process.execve(process.execPath, [process.argv0, ...args], env);
      return;
    } catch (error) {
      // Not fatal: a child process does the same job, with its own PID.
      console.error(`claude: execve failed (${error.message}); starting a child process instead`);
    }
  }

  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { constants } = await import('node:os');
  const child = spawn(process.execPath, args, { argv0: process.argv0, env, stdio: 'inherit' });
  // Signals from the terminal (Ctrl+C, Ctrl+Break, hangup) reach the whole
  // console or process group, so the child already has them; listening only
  // keeps this process alive meanwhile. SIGTERM is aimed at this PID alone
  // and is passed on.
  const signals = process.platform === 'win32'
    ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']
    : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const forward = (signal) => {
    if (signal === 'SIGTERM') child.kill(signal);
  };
  for (const signal of signals) process.on(signal, forward);
  const [code, signal] = await once(child, 'exit');
  for (const signal of signals) process.removeListener(signal, forward);
  process.exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
}

start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
