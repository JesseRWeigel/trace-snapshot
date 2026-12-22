import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fromClaudeTranscript } from '../src/record.js';
import { matchTrace } from '../src/match.js';
import { parseTrace, serialiseTrace } from '../src/trace.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const message = (type, content, extra = {}) =>
  JSON.stringify({ type, message: { role: type, content }, ...extra }) + '\n';
const calls = (requestId, content, extra = {}) =>
  message('assistant', content, { requestId, ...extra });
const results = (content, extra = {}) => message('user', content, extra);
const use = (id, name = 'Read', input = {}) => ({ type: 'tool_use', id, name, input });
const result = (id, extra = {}) => ({ type: 'tool_result', tool_use_id: id, ...extra });
const flags = (transcript, options) => fromClaudeTranscript(transcript, options).steps.map((s) => s.ok);

test('tool completion is recovered by identifier, never parallel result order', () => {
  const trace = fromClaudeTranscript(
    calls('r1', [use('a', 'Read', { path: 'a.txt' }), use('b', 'Read', { path: 'b.txt' }), use('c')]) +
    results([
      result('b', { is_error: true, content: 'synthetic result not stored' }),
      result('c', { is_error: false, content: [] }),
      result('a', { content: 'success, is_error omitted' }),
    ]),
  );
  assert.deepEqual(trace.steps.map((s) => s.ok), [true, false, true]);
  assert.deepEqual(trace.steps.map((s) => s.group), [0, 0, 0]);
  assert.deepEqual(parseTrace(serialiseTrace(trace)).steps, trace.steps);
  assert.doesNotMatch(serialiseTrace(trace), /synthetic result not stored|success, is_error omitted/);
  assert.ok(trace.steps.every((s) => s.exitCode === undefined && s.artifacts === undefined));
});

test('missing, orphaned, malformed, and pre-call results do not become success', () => {
  const t =
    results([result('early', { is_error: false }), result('orphan')]) +
    calls('r', [use('missing'), use('bad-error'), use('bad-status'), use('bad-content'), use('early'), use('ok')]) +
    results([
      result('bad-error', { is_error: 'false' }),
      result('bad-status', { status: 'unrecognised' }),
      result('bad-content', { content: 42 }),
      result('early'),
      result('ok'),
    ]);
  assert.deepEqual(flags(t), [undefined, undefined, undefined, undefined, undefined, true]);
});

test('duplicate call identifiers and repeated terminal results are ambiguous', () => {
  const t =
    calls('r1', [use('dup-call'), use('dup-result'), use('normal')]) +
    results([result('dup-call'), result('dup-result'), result('normal')]) +
    calls('r2', [use('dup-call')]) +
    results([result('dup-result', { is_error: true })]);
  assert.deepEqual(flags(t), [undefined, undefined, true, undefined]);
});

test('sidechain results cannot satisfy the main trace, even when included', () => {
  const t =
    calls('r1', [use('same'), use('main-wait')]) +
    calls('r2', [use('same'), use('sub-only')], { isSidechain: true }) +
    results([result('same', { is_error: true }), result('sub-only'), result('main-wait')], { isSidechain: true }) +
    results([result('same')]);
  assert.deepEqual(flags(t), [true, undefined]);
  assert.deepEqual(flags(t, { includeSidechains: true }), [true, undefined, false, true]);
});

test('running results need a later terminal result; errors cannot masquerade as success', () => {
  const t =
    calls('r1', [use('pending'), use('success'), use('failure'), use('bad'), use('late')]) +
    results([
      result('pending', { status: 'running' }),
      result('success', { status: 'running' }),
      result('failure', { status: 'running' }),
      result('bad', { status: 'running', is_error: false }),
      result('late', { status: 'running' }),
    ]) +
    results([result('success', { status: 'running' }), result('failure', { status: 'failed' }), result('bad'), result('late')]) +
    results([result('success', { status: 'completed' })]);
  assert.deepEqual(flags(t), [undefined, true, false, undefined, true]);
});

test('identical calls and different completion outcomes are distinguishable in assertion mode', () => {
  const invoke = calls('r', [use('a', 'Bash', { command: 'npm test' })]);
  const good = fromClaudeTranscript(invoke + results([result('a')]));
  const bad = fromClaudeTranscript(invoke + results([result('a', { is_error: true })]));
  const incomplete = fromClaudeTranscript(invoke);
  assert.equal(matchTrace(bad, good).pass, true);
  assert.equal(matchTrace(good, good, { outcomes: 'assert' }).pass, true);
  assert.deepEqual(matchTrace(bad, good, { outcomes: 'assert' }).problems.map((p) => p.kind), ['outcome']);
  assert.deepEqual(matchTrace(incomplete, good, { outcomes: 'assert' }).problems.map((p) => p.kind), ['outcome-unavailable']);
});

test('CLI extract and match can gate successful, failed and interrupted transcript runs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-outcome-cli-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    encoding: 'utf8', cwd: ROOT,
  });
  const invoke = calls('r', [use('a', 'Bash', { command: 'npm test' })]);
  for (const [name, data] of [
    ['good', invoke + results([result('a')])],
    ['failed', invoke + results([result('a', { is_error: true })])],
    ['pending', invoke + results([result('a', { status: 'running' })])],
  ]) {
    const input = path.join(dir, name + '.jsonl');
    fs.writeFileSync(input, data);
    const extracted = cli('extract', input, '-o', path.join(dir, name + '.json'));
    assert.equal(extracted.status, 0, extracted.stderr);
  }
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ outcomes: 'assert' }));
  const match = (name, ...args) => cli('match', path.join(dir, name + '.json'), path.join(dir, 'good.json'), ...args);
  assert.equal(match('failed').status, 0);
  assert.equal(match('pending').status, 0);
  const pass = match('good', '--config', config);
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  const fail = match('failed', '--config', config);
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /completion status differs: expected ok=true, actual ok=false/);
  const pending = match('pending', '--config', config);
  assert.equal(pending.status, 1);
  assert.match(pending.stdout, /actual completion status is unavailable/);
});
