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
