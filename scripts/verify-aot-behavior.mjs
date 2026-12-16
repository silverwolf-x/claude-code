import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Requires Windows x64');
}

const [originalPath, patchedPath, ...extra] = process.argv.slice(2);
if (!originalPath || !patchedPath || extra.length) {
  throw new Error('Usage: node scripts/verify-aot-behavior.mjs <original.exe> <patched.exe>');
}

const original = resolve(originalPath);
const patched = resolve(patchedPath);
const scratchRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'tmp');
mkdirSync(scratchRoot, { recursive: true });
const scenarios = [
  {
    executable: original, model: 'claude-sonnet-4-5-20250929', override: false,
    contextWindow: 200000, end: false, retained: [true, true, false, false], maxTokens: 25000,
  },
  {
    executable: original, model: 'claude-sonnet-4-5-20250929', override: true,
    contextWindow: 200000, end: false, retained: [true, false, false, false], maxTokens: 20000,
  },
  {
    executable: patched, model: 'claude-sonnet-4-5-20250929', override: false,
    contextWindow: 456789, end: true, retained: [true, true, true, false], maxTokens: null,
  },
  {
    executable: patched, model: 'claude-sonnet-4-5-20250929', override: true,
    contextWindow: 456789, end: false, retained: [true, false, false, false], maxTokens: 20000,
  },
  {
    executable: original, model: 'claude-opus-4-6', override: false,
    effort: 'high', contextWindow: 200000, end: false, retained: [true, true, false, false], maxTokens: 25000,
  },
  {
    executable: patched, model: 'claude-opus-4-6', override: false,
    effort: 'xhigh', contextWindow: 456789, end: true, retained: [true, true, true, false], maxTokens: null,
  },
];

for (const scenario of scenarios) {
  const directory = mkdtempSync(join(scratchRoot, 'aot-behavior-'));
  const config = join(directory, 'config');
  const project = join(config, 'projects', 'artificial');
  const input = join(directory, 'sample.txt');
  const files = [];
  let read;
  let failure;
  let requests = 0;
  let requestEffort;
  let listening = false;
  const server = createServer(async (request, response) => {
    try {
      assert.ok(request.url.startsWith('/v1/messages'), request.url);
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      requestEffort = body.output_config?.effort;
      if (request.url.startsWith('/v1/messages/count_tokens')) {
        assert.ok(raw.includes('FINAL_SENTINEL'));
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ input_tokens: 34216 }));
        return;
      }
      if (body.stream && !requests) {
        for (let poll = 0; poll < 100 && existsSync(files.at(-1)); poll++) {
          await new Promise(resolvePoll => setTimeout(resolvePoll, 100));
        }
      }
      requests++;
      assert.ok(requests <= 5);
      const result = body.messages.flatMap(message => message.content)
        .find(block => block.tool_use_id === 'toolu_local');
      if (result) read = result;
      const block = result
        ? { type: 'text', text: 'FINISHED' }
        : { type: 'tool_use', id: 'toolu_local', name: 'Read', input: { file_path: input } };
      const usage = { input_tokens: 50, output_tokens: 5 };
      const message = {
        type: 'message', role: 'assistant', model: body.model, id: `msg_local${requests}`,
        content: [block], usage, stop_reason: result ? 'end_turn' : 'tool_use', stop_sequence: null,
      };
      if (!body.stream) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(message));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const event = value => response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
      event({ type: 'message_start', message: { ...message, content: [], stop_reason: null } });
      event({
        type: 'content_block_start', index: 0,
        content_block: result ? { type: 'text', text: '' } : { ...block, input: {} },
      });
      event({
        type: 'content_block_delta', index: 0,
        delta: result
          ? { type: 'text_delta', text: block.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      });
      event({ type: 'content_block_stop', index: 0 });
      event({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage });
      event({ type: 'message_stop' });
      response.end();
    } catch (error) {
      failure = error;
      response.writeHead(400);
      response.end(String(error));
    }
  });

  try {
    mkdirSync(project, { recursive: true });
    for (const age of [1, 14, 45, 11000]) {
      const id = randomUUID();
      const file = join(project, `${id}.jsonl`);
      const time = new Date(Date.now() - age * 86400000);
      writeFileSync(file, `${JSON.stringify({
        type: 'user', sessionId: id, timestamp: time.toISOString(),
        message: { role: 'user', content: 'artificial' },
      })}\n`);
      utimesSync(file, time, time);
      files.push(file);
    }
    if (scenario.override) {
      writeFileSync(join(config, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 7 }));
    }
    const sample = `${'abc '.repeat(40)}\n`;
    writeFileSync(input, `${sample.repeat(850)}FINAL_SENTINEL`);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    listening = true;

    const { SystemRoot, ProgramFiles } = process.env;
    const programFiles = ProgramFiles ?? 'C:\\Program Files';
    const environment = {
      SystemRoot,
      ProgramFiles: programFiles,
      PATH: [join(SystemRoot, 'System32'), SystemRoot, join(programFiles, 'Git', 'cmd'), join(programFiles, 'Git', 'bin')].join(';'),
      HOME: directory,
      USERPROFILE: directory,
      LOCALAPPDATA: directory,
      APPDATA: directory,
      TEMP: directory,
      TMP: directory,
      CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      ANTHROPIC_API_KEY: 'local-dummy',
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_CONTEXT_LIMIT: scenario.override ? 'invalid' : '345678',
    };
    if (scenario.override) environment.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = '20000';
    const argumentsList = [
      '-p', 'Read sample.txt', '--tools', 'Read', '--model', scenario.model,
      '--output-format', 'json', '--strict-mcp-config', '--setting-sources', 'user',
    ];
    if (scenario.effort) argumentsList.push('--effort', 'ultracode');
    const { stdout, stderr } = await new Promise((resolveRun, rejectRun) => {
      const child = execFile(scenario.executable, argumentsList, {
        env: environment, cwd: directory, windowsHide: true, timeout: 30000, maxBuffer: 2 ** 22,
      }, (error, stdout, stderr) => {
        if (error) rejectRun(new Error(stderr + stdout, { cause: error }));
        else resolveRun({ stdout, stderr });
      });
      child.stdin.end();
    });
    if (stderr) process.stderr.write(stderr);
    if (failure) throw failure;
    const output = JSON.parse(stdout);
    const window = output.modelUsage[scenario.model]?.contextWindow;
    const contents = JSON.stringify(read?.content ?? '');
    const partial = contents.match(/showing lines .*?cap \d+\)/)?.[0];
    const end = contents.includes('FINAL_SENTINEL');
    const retained = files.map(file => existsSync(file));
    assert.equal(output.result, 'FINISHED');
    assert.equal(window, scenario.contextWindow);
    assert.ok(read && !read.is_error);
    assert.equal(end, scenario.end);
    if (scenario.maxTokens) assert.match(partial, new RegExp(`cap ${scenario.maxTokens}\\)`));
    assert.deepEqual(retained, scenario.retained);
    if (scenario.effort) assert.equal(requestEffort, scenario.effort);
    console.log(JSON.stringify({
      executable: scenario.executable, model: scenario.model, effort: requestEffort ?? null,
      window, retained, partial: partial ?? null, end, result: output.result,
    }));
  } finally {
    if (listening) server.close();
    server.closeAllConnections();
    rmSync(directory, { recursive: true, maxRetries: 4 });
  }
}
