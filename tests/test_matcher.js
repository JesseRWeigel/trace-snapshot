// The matcher, exercised through a shim that reproduces the Jest/Vitest custom matcher
// contract exactly: `this` carries isNot and testPath, the received value comes first, and the
// return value is `{ pass, message() }`.
//
// Honest limitation, stated in the README as well: this suite does not install Vitest, so what
// is pinned here is the documented protocol rather than a live Vitest process. The shim is
// small enough to read in full, which is the point.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toMatchAgentTrace } from '../src/matcher.js';
import { createRecorder } from '../src/record.js';
import { makeTrace } from '../src/trace.js';
import { writeSnapshot, snapshotPath, SNAPSHOT_DIR } from '../src/snapshot.js';

/** The smallest faithful stand-in for expect.extend. */
function expectShim(received, ctx = {}) {
  return {
    toMatchAgentTrace: (...args) => {
      const r = toMatchAgentTrace.call({ isNot: false, ...ctx }, received, ...args);
      assert.equal(typeof r.pass, 'boolean', 'a matcher must return a boolean pass');
      assert.equal(typeof r.message, 'function', 'a matcher must return message as a function');
      return r;
    },
    not: {
      toMatchAgentTrace: (...args) =>
        toMatchAgentTrace.call({ isNot: true, ...ctx }, received, ...args),
    },
  };
}

function tmpdir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-snapshot-test-'));
  return d;
}

const T = (steps, prose = []) => makeTrace({ source: 'test', steps, prose });
const R = (g, p) => ({ group: g, tool: 'Read', args: { file_path: p } });

test('a matching run passes and reports the aligned count', () => {
  const dir = tmpdir();
  writeSnapshot(dir, 'flow', T([R(0, 'a.ts')]));
  const r = expectShim(T([R(0, 'a.ts')], ['different prose'])).toMatchAgentTrace('flow', { dir });
  assert.equal(r.pass, true);
});

test('negative control: a diverging run fails and the message names the divergence', () => {
  const dir = tmpdir();
  writeSnapshot(dir, 'flow', T([R(0, 'a.ts')]));
  const r = expectShim(T([R(0, 'b.ts')])).toMatchAgentTrace('flow', { dir });
  assert.equal(r.pass, false);
  const msg = r.message();
  assert.match(msg, /trace diverged/);
  assert.match(msg, /file_path/);
  assert.match(msg, /b\.ts/);
  assert.match(msg, /flow\.trace\.json/);
});

test('a recorder can be passed straight to the matcher', async () => {
  const dir = tmpdir();
  const rec = createRecorder();
  const w = rec.wrapTools({ read: { execute: async (a) => a.path } });
  await w.read.execute({ path: 'a.ts' });
  writeSnapshot(dir, 'rec', rec.trace());

  const rec2 = createRecorder();
  const w2 = rec2.wrapTools({ read: { execute: async (a) => a.path } });
  await w2.read.execute({ path: 'a.ts' });
  assert.equal(expectShim(rec2).toMatchAgentTrace('rec', { dir }).pass, true);
});

test('a missing snapshot is written on first run and the file lands in __traces__', () => {
  const dir = tmpdir();
  const r = expectShim(T([R(0, 'a.ts')])).toMatchAgentTrace('fresh', { dir, env: {} });
  assert.equal(r.pass, true);
  assert.match(r.message(), /wrote a new trace snapshot/);
  const file = snapshotPath(dir, 'fresh');
  assert.ok(fs.existsSync(file));
  assert.ok(file.includes(SNAPSHOT_DIR));
  // and the second run compares against it
  assert.equal(expectShim(T([R(0, 'b.ts')])).toMatchAgentTrace('fresh', { dir, env: {} }).pass, false);
});

test('under CI a missing snapshot fails instead of writing itself a green baseline', () => {
  const dir = tmpdir();
  const r = expectShim(T([R(0, 'a.ts')])).toMatchAgentTrace('fresh', { dir, env: { CI: '1' } });
  assert.equal(r.pass, false);
  assert.match(r.message(), /Refusing to create one under CI/);
  assert.equal(fs.existsSync(snapshotPath(dir, 'fresh')), false, 'nothing may be written under CI');
});

test('UPDATE_TRACE_SNAPSHOTS rewrites a failing snapshot, and only then', () => {
  const dir = tmpdir();
  writeSnapshot(dir, 'flow', T([R(0, 'a.ts')]));
  const before = fs.readFileSync(snapshotPath(dir, 'flow'), 'utf8');
  assert.equal(expectShim(T([R(0, 'b.ts')])).toMatchAgentTrace('flow', { dir, env: {} }).pass, false);
  assert.equal(fs.readFileSync(snapshotPath(dir, 'flow'), 'utf8'), before, 'a plain failure must not rewrite');

  const r = expectShim(T([R(0, 'b.ts')])).toMatchAgentTrace('flow', { dir, env: { UPDATE_TRACE_SNAPSHOTS: '1' } });
  assert.equal(r.pass, true);
  assert.match(fs.readFileSync(snapshotPath(dir, 'flow'), 'utf8'), /b\.ts/);
});

