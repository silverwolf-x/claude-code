import { createHash } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { applyEdits, compileEdit } from '../patcher/core/edit.mjs';
import { findMatches, resolveSpec } from '../patcher/core/match.mjs';
import { loadPatches } from '../patcher/core/registry.mjs';
import { createScanContext, parse, scanPatch } from '../patcher/core/scan.mjs';
import { openWindowsAot } from './win32-aot.mjs';
import { recoverFolding } from './win32-aot-fold.mjs';
import { limitCardsMod, writeMod } from './win32-aot-mods.mjs';
import {
  recoverCleanupPeriod, recoverContextLimit, recoverEffort, recoverGlobalBindings, recoverReadLimit,
} from './win32-aot-sites.mjs';

const originals = new Map([
  ['b09df519e9b550892781d4fecba40e8bf6308be4e0feb68c652448f921213a25', '2.1.339'],
  ['6466721a0dc2f6829ae84018084f825e8ea91c24b6a98b22e64fd85cbbaa2a6b', '2.1.340'],
  ['80d2f1b12bd1934b9f288bed736e910388289075671e373a6dbfd6ae5aa1c806', '2.1.341'],
  ['80e6fb7edc7adc550fb0845e47e0b260ab1b94bd7a32c12e501966723a0da6e2', '2.1.345'],
  ['04bb534359956e47bd24441143fa86687b55054b6fc4ed7951ae7428589a655a', '2.1.346'],
  ['1884bd6f1669c573bb158d6ccb9561fbd0f041f24eb67fa0897cca8c02c8c3fa', '2.1.348'],
  ['20764bae3e69f9ed86146425f012024e427bc4778011228ef5161dcd7c4af9e5', '2.1.349'],
  ['e368066772bf3fa0489a586d965cd6317036aed1fea0ac6139b854629b0ba876', '2.1.350'],
]);
const adapters = new Map([
  ['cleanup-period', { site: 'usage-site', recover: recoverCleanupPeriod }],
  ['context-limit', { site: 'resolver-entry', recover: recoverContextLimit }],
  ['disable-collapse-read-search', {
    sites: ['admission-guard', 'toolsearch-call', 'settle-rule', 'settle-rule'], recover: recoverFolding,
  }],
  ['enable-keybindings', { site: 'ctrl-c-binding', recover: recoverGlobalBindings }],
  ['file-read-limit', { site: 'limits-default', recover: recoverReadLimit }],
  ['unlock-ultracode', { site: 'xhigh-capability', recover: recoverEffort }],
]);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const unavailable = new Map([
  ['classifier-fail-open', 'Changes the response to a permission classifier outage. Denials are untouched.'],
  ['classifier-model', 'No verified model binding for both classifier stages.'],
  ['computer-use', 'No equivalent Windows implementation of the legacy subscription-gated feature.'],
  ['enable-limit-reset', 'Requires a first-party confirmation flow and traffic-policy changes.'],
  ['enable-voice-mode', 'Requires sign-in, service availability and new native config UI.'],
  ['transcript-dialog-replay', 'Requires a pending event store with cancellation, reply and replay.'],
  ['voice-asr-backend', 'Requires enable-voice-mode and the separate native ASR transport.'],
]);

function catalog(patches) {
  return patches.map(({ id, title, risk }) => {
    const backend = id === 'limit-cards' ? 'mod' : adapters.has(id) ? 'aot' : 'unsupported';
    const reason = backend === 'unsupported' ? unavailable.get(id) ?? 'No Windows adapter.' : undefined;
    const environment = id === 'context-limit' ? 'CLAUDE_CODE_CONTEXT_LIMIT' : undefined;
    return { id, title, risk, backend, reason, environment };
  });
}

