import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runAotPatch } from './aot-patch.mjs';

const args = process.argv.slice(2);
const separator = args.indexOf('--');
const { positionals, values } = parseArgs({
  args: separator < 0 ? args : args.slice(0, separator), allowPositionals: true,
  options: { patch: { type: 'string', multiple: true }, 'all-supported': { type: 'boolean' } },
});
if (separator < 0 || positionals.length !== 1 || Boolean(values.patch) === Boolean(values['all-supported'])) {
  throw new Error('Usage: node scripts/aot-run.mjs <original.exe> (--patch <id> ... | --all-supported) -- [Claude arguments]');
}
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64');

const directory = await mkdtemp(join(tmpdir(), 'cc-win-aot-'));
const executable = join(directory, 'claude.exe');
const cleanup = [() => rmdir(directory)];
try {
  const report = await runAotPatch([...args.slice(0, separator), '--out', executable], { launching: true });
  cleanup.unshift(() => unlink(executable), () => unlink(`${executable}.undo.json`));
  const childArgs = args.slice(separator + 1);
  if (report.plugin) {
    const root = report.plugin.directory;
    childArgs.unshift('--plugin-dir', root);
    cleanup.unshift(...Object.keys(report.plugin.hashes).map(file => () => unlink(join(root, file))),
      () => rmdir(join(root, '.claude-plugin')), () => rmdir(join(root, 'hooks')), () => rmdir(root));
  }
  const child = spawn(executable, childArgs, { stdio: 'inherit', shell: false });
  const [status, signal] = await once(child, 'close');
  if (signal) throw new Error(`Claude terminated by ${signal}`);
  process.exitCode = status;
} finally {
  const failures = [];
  for (const remove of cleanup) {
    try {
      await remove();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, `Temporary files remain under ${directory}`);
}
