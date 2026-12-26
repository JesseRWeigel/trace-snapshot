import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const fixture = (name, filename) =>
  fileURLToPath(new URL('../fixtures/' + name + '/' + filename, import.meta.url));
const run = fixture('tolerated-volatile', 'run.trace.json');
const snapshot = fixture('tolerated-volatile', 'baseline.trace.json');
const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('match rejects omitted, misspelled and conflicting options before comparing', () => {
  for (const [args, expected] of [
    [['--config'], /--config requires a value/],
    [['--presett', 'strict'], /unknown option --presett/],
    [['--preset', 'default', '--preset', 'strict'], /duplicate option --preset/],
    [['--config', '--no-colour'], /--config requires a value/],
    [['--json'], /unknown option --json/],
  ]) {
    const result = invoke('match', run, snapshot, ...args);
    assert.equal(result.status, 2, args.join(' ') + ': ' + result.stdout + result.stderr);
    assert.match(result.stderr, expected);
    assert.equal(result.stdout, '');
  }
});

test('match still runs the requested preset with reordered valid flags', () => {
  const defaultResult = invoke('match', '--no-colour', run, snapshot, '--preset', 'default');
  assert.equal(defaultResult.status, 0, defaultResult.stderr);
  const strictResult = invoke('match', '--preset', 'strict', run, '--no-colour', snapshot);
  assert.equal(strictResult.status, 1, strictResult.stderr);
});