async function planEdit(program, patch) {
  const { id } = patch;
  const adapter = adapters.get(id);
  const { source, owner, shape, lower } = adapter.recover(program);
  if (!patch.verify?.length) throw new Error(`${id}: missing patch verification`);
  const file = `${id}.js`;
  const context = createScanContext({ root: '.', files: [file] });
  context.sources.set(file, source);
  const scan = await scanPatch(patch, context);
  if (context.parseFailures.length) throw new Error(context.parseFailures[0].message);
  const hits = scan.sites.filter(hit => hit.site.edit);
  const sites = adapter.sites ?? [adapter.site];
  if (!scan.ok || hits.length !== sites.length || hits.some((hit, index) => hit.site.id !== sites[index])) {
    throw new Error(`${id}: ${scan.missing ? `missing ${scan.missing}` : `unexpected sites (expected ${sites})`}`);
  }
  for (const { site, values } of hits) {
    const match = { ...resolveSpec(site.match, values), nth: 'all' };
    const scopes = site.within ? scan.sites.filter(hit => hit.site.id === site.within).map(hit => hit.node)
      : [context.asts.get(file)];
    const count = scopes.flatMap(scope => findMatches(scope, match, source)).length;
    if (count !== sites.filter(name => name === site.id).length) throw new Error(`${id}: ambiguous ${site.id}`);
  }
  const edits = hits.map(({ site, node, values }) => compileEdit(site.edit, node, values));
  const expected = applyEdits(source, edits);
  const records = adapter.sites ? lower(edits) : [{ owner, ...lower(hits[0].node, edits[0]) }];
  const loweredSource = records[0].loweredSource ?? expected;
  const changes = records.map(({ offset, bytes, owner: target, binding, site }) => {
    if (offset < target.start || offset + bytes.length > target.end) throw new Error(`${id}: outside function`);
    return {
      id, site: site ?? adapter.site, owner: target, shape, binding, fileOffset: program.fileOffset + offset,
      before: program.code.toString('hex', offset, offset + bytes.length), after: bytes.toString('hex'),
    };
  });
  return {
    changes,
    verify() {
      const result = adapter.recover(program);
      if (result.source !== loweredSource || result.owner.index !== owner.index || result.shape !== shape) {
        throw new Error(`${id}: decoded output differs from AST edit`);
      }
      const ast = parse(expected);
      for (const rule of patch.verify) {
        if (!findMatches(ast, resolveSpec(rule.match, scan.values), expected).length) throw new Error(`${id}: ${rule.describe}`);
      }
    },
  };
}

function applyChanges(bytes, changes, reverse) {
  let end = 0;
  for (const change of [...changes].sort((left, right) => left.fileOffset - right.fileOffset)) {
    const { fileOffset, before, after } = change;
    if (!Number.isSafeInteger(fileOffset) || fileOffset < end || typeof before !== 'string'
      || typeof after !== 'string' || !/^(?:[0-9a-f]{2}){1,21}$/.test(before)
      || !/^[0-9a-f]+$/.test(after) || before.length !== after.length || before === after) {
      throw new Error('Invalid or overlapping AOT edits');
    }
    end = fileOffset + before.length / 2;
    if (end > bytes.length || bytes.toString('hex', fileOffset, end) !== (reverse ? after : before)) {
      throw new Error(`Unexpected bytes at ${fileOffset}`);
    }
    bytes.set(Buffer.from(reverse ? before : after, 'hex'), fileOffset);
  }
}

async function writeNew(path, data) {
  const handle = await open(path, 'wx');
  try {
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
  } catch (error) {
    await unlink(path);
    throw error;
  }
}

async function restore(input, output, bytes) {
  const { inputHash, outputHash, changes } = JSON.parse(await readFile(`${input}.undo.json`, 'utf8'));
  if (!originals.has(inputHash) || sha256(bytes) !== outputHash) throw new Error('Undo manifest does not match EXE');
  applyChanges(bytes, changes, true);
  if (sha256(bytes) !== inputHash) throw new Error('Restore did not reproduce an official Windows binary');
  await writeNew(output, bytes);
  return { version: originals.get(inputHash), restored: output, sha256: inputHash };
}

const usage = `Usage: node scripts/aot-patch.mjs --list
       node scripts/aot-patch.mjs <win32-x64.exe> [--all-supported | --patch <id> ...] [--js | --out <new.exe>]
       node scripts/aot-patch.mjs <patched.exe> --restore --out <new.exe>
Native: ${[...adapters.keys()].join(', ')}. Companion mod: limit-cards.
Default: dry-run. --js prints recovered fragments only. context-limit binds CLAUDE_CODE_CONTEXT_LIMIT at compile time.
--out requires explicit patches and creates a separate, signature-invalid copy and its .undo.json.`;