test('the inverted form reports the inverted expectation', () => {
  const dir = tmpdir();
  writeSnapshot(dir, 'flow', T([R(0, 'a.ts')]));
  const r = expectShim(T([R(0, 'a.ts')])).not.toMatchAgentTrace('flow', { dir });
  assert.equal(r.pass, true, 'pass is the raw result; the runner applies the inversion');
  assert.match(r.message(), /NOT to match/);
});

test('options can be passed as the only argument, with the name inside', () => {
  const dir = tmpdir();
  writeSnapshot(dir, 'flow', T([R(0, 'a.ts'), R(1, 'b.ts')]));
  const r = expectShim(T([R(0, 'b.ts'), R(1, 'a.ts')])).toMatchAgentTrace({ name: 'flow', dir, order: 'any' });
  assert.equal(r.pass, true);
});

test('per-call config overrides the preset', () => {
  const dir = tmpdir();
  writeSnapshot(dir, 'w', T([{ group: 0, tool: 'Write', args: { file_path: 'x.md', content: 'first draft' } }]));
  const run = T([{ group: 0, tool: 'Write', args: { file_path: 'x.md', content: 'a different draft' } }]);
  assert.equal(expectShim(run).toMatchAgentTrace('w', { dir }).pass, false);
  assert.equal(
    expectShim(run).toMatchAgentTrace('w', {
      dir,
      argRules: [{ tool: 'Write', key: 'content', policy: 'type', type: 'string' }],
    }).pass,
    true,
  );
});

test('a snapshot name without a name argument is an error the test can read', () => {
  const r = expectShim(T([R(0, 'a.ts')])).toMatchAgentTrace();
  assert.equal(r.pass, false);
  assert.match(r.message(), /needs a snapshot name/);
});

test('the snapshot directory defaults to the test file directory via testPath', () => {
  const dir = tmpdir();
  const testPath = path.join(dir, 'some.test.js');
  const r = expectShim(T([R(0, 'a.ts')]), { testPath }).toMatchAgentTrace('bytestpath', { env: {} });
  assert.equal(r.pass, true);
  assert.ok(fs.existsSync(path.join(dir, SNAPSHOT_DIR, 'bytestpath.trace.json')));
});

test('a value that is not a trace is rejected with a type error, not a silent pass', () => {
  assert.throws(() => expectShim('a string').toMatchAgentTrace('x'), TypeError);
  assert.throws(() => expectShim({ nope: 1 }).toMatchAgentTrace('x'), TypeError);
});

test('a path-traversing snapshot name is refused', () => {
  assert.throws(() => expectShim(T([R(0, 'a')])).toMatchAgentTrace('../escape', { dir: tmpdir() }), /must be/);
});

test('invalid comparison options never create or update a snapshot', () => {
  const dir = tmpdir();
  const run = T([R(0, 'b.ts')]);
  const invalid = [
    [{ outcome: 'assert' }, /unknown config field "outcome"/],
    [{ normalisers: ['toString'] }, /unknown normaliser/],
    [{ argRules: [{ toolName: 'Read', key: 'file_path', policy: 'ignore' }] }, /unknown argRule field "toolName"/],
  ];
  writeSnapshot(dir, 'existing', T([R(0, 'a.ts')]));
  const before = fs.readFileSync(snapshotPath(dir, 'existing'), 'utf8');
  for (const [options, error] of invalid) {
    assert.throws(() => expectShim(run).toMatchAgentTrace('fresh', {dir, env: {}, ...options}), error);
    assert.equal(fs.existsSync(snapshotPath(dir, 'fresh')), false);
    assert.throws(() => expectShim(run).toMatchAgentTrace('existing', {dir, env: {UPDATE_TRACE_SNAPSHOTS:'1'}, ...options}), error);
    assert.equal(fs.readFileSync(snapshotPath(dir, 'existing'), 'utf8'), before);
  }
});

test('outcome assertion never creates or updates a snapshot from unavailable completion evidence', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const good = T([{ ...R(0, 'a.ts'), ok: true }]);
  const pending = T([R(0, 'a.ts')]);
  const legacy = makeTrace({ version: 1, steps: [{ ...R(0, 'a.ts'), ok: true }] });
  writeSnapshot(dir, 'existing', good);
  const before = fs.readFileSync(snapshotPath(dir, 'existing'));
  for (const actual of [pending, legacy]) {
    for (const env of [{}, { UPDATE_TRACE_SNAPSHOTS: '1' }]) {
      const result = expectShim(actual).toMatchAgentTrace('fresh', { dir, env, outcomes: 'assert' });
      assert.equal(result.pass, false);
      assert.match(result.message(), /outcome evidence|completion status/);
      assert.equal(fs.existsSync(snapshotPath(dir, 'fresh')), false);
    }
    const updated = expectShim(actual).toMatchAgentTrace('existing', {
      dir, env: { UPDATE_TRACE_SNAPSHOTS: '1' }, outcomes: 'assert',
    });
    assert.equal(updated.pass, false);
    assert.deepEqual(fs.readFileSync(snapshotPath(dir, 'existing')), before);
  }
  // A recorded failure is available evidence, not a pending outcome.
  const failed = T([{ ...R(0, 'a.ts'), ok: false }]);
  const options = { dir, env: { UPDATE_TRACE_SNAPSHOTS: '1' }, outcomes: 'assert' };
  assert.equal(expectShim(failed).toMatchAgentTrace('fresh-failure', options).pass, true);
  assert.equal(expectShim(failed).toMatchAgentTrace('existing', options).pass, true);
  assert.equal(expectShim(failed).toMatchAgentTrace('existing', { ...options, env: {} }).pass, true);
  // Structural-only snapshots intentionally support unavailable completion.
  assert.equal(expectShim(pending).toMatchAgentTrace('shape-only', { dir, env: {} }).pass, true);
});

