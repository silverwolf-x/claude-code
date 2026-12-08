import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeFreshHome, judgeHooksModule, shellQuote, stripTerminal } from '../scripts/verify-runtime.mjs';

// ──────────────────────────────────────────────
//  The release workflow's smoke test (scripts/verify-runtime.mjs) decides
//  from a session's screen and debug log. These lines are what 2.1.337 wrote
//  in real runs: with the VM Modules launcher, and without it.
// ──────────────────────────────────────────────

const LOADED = '2026-12-08T07:18:34.164Z [DEBUG] hooks module ci-smoke@inline loaded (worker, environment 1, tier user); events: session.start';
const RAN = '2026-12-08T07:18:34.421Z [DEBUG] $.ui.status (ci-smoke): ok 42';
const FAILED =
  '2026-12-08T07:18:07.790Z [ERROR] hooks module ci-smoke@inline failed to load: ci-smoke: /tmp/p/hooks/register.ts: ' +
  'this build cannot ask the JavaScript engine how it reads a "/" in this file, so it cannot load it ' +
  '(qf.SourceTextModule is not a constructor)';
const GATED =
  '2026-12-08T07:16:13.583Z [DEBUG] hooks modules not loaded until workspace trust is accepted: cc-plugin-privacy, ci-smoke';
const BUILTIN = '2026-12-08T07:18:07.824Z [DEBUG] hooks module cc-plugin-agents-md@builtin loaded (native, environment 1, tier builtin); events: session.start';

const hooks = (log, screen = '') => judgeHooksModule({ screen, log: log.join('\n') });

test('a hooks module that loaded and ran passes', () => {
  assert.equal(hooks([BUILTIN, LOADED, RAN]).state, 'pass');
});

test('a module that loaded but whose hook has not run yet keeps waiting', () => {
  assert.equal(hooks([BUILTIN, LOADED]).state, 'wait');
});

test('a session that has not reached the module keeps waiting, built-in modules do not count', () => {
  assert.equal(hooks([BUILTIN]).state, 'wait');
});

test('the refusal an unpatched launcher gets is a failure that names the cause', () => {
  const verdict = hooks([BUILTIN, FAILED]);
  assert.equal(verdict.state, 'fail');
  assert.match(verdict.detail, /SourceTextModule is not a constructor/);
});

test('a failure shown only on screen is found too', () => {
  const screen = '∷ ci-smoke: hooks module did not load: /tmp/p/hooks/register.ts: this build cannot ask the JavaScript engine';
  assert.equal(hooks([BUILTIN], screen).state, 'fail');
});

test('a workspace trust that did not take fails loudly instead of passing', () => {
  const verdict = hooks([GATED]);
  assert.equal(verdict.state, 'fail');
  assert.match(verdict.detail, /trust seeded in \.claude\.json was not honoured/);
});

test('fresh home: the welcome screen passes, the blank start waits', () => {
  assert.equal(judgeFreshHome({ screen: 'Welcome to Claude Code v2.1.337', log: '' }).state, 'pass');
  assert.equal(judgeFreshHome({ screen: '', log: '' }).state, 'wait');
});

test('fresh home: "could not start" and a hooks-module failure fail even beside the welcome text', () => {
  assert.equal(judgeFreshHome({ screen: 'Welcome ... could not start', log: '' }).state, 'fail');
  assert.equal(judgeFreshHome({ screen: 'Welcome', log: FAILED }).state, 'fail');
});

test('stripTerminal leaves the text a person reads', () => {
  const raw = '\x1b[?25l\x1b]0;title\x07\x1b[1mWelcome\x1b[0m \x1b(Bto Claude\x1b[2;5H Code';
  assert.equal(stripTerminal(raw), 'Welcome to Claude Code');
});

test('shellQuote survives a single quote in a path', () => {
  assert.equal(shellQuote("/tmp/it's here/cli.js"), "'/tmp/it'\\''s here/cli.js'");
});
