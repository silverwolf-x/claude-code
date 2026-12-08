import { readFile, rename, writeFile, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES = join(__dirname, '..', 'templates');

// ──────────────────────────────────────────────
//  Fork patches (split-ESM builds)
//
//  What this fork adds on top of the upstream pipeline, run as one pass over
//  the tree patchSplitEsm has already rewritten. Kept out of the upstream
//  files on purpose: the release branch is rebased onto upstream every week,
//  and changes threaded through esm-chunk-patch.mjs or bun-polyfill.js would
//  turn each rebase into a conflict that stops the unattended build.
//
//  Every patch that finds its marker but cannot place its edit throws, so a
//  shape upstream has moved fails the build instead of shipping unpatched.
// ──────────────────────────────────────────────

// F1: the real entry moves aside and a launcher takes its name, so the bin
// npm links keeps pointing at the right file. See templates/fork-launcher.mjs.
export const ENTRY_MODULE = 'cli-entry.js';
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

export async function patchForkTree({ extractDir, entryRel }) {
  const stats = {};
  stats.launcher = await installVmLauncher({ extractDir, entryRel });
  return stats;
}

export function formatForkReport(stats) {
  const lines = ['  Fork patches:'];
  lines.push(`  [OK] F1 VM Modules launcher   ${stats.launcher.launcher} → ${stats.launcher.entry}`);
  return lines.join('\n');
}
