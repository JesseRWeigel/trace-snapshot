import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTrace, groupsOf, parseTrace, serialiseTrace } from '../src/trace.js';

test('inferred groups cannot collide with explicit batch IDs anywhere in the trace', () => {
  const t = makeTrace({ steps: [
    { tool: 'Read', group: 0 }, { tool: 'Write' }, { tool: 'Check', group: 1 },
    { tool: 'Report', group: 1 }, { tool: 'Finish' },
  ] });
  assert.deepEqual(groupsOf(t).map(g => g.map(s => s.tool)),
    [['Read'], ['Write'], ['Check', 'Report'], ['Finish']]);
  assert.equal(t.steps[0].group, 0);
  assert.equal(t.steps[2].group, 1);
  assert.deepEqual(parseTrace(serialiseTrace(t)).steps, t.steps);
});

test('all missing groups remain distinct, and explicit numbering remains untouched', () => {
  assert.deepEqual(makeTrace({ steps: [{tool:'A'},{tool:'B'}] }).steps.map(s=>s.group), [0,1]);
  assert.deepEqual(makeTrace({ steps: [{tool:'A',group:99},{tool:'B',group:99},{tool:'C',group:-1}] }).steps.map(s=>s.group), [99,99,-1]);
});

test('CLI does not tolerate order changes caused by implicit/explicit batch ID collision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-groups-'));
  try {
    const snapshot = join(dir, 'expected.json');
    const run = join(dir, 'run.json');
    const save = (p, steps) => writeFileSync(p, JSON.stringify({ version: 2, steps }));
    save(snapshot, [{ tool:'Write', group:0 },{ tool:'Read' }]);
    save(run, [{ tool:'Read',group:0 },{ tool:'Write' }]);
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const invoke = () => spawnSync(process.execPath, [cli, 'match', run, snapshot], {encoding:'utf8'});
    const mismatch = invoke();
    assert.equal(mismatch.status, 1, mismatch.stdout + mismatch.stderr);
    save(run, [{ tool:'Write',group:0 },{ tool:'Read' }]);
    assert.equal(invoke().status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude extraction cannot merge distinct turns through requestId/uuid/line fallback collisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-group-namespace-'));
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], {encoding:'utf8'});
    const record = (tool, identity = {}) => JSON.stringify({
      type: 'assistant', ...identity, message: { role: 'assistant', content: [
        {type:'tool_use', id: tool, name: tool, input:{}},
      ]},
    });
    const extract = (name, lines) => {
      const input = join(dir, name + '.jsonl'), output = join(dir, name + '.json');
      writeFileSync(input, lines.join('\n') + '\n');
      const result = invoke('extract', input, '-o', output);
      assert.equal(result.status, 0, result.stderr);
      return output;
    };
    const expected = extract('expected', [record('Write', {requestId:'r1'}), record('Read', {uuid:'r1'})]);
    const reversed = extract('reversed', [record('Read', {requestId:'r1'}), record('Write', {uuid:'r1'})]);
    const mismatch = invoke('match', reversed, expected);
    assert.equal(mismatch.status, 1, mismatch.stdout + mismatch.stderr);
    const syntheticCollision = extract('line-collision', [record('Write', {requestId:'line:2'}), record('Read')]);
    assert.equal(invoke('match', syntheticCollision, expected).status, 0);
    const malformed = extract('bad-identity', [record('Write', {requestId:''}), record('Read', {requestId:''})]);
    const result = invoke('match', malformed, expected);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /unparseable line/);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});

test('a reused batch ID cannot move a call across an intervening batch in the CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-reused-group-'));
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const baseline = join(dir, 'baseline.json'), run = join(dir, 'run.json');
    const steps = [{tool:'Write', group:0}, {tool:'Check', group:1}, {tool:'Read', group:0}];
    const save = (file, steps) => writeFileSync(file, JSON.stringify({version:2, steps}));
    const match = () => spawnSync(process.execPath, [cli, 'match', run, baseline], {encoding:'utf8'});
    save(baseline, steps);
    save(run, [steps[2], steps[1], steps[0]]);
    const result = match();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    save(run, steps.map((s, i) => ({...s, group:i+10})));
    assert.equal(match().status, 0);
    assert.deepEqual(groupsOf(makeTrace({steps})).map(g => g.map(s => s.tool)),
      [['Write'], ['Check'], ['Read']]);
    // Adjacent members of one batch are still reorderable.
    const adjacent = [{tool:'Write', group:0}, {tool:'Read', group:0}, {tool:'Check', group:1}];
    save(baseline, adjacent);
    save(run, [adjacent[1], adjacent[0], adjacent[2]]);
    assert.equal(match().status, 0);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});
