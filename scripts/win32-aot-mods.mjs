import { createHash } from 'node:crypto';
import { mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from '../patcher/core/scan.mjs';

function register(on) {
  on('session.start', async (api, event, next) => {
    await api.command.register({
      name: 'limit-cards', argumentHint: '[json]',
      description: 'Show usage-limit resets without using one',
    });
    return next(event);
  });
  on('command.run', { command: 'limit-cards' }, async (api, event) => {
    const args = event.args.trim();
    if (args && args !== 'json') return { text: 'Usage: /limit-cards [json]', isTextDisplayOnly: true, exitCode: 1 };
    let failed = false;
    async function usage() {
      const auth = await api.session.authorize();
      if (auth?.kind !== 'bearer' || !auth.handle) {
        failed = true;
        return {};
      }
      const response = await api.http.fetch('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1', {
        method: 'GET', auth: auth.handle, redirect: 'manual',
        headers: { 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = JSON.parse(response.text);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid usage response');
      if (!Object.keys(body).length) failed = true;
      return body;
    }
    let text;
    await __ccppLimitCards(async () => {
      try {
        return await usage();
      } catch (error) {
        failed = true;
        if (error instanceof SyntaxError) throw new Error('Invalid usage JSON');
        throw error;
      }
    }, result => { text = result; }, null, args);
    return { text, isTextDisplayOnly: true, exitCode: failed ? 1 : 0 };
  });
}

export function limitCardsMod(program, patch) {
  for (const marker of ['session.authorize', 'http.fetch', 'command.register', 'command.run',
    '/api/oauth/usage?cedar_ember=1&skip_spend=1', 'https://api.anthropic.com', 'oauth-2025-04-20']) {
    program.stringId(marker);
  }
  const declare = patch.stages.flatMap(stage => stage.sites).find(site => site.id === 'declare');
  if (declare?.edit?.textFrom !== 'limit-cards.js') throw new Error('Unknown limit-cards declaration');
  const raw = declare.edit.text;
  const offset = raw.indexOf('async function __ccppLimitCards(');
  if (offset < 0) throw new Error('Missing limit-cards payload');
  const functions = raw.slice(offset);
  const body = parse(functions).body;
  if (body.length !== 2 || body[0].id?.name !== '__ccppLimitCards' || body[1].id?.name !== '__ccppLimitCardsText') {
    throw new Error('Unexpected limit-cards payload structure');
  }
  const source = `export ${register.toString()}\n${functions}`;
  parse(source);
  const manifest = { name: 'cc-win-limit-cards', version: '1.0.0', description: patch.title };
  const files = new Map([
    ['.claude-plugin/plugin.json', JSON.stringify(manifest)],
    ['hooks/hooks.json', JSON.stringify({ modules: ['./register.js'] })],
    ['hooks/register.js', source],
  ]);
  const hashes = Object.fromEntries(Array.from(files, ([name, data]) =>
    [name, createHash('sha256').update(data).digest('hex')]));
  return { id: 'limit-cards', files, hashes };
}

export async function writeMod(root, mod) {
  const created = [];
  async function cleanup() {
    const failures = [];
    for (const remove of created.reverse()) {
      try {
        await remove();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, `Could not fully clean ${root}`);
  }
  try {
    for (const path of [root, join(root, '.claude-plugin'), join(root, 'hooks')]) {
      await mkdir(path);
      created.push(() => rmdir(path));
    }
    for (const [name, data] of mod.files) {
      const path = join(root, name);
      await writeFile(path, data, { flag: 'wx' });
      created.push(() => unlink(path));
      if (await readFile(path, 'utf8') !== data) throw new Error(`Plugin readback failed: ${name}`);
    }
    return cleanup;
  } catch (error) {
    try {
      await cleanup();
    } catch (failure) {
      throw new AggregateError([error, failure], 'Plugin creation and cleanup both failed');
    }
    throw error;
  }
}