test('negated matcher requires an existing baseline, even in update mode', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const env of [{}, { CI: '1' }, { UPDATE_TRACE_SNAPSHOTS: '1' }]) {
    assert.throws(() => expectShim(T([R(0, 'a.ts')])).not.toMatchAgentTrace('missing', { dir, env }), /negated.*existing snapshot/i);
    assert.equal(fs.existsSync(snapshotPath(dir, 'missing')), false);
  }
});

test('negated matcher never updates the baseline and compares normally in update mode', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeSnapshot(dir, 'flow', T([R(0, 'a.ts')]));
  const before = fs.readFileSync(snapshotPath(dir, 'flow'));
  const options = { dir, env: { UPDATE_TRACE_SNAPSHOTS: '1' } };
  const different = expectShim(T([R(0, 'b.ts')])).not.toMatchAgentTrace('flow', options);
  assert.equal(different.pass, false, 'runner inverts a genuine mismatch to success');
  assert.deepEqual(fs.readFileSync(snapshotPath(dir, 'flow')), before);
  const same = expectShim(T([R(0, 'a.ts')])).not.toMatchAgentTrace('flow', options);
  assert.equal(same.pass, true, 'runner inverts a genuine match to failure');
  assert.deepEqual(fs.readFileSync(snapshotPath(dir, 'flow')), before);
});

test('negated matcher rejects incomplete input rather than passing on missing evidence', (t) => {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeSnapshot(dir, 'flow', T([R(0, 'a.ts')]));
  const before = fs.readFileSync(snapshotPath(dir, 'flow'));
  assert.throws(() => expectShim(makeTrace({ steps: [R(0, 'a.ts')], malformedLines: 1 }))
    .not.toMatchAgentTrace('flow', { dir }), /incomplete snapshot/);
  assert.throws(() => expectShim(T([R(0, 'a.ts')])).not.toMatchAgentTrace(), /needs a snapshot name/);
  assert.deepEqual(fs.readFileSync(snapshotPath(dir, 'flow')), before);
  // An existing file may carry incompleteness from an older extraction.
  const incomplete = JSON.stringify({ ...T([R(0, 'a.ts')]), malformedLines: 1 });
  fs.writeFileSync(snapshotPath(dir, 'flow'), incomplete);
  assert.throws(() => expectShim(T([R(0, 'a.ts')])).not.toMatchAgentTrace('flow', { dir }), /incomplete snapshot/);
  assert.equal(fs.readFileSync(snapshotPath(dir, 'flow'), 'utf8'), incomplete);
});

test('incomplete array evidence cannot create or replace a passing artifact snapshot', () => {
  const dir = tmpdir();
  try {
    const options = { dir, env: {}, outcomes: 'assert' };
    const baselineFile = snapshotPath(dir, 'report');
    const record = (artifacts) => {
      const rec = createRecorder();
      rec.record('WriteReport', {}, true, { artifacts });
      return rec;
    };
    const incomplete = record(new Array(1));
    assert.throws(() => expectShim(incomplete).toMatchAgentTrace('report', options), /missing artifact/);
    assert.equal(fs.existsSync(baselineFile), false);
    const good = record([{ path: 'report.md', exists: true }]);
    assert.equal(expectShim(good).toMatchAgentTrace('report', options).pass, true);
    const original = fs.readFileSync(baselineFile, 'utf8');
    const more = [{ path: 'report.md', exists: true }];
    more.length = 2;
    assert.throws(() => expectShim(record(more)).toMatchAgentTrace('report', {
      ...options, env: { UPDATE_TRACE_SNAPSHOTS: '1' },
    }), /missing artifact/);
    assert.equal(fs.readFileSync(baselineFile, 'utf8'), original);
    const missing = createRecorder();
    missing.record('WriteReport', {}, true);
    assert.equal(expectShim(missing).toMatchAgentTrace('report', options).pass, false);
    assert.equal(expectShim(good).toMatchAgentTrace('report', options).pass, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a sparse tool-call trace cannot be written as an empty baseline', () => {
  const dir = tmpdir();
  try {
    const steps = new Array(1);
    assert.throws(() => expectShim({ steps }).toMatchAgentTrace('sparse', { dir, env: {} }), /missing step/);
    assert.equal(fs.existsSync(snapshotPath(dir, 'sparse')), false);
    assert.equal(expectShim({ steps: [] }).toMatchAgentTrace('empty', { dir, env: {} }).pass, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
