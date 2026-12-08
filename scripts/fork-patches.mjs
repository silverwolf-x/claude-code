import { readFile, readdir, rename, writeFile, chmod, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflowsPass } from './fork/workflows.mjs';
import { headlessChannels } from './fork/headless-channels.mjs';
import { fetchProxy } from './fork/fetch-proxy.mjs';

import { codeMode } from './fork/code-mode.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const TEMPLATES = join(__dirname, '..', 'templates');

// ──────────────────────────────────────────────
//  Fork patches (split-ESM builds)
//
//  What this fork adds on top of the upstream pipeline, run as one pass over
//  the tree patchSplitEsm has already rewritten. Kept out of the upstream
//  files on purpose: the release branch is rebased onto upstream every week,
//  and changes threaded through esm-chunk-patch.mjs or bun-polyfill.js would
//  turn each rebase into a conflict that stops the unattended build.
//
//  Each addition is a module under scripts/fork/ registered in FORK_PASSES
//  below. A pass that finds its marker but cannot place its edit throws.
//
//  What a throw does depends on who pays for it. F1 is not anchored on the
//  bundle's code and its failure is a real fault, so it stops the build. The
//  registered passes track minified shapes that move with every upstream
//  release, and each adds something upstream's Node port lacks, so one of
//  them falling out of step must not hold back the weekly release: the pass
//  is skipped whole — none of its edits and not its runtime shim, never a
//  partial patch — and the skip is reported as `[!!] <id> … SKIPPED — <why>`,
//  plus a GitHub Actions warning annotation when running there. FORK_PATCHES_STRICT=1 turns skips
//  back into failures, for local work on a pass.
//
//  A pass object:
//    id        short id shown in the report, e.g. 'F2'
//    title     one line for the report
//    run(ctx)  patches the tree; returns a one-line summary string.
//              ctx = { extractDir, entryRel, files, read(rel), write(rel, code), version }
//              `files` lists every .js module (relative paths). read/write
//              go through a cache, so passes see each other's edits.
//    runtime   optional template file name (templates/<name>) copied next to
//              the entry and imported by fork-runtime.mjs before the bundle
//              starts. Runtime shims live here, not in bun-polyfill.js.
// ──────────────────────────────────────────────

// Registered fork passes, applied in order after F1.
export const FORK_PASSES = [
  workflowsPass,
  headlessChannels,
  fetchProxy,
  codeMode,
];

// F1: the real entry moves aside and a launcher takes its name, so the bin
// npm links keeps pointing at the right file. See templates/fork-launcher.mjs.
export const ENTRY_MODULE = 'cli-entry.js';
export const RUNTIME_MODULE = 'fork-runtime.mjs';
const LAUNCHER_TEMPLATE = join(TEMPLATES, 'fork-launcher.mjs');

export async function installVmLauncher({ extractDir, entryRel }) {
  const entryPath = join(extractDir, entryRel);
  const movedPath = join(dirname(entryPath), ENTRY_MODULE);
  if (existsSync(movedPath)) {
    throw new Error(`F1: ${ENTRY_MODULE} already exists next to ${entryRel}; the tree was patched twice`);
  }
  await rename(entryPath, movedPath);
  await writeFile(entryPath, await readFile(LAUNCHER_TEMPLATE, 'utf8'));
  await chmod(entryPath, 0o755);
  return { launcher: entryRel, entry: ENTRY_MODULE };
}

// Puts the entry back over the launcher.
async function uninstallVmLauncher({ extractDir, entryRel }) {
  const entryPath = join(extractDir, entryRel);
  await rename(join(dirname(entryPath), ENTRY_MODULE), entryPath);
}

// fork-runtime.mjs: loaded by the launcher right before the entry, in the
// process that runs the bundle. The polyfill comes first so runtime shims
// can wrap what it defines; the entry's own import of it is then a cache hit.
export async function writeRuntimeModule({ extractDir, entryRel, runtimes }) {
  const dir = dirname(join(extractDir, entryRel));
  const lines = ['// Written by scripts/fork-patches.mjs.', 'import "./bun-polyfill.mjs";'];
  for (const name of runtimes) {
    await copyFile(join(TEMPLATES, name), join(dir, name));
    lines.push(`import "./${name}";`);
  }
  await writeFile(join(dir, RUNTIME_MODULE), lines.join('\n') + '\n');
  return runtimes;
}

async function listJsFiles(dir, base = dir, acc = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await listJsFiles(full, base, acc);
    else if (entry.name.endsWith('.js')) acc.push(relative(base, full));
  }
  return acc;
}

export async function patchForkTree({
  extractDir, entryRel, version = null, passes = FORK_PASSES,
  strict = process.env.FORK_PATCHES_STRICT === '1',
}) {
  const report = [];
  const launcher = await installVmLauncher({ extractDir, entryRel });
  report.push({ id: 'F1', title: 'VM Modules launcher', status: 'OK', summary: `${launcher.launcher} → ${launcher.entry}` });

  const files = await listJsFiles(extractDir);
  // Edits that stand: what passes before this one wrote.
  const committed = new Map();
  const originals = new Map();
  const load = async (rel) => {
    if (committed.has(rel)) return committed.get(rel);
    if (!originals.has(rel)) originals.set(rel, await readFile(join(extractDir, rel), 'utf8'));
    return originals.get(rel);
  };

  const runtimes = [];
  for (const pass of passes) {
    // Each pass writes into its own stage, taken over only if it returns, so
    // a pass that throws halfway leaves no edit behind.
    const stage = new Map();
    const ctx = {
      extractDir, entryRel: join(dirname(entryRel), ENTRY_MODULE), files, version,
      read: async (rel) => (stage.has(rel) ? stage.get(rel) : load(rel)),
      write: (rel, code) => { stage.set(rel, code); },
    };
    let summary;
    try {
      summary = await pass.run(ctx);
    } catch (error) {
      if (strict) {
        // Nothing is written before every pass has run, so F1's rename is
        // the tree's only change: undo it, and the same tree can be patched
        // again once the pass is fixed.
        await uninstallVmLauncher({ extractDir, entryRel });
        throw error;
      }
      report.push({ id: pass.id, title: pass.title, status: 'SKIP', summary: error.message });
      continue;
    }
    for (const [rel, code] of stage) committed.set(rel, code);
    if (pass.runtime) runtimes.push(pass.runtime);
    report.push({ id: pass.id, title: pass.title, status: 'OK', summary });
  }

  // Only what actually changed is rewritten.
  const written = [];
  for (const [rel, code] of committed) {
    if (code === originals.get(rel)) continue;
    await writeFile(join(extractDir, rel), code);
    written.push(rel);
  }

  await writeRuntimeModule({ extractDir, entryRel, runtimes });
  return { report, runtimes, written: written.sort(), skipped: report.filter((r) => r.status === 'SKIP') };
}

export function formatForkReport({ report }) {
  const lines = ['  Fork patches:', ...report.map(({ id, title, status, summary }) =>
    `  [${status === 'OK' ? 'OK' : '!!'}] ${id.padEnd(3)} ${title.padEnd(28)} ${status === 'SKIP' ? 'SKIPPED — ' : ''}${summary}`)];
  // A skipped pass ships the release without that addition; on GitHub
  // Actions it also becomes a warning on the run, where it is seen without
  // opening the log.
  if (process.env.GITHUB_ACTIONS === 'true') {
    for (const { id, title, summary } of report.filter((r) => r.status === 'SKIP')) {
      const text = `${id} ${title} not applied: ${summary}`.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
      lines.push(`::warning title=Fork patch skipped::${text}`);
    }
  }
  return lines.join('\n');
}
