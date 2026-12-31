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

test('incomplete extraction cannot become a passing trace after serialization or snapshot updates', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-incomplete-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], { encoding: 'utf8', cwd: ROOT });
  const complete = calls('r', [use('a', 'Read')]) + results([result('a')]);
  const incomplete = complete + '{"type":"assistant",';
  fs.writeFileSync(path.join(dir, 'incomplete.jsonl'), incomplete);
  fs.writeFileSync(path.join(dir, 'complete.jsonl'), complete);
  const a = path.join(dir, 'incomplete.json'), b = path.join(dir, 'complete.json');
  for (const [file, out] of [['incomplete', a], ['complete', b]]) {
    assert.equal(cli('extract', path.join(dir, file + '.jsonl'), '-o', out).status, 0);
  }
  const parsed = parseTrace(fs.readFileSync(a, 'utf8'));
  assert.equal(parsed.malformedLines, 1);
  const stdout = cli('extract', path.join(dir, 'incomplete.jsonl'));
  assert.equal(parseTrace(stdout.stdout).malformedLines, 1);
  const clean = parseTrace(fs.readFileSync(b, 'utf8'));
  assert.deepEqual(parsed.steps, clean.steps);
  for (const preset of ['strict', 'default', 'loose']) {
    assert.equal(matchTrace(parsed, clean, { preset }).pass, false);
    assert.equal(matchTrace(clean, parsed, { preset }).pass, false);
    assert.equal(matchTrace(clean, clean, { preset }).pass, true);
  }
  for (const [actual, expected] of [[a,b],[b,a],[a,a]]) {
    const checked = cli('match', actual, expected, '--preset', 'loose');
    assert.equal(checked.status, 1, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /unparseable line/);
  }
});

test('matcher refuses both new and updated incomplete snapshots', async (t) => {
  const { toMatchAgentTrace } = await import('../src/matcher.js');
  const { snapshotPath, writeSnapshot } = await import('../src/snapshot.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-incomplete-matcher-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const good = fromClaudeTranscript(calls('r', [use('a')]));
  const bad = fromClaudeTranscript(calls('r', [use('a')]) + '{');
  assert.equal(toMatchAgentTrace(bad, 'new', {dir, env:{UPDATE_TRACE_SNAPSHOTS:'1'}}).pass, false);
  assert.equal(fs.existsSync(snapshotPath(dir, 'new')), false);
  assert.equal(toMatchAgentTrace(good, 'existing', {dir, env:{}}).pass, true);
  const before = fs.readFileSync(snapshotPath(dir, 'existing'));
  assert.equal(toMatchAgentTrace(bad, 'existing', {dir, env:{UPDATE_TRACE_SNAPSHOTS:'1'}}).pass, false);
  assert.deepEqual(fs.readFileSync(snapshotPath(dir, 'existing')), before);
  assert.throws(() => writeSnapshot(dir, 'existing', bad), /incomplete transcript/);
  assert.deepEqual(fs.readFileSync(snapshotPath(dir, 'existing')), before);
});

test('malformed count validation and clean legacy trace serialization', () => {
  for (const count of [-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseTrace(JSON.stringify({ steps: [], malformedLines: count })), /malformedLines/);
  }
  const legacy = parseTrace('{"version":1,"steps":[]}');
  assert.equal(legacy.malformedLines, undefined);
  assert.doesNotMatch(serialiseTrace(legacy), /malformedLines/);
  assert.equal(matchTrace(legacy, legacy).pass, true);
});

test('structured malformed assistant records cannot silently become passing traces', (t) => {
  const good = calls('r1', [use('a')]) + results([result('a')]);
  const bad = good +
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: {} } }) + '\n' +
    calls('r2', [null, { type: 'tool_use', id: 'lost', input: {} }]);
  const recovered = fromClaudeTranscript(bad);
  assert.deepEqual(recovered.steps, fromClaudeTranscript(good).steps);
  assert.equal(recovered.malformedLines, 2, 'count each damaged record once');
  const data = calls('r3', [use('b'), { type: 'tool_use', id: 'bad-args', name: 'Write', input: [] }]);
  const partial = fromClaudeTranscript(data);
  assert.deepEqual(partial.steps.map(s => s.tool), ['Read']);
  assert.equal(partial.malformedLines, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-structured-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], { encoding: 'utf8' });
  for (const [name, input] of [['good', good], ['bad', bad]]) {
    fs.writeFileSync(path.join(dir, name + '.jsonl'), input);
    assert.equal(cli('extract', path.join(dir, name + '.jsonl'), '-o', path.join(dir, name + '.json')).status, 0);
  }
  assert.equal(cli('match', path.join(dir, 'bad.json'), path.join(dir, 'good.json')).status, 1);
});

test('damaged tool-result records cannot certify a previously successful extraction', (t) => {
  const good = calls('r', [use('a')]) + results([result('a')]);
  const cases = [
    JSON.stringify({type:'user', message:{role:'user', content:{type:'tool_result',tool_use_id:'a',is_error:true}}}) + '\n',
    JSON.stringify({type:'user', message:{role:'assistant', content:[result('a',{is_error:true})]}}) + '\n',
    results([result('', {is_error:true})]),
    results([null, {type:'text',text:'ordinary text'}]),
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-result-damage-'));
  t.after(() => fs.rmSync(dir, {force:true, recursive:true}));
  const cli = (...args) => spawnSync(process.execPath,[path.join(ROOT,'src','cli.js'), ...args],{encoding:'utf8'});
  const extract = (name,data) => {
    const inPath = path.join(dir,name+'.jsonl'), outPath = path.join(dir,name+'.json');
    fs.writeFileSync(inPath,data);
    assert.equal(cli('extract',inPath,'-o',outPath).status,0);
    return outPath;
  };
  const baseline = extract('good',good);
  const config = path.join(dir,'config.json');
  fs.writeFileSync(config,JSON.stringify({outcomes:'assert'}));
  for (const [i,damage] of cases.entries()) {
    const bad = extract('damaged-'+i,good+damage);
    assert.equal(cli('match',bad,baseline,'--config',config).status,1, 'case '+i+' falsely passed');
    assert.equal(parseTrace(fs.readFileSync(bad,'utf8')).malformedLines,1);
  }
  const text = message('user','ordinary user prompt') + results([{type:'text',text:'ordinary prompt'}]);
  assert.equal(fromClaudeTranscript(good+text).malformedLines,0);
  const matching = extract('valid',good+text);
  assert.equal(cli('match',matching,baseline,'--config',config).status,0);
});