export async function runAotPatch(args, { launching = false } = {}) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      patch: { type: 'string', multiple: true }, out: { type: 'string' },
      list: { type: 'boolean' }, 'all-supported': { type: 'boolean' }, all: { type: 'boolean' },
      js: { type: 'boolean' }, restore: { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  const [input] = positionals;
  const { patch, out, js, restore: undo, 'all-supported': supported, all } = values;
  if (values.help) return usage;
  if (values.list && args.length === 1) return catalog(await loadPatches());
  const selections = [patch, supported, all].filter(Boolean).length;
  if (positionals.length !== 1 || values.list || out === '' || (js && out) || selections > 1
    || (undo && (!out || selections)) || (out && !undo && !selections)) {
    throw new Error(usage);
  }
  if (undo) return restore(input, out, await readFile(input));
  const patches = await loadPatches();
  const entries = catalog(patches);
  const definitions = new Map(patches.map(item => [item.id, item]));
  if (definitions.size !== entries.length || !entries.length) throw new Error('Empty or duplicate patch catalog');
  const unsupported = entries.filter(entry => entry.backend === 'unsupported').map(entry => entry.id);
  const ids = patch ?? entries.filter(entry => all || entry.backend !== 'unsupported').map(entry => entry.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate patch selection');
  const rejected = ids.filter(id => !definitions.has(id) || unsupported.includes(id));
  if (rejected.length) throw new Error(`Unsupported Windows patches: ${rejected.join(', ')}. Use --list for details.`);
  const inactive = [];
  if (!js && ids.includes('context-limit') && (!patch || launching) && !process.env.CLAUDE_CODE_CONTEXT_LIMIT) {
    inactive.push('context-limit');
    if (out) console.error('Inactive: context-limit (CLAUDE_CODE_CONTEXT_LIMIT is unset).');
  }
  const active = ids.filter(id => !inactive.includes(id));
  const native = active.filter(id => adapters.has(id));
  const bytes = await readFile(input);
  const program = openWindowsAot(bytes);
  const inputHash = sha256(bytes);
  const version = originals.get(inputHash);
  if (out && !version) throw new Error('Unknown original SHA-256; refusing to write');
  const mod = active.includes('limit-cards') ? limitCardsMod(program, definitions.get('limit-cards')) : null;
  if (js) {
    if (mod && patch) throw new Error('limit-cards is a companion mod, not recovered JS');
    return native.map(id => `${adapters.get(id).recover(program).source};`).join('\n');
  }
  const plans = await Promise.all(native.map(id => planEdit(program, definitions.get(id))));
  const changes = plans.flatMap(plan => plan.changes);
  applyChanges(bytes, changes, false);
  for (const plan of plans) plan.verify();
  const report = {
    version: version ?? 'unverified', dryRun: !out, output: out ?? null,
    active, inactive, unsupported,
    plugin: mod ? { id: mod.id, directory: out ? `${out}.mods` : null, hashes: mod.hashes } : null,
    functions: program.functionCount, obfuscated: program.obfuscated, sourceCounts: program.sourceCounts,
    changes, inputHash, outputHash: sha256(bytes),
  };
  if (out) {
    if (changes.length) console.error('Experimental copy: changing code invalidates Authenticode. Original is untouched.');
    if (supported && unsupported.length) console.error(`Not included: ${unsupported.join(', ')}`);
    const manifest = `${out}.undo.json`;
    await writeNew(manifest, JSON.stringify(report, null, 2));
    let removeMod;
    try {
      if (mod) removeMod = await writeMod(report.plugin.directory, mod);
      await writeNew(out, bytes);
    } catch (error) {
      const cleanup = await Promise.allSettled([unlink(manifest), removeMod?.()]);
      const failures = cleanup.filter(item => item.status === 'rejected').map(item => item.reason);
      if (failures.length) throw new AggregateError([error, ...failures], 'Build and rollback failed');
      throw error;
    }
    if (mod && !launching) console.error(`Load /limit-cards with --plugin-dir "${report.plugin.directory}"`);
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runAotPatch(process.argv.slice(2));
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
}
