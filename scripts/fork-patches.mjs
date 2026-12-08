import { readFile, readdir, rename, writeFile, chmod, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflowsPass } from './fork/workflows.mjs';
import { headlessChannels } from './fork/headless-channels.mjs';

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
//  below. A pass that finds its marker but cannot place its edit throws, so
//  a shape upstream has moved fails the build instead of shipping unpatched.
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

export async function patchForkTree({ extractDir, entryRel, version = null, passes = FORK_PASSES }) {
  const report = [];
  const launcher = await installVmLauncher({ extractDir, entryRel });
  report.push({ id: 'F1', title: 'VM Modules launcher', summary: `${launcher.launcher} → ${launcher.entry}` });

  const files = await listJsFiles(extractDir);
  const cache = new Map();
  const dirty = new Set();
  const ctx = {
    extractDir, entryRel: join(dirname(entryRel), ENTRY_MODULE), files, version,
    async read(rel) {
      if (!cache.has(rel)) cache.set(rel, await readFile(join(extractDir, rel), 'utf8'));
      return cache.get(rel);
    },
    write(rel, code) { cache.set(rel, code); dirty.add(rel); },
  };
  for (const pass of passes) {
    report.push({ id: pass.id, title: pass.title, summary: await pass.run(ctx) });
  }
  for (const rel of dirty) await writeFile(join(extractDir, rel), cache.get(rel));

  const runtimes = passes.map((p) => p.runtime).filter(Boolean);
  await writeRuntimeModule({ extractDir, entryRel, runtimes });
  return { report, runtimes, written: [...dirty].sort() };
}

export function formatForkReport({ report }) {
  return ['  Fork patches:', ...report.map(({ id, title, summary }) =>
    `  [OK] ${id.padEnd(3)} ${title.padEnd(28)} ${summary}`)].join('\n');
}
