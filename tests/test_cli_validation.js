import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, linkSync, symlinkSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

for (const [rule, expected, benign, counterfeit] of [
  [{ policy: 'type', type: 'number' }, 42, 17, '<type:number>'],
  [{ policy: 'regex', pattern: '^job-' }, 'job-old', 'job-new', '<regex:^job->'],
  [{ policy: 'oneOf', values: ['fast', 'slow'] }, 'fast', 'slow', '<oneOf:["fast","slow"]>'],
]) {
  test(`match distinguishes literal arguments from ${rule.policy} acceptance markers`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'trace-rule-'));
    try {
      const baseline = join(dir, 'baseline.json');
      const actual = join(dir, 'actual.json');
      const config = join(dir, 'config.json');
      const writeTrace = (file, value) => writeFileSync(file, JSON.stringify({
        version: 2, steps: [{ tool: 'Check', args: { value } }],
      }));
      writeFileSync(config, JSON.stringify({ argRules: [{ key: 'value', ...rule }] }));
      writeTrace(baseline, expected);
      writeTrace(actual, benign);
      assert.equal(invoke('match', actual, baseline, '--config', config).status, 0, rule.policy);
      writeTrace(actual, counterfeit);
      const result = invoke('match', actual, baseline, '--config', config);
      assert.equal(result.status, 1, rule.policy + ': ' + result.stdout + result.stderr);
      assert.match(result.stdout, /arguments differ/);
      // A raw JSON array must not collide with the new internal comparison representation either.
      writeTrace(actual, ['accepted', counterfeit]);
      assert.equal(invoke('match', actual, baseline, '--config', config).status, 1, rule.policy);
      // Preserve exact comparison for two identical unmatched values.
      writeTrace(baseline, counterfeit);
      writeTrace(actual, counterfeit);
      assert.equal(invoke('match', actual, baseline, '--config', config).status, 0, rule.policy);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('match refuses malformed config files rather than returning a passing verdict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-config-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    const config = join(dir, 'config.json');
    const writeTrace = (file, ok) => writeFileSync(file, JSON.stringify({
      version: 2, steps: [{ tool: 'Check', args: {}, ok }],
    }));
    writeTrace(baseline, true);
    writeTrace(actual, false);
    const cases = [
      ['{"outcome":"assert"}', /unknown config field "outcome"/],
      ['null', /config must be an object/],
      ['[]', /config must be an object/],
      ['"outcomes"', /config must be an object/],
      ['{', /not valid JSON/],
    ];
    for (const [contents, diagnostic] of cases) {
      writeFileSync(config, contents);
      const result = invoke('match', actual, baseline, '--config', config);
      assert.equal(result.status, 2, contents + ': ' + result.stdout + result.stderr);
      assert.match(result.stderr, diagnostic);
      assert.equal(result.stdout, '');
    }
    writeFileSync(config, '{"outcomes":"assert"}');
    const result = invoke('match', actual, baseline, '--config', config);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /outcome assertions differ/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extract refuses to overwrite its transcript through a direct, symbolic or hard-linked path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-extract-'));
  try {
    const source = join(dir, 'source.jsonl');
    const original = JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'sample.txt' } },
    ] } }) + '\n';
    writeFileSync(source, original);
    const symbolic = join(dir, 'symbolic.json');
    const hard = join(dir, 'hard.json');
    symlinkSync(source, symbolic);
    linkSync(source, hard);
    for (const output of [source, symbolic, hard]) {
      writeFileSync(source, original);
      const result = invoke('extract', source, '-o', output);
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, /same file/);
      assert.equal(readFileSync(source, 'utf8'), original);
    }
    const target = join(dir, 'trace.json');
    writeFileSync(target, 'old output');
    const alias = join(dir, 'output.json');
    symlinkSync(target, alias);
    assert.equal(invoke('extract', source, '-o', alias).status, 0);
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).steps[0].tool, 'Read');
    assert.equal(lstatSync(alias).isSymbolicLink(), true);
    assert.equal(readFileSync(source, 'utf8'), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('match preserves ordinary JSON keys named __proto__ at either depth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-jsonkeys-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    for (const [expectedArgs, actualArgs] of [
      ['{"__proto__":{"mode":"read"}}', '{"__proto__":{"mode":"write"}}'],
      ['{"options":{"__proto__":{"mode":"read"}}}', '{"options":{"__proto__":{"mode":"write"}}}'],
      ['{"__proto__":"read"}', '{}'],
    ]) {
      const save = (file, args) => writeFileSync(file, '{"version":2,"steps":[{"tool":"Check","args":' + args + '}]}');
      save(baseline, expectedArgs);
      save(actual, actualArgs);
      const result = invoke('match', actual, baseline);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      save(actual, expectedArgs);
      assert.equal(invoke('match', actual, baseline).status, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('allowed extra or missing calls do not hide changed batch boundaries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-batch-policy-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    const config = join(dir, 'config.json');
    const save = (file, calls) => writeFileSync(file, JSON.stringify({
      version: 2, steps: calls.map(([tool, group]) => ({ tool, group })),
    }));
    const sequential = [['Read', 0], ['Write', 1]];
    const parallel = [['Read', 8], ['Write', 8]];
    const withExtra = (calls) => [calls[0], ['Status', calls[0][1]], calls[1]];
    for (const policy of ['extra', 'missing']) {
      writeFileSync(config, JSON.stringify({ [policy]: 'allow' }));
      for (const [expected, run] of [[sequential, parallel], [parallel, sequential]]) {
        save(baseline, policy === 'extra' ? expected : withExtra(expected));
        save(actual, policy === 'extra' ? withExtra(run) : run);
        const result = invoke('match', actual, baseline, '--config', config);
        assert.equal(result.status, 1, policy + ': ' + result.stdout + result.stderr);
        assert.match(result.stdout, /batch boundary changed before Write/);
        // The same tolerated difference must still pass if the remaining batches agree.
        save(actual, policy === 'extra' ? withExtra(expected) : expected);
        assert.equal(invoke('match', actual, baseline, '--config', config).status, 0);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('strict match finds the compatible retry without changing recorded order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-strict-outcomes-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    const config = join(dir, 'config.json');
    const save = (file, calls) => writeFileSync(file, JSON.stringify({
      version: 2, steps: calls.map(([tool, ok]) => ({ tool, args: {}, ok })),
    }));
    const expected = [['Probe', true], ['Write', true]];
    const retried = [['Probe', false], ...expected];
    save(baseline, expected);
    save(actual, retried);
    writeFileSync(config, JSON.stringify({ order: 'strict', outcomes: 'assert', extra: 'allow' }));
    const pass = invoke('match', actual, baseline, '--config', config);
    assert.equal(pass.status, 0, pass.stdout + pass.stderr);

    writeFileSync(config, JSON.stringify({ order: 'strict', outcomes: 'assert', extra: 'fail' }));
    const fail = invoke('match', actual, baseline, '--config', config);
    assert.equal(fail.status, 1, fail.stdout + fail.stderr);
    assert.doesNotMatch(fail.stdout, /outcome assertions differ/);

    // A later successful retry cannot be moved before the Write.
    save(actual, [['Probe', false], ['Write', true], ['Probe', true]]);
    writeFileSync(config, JSON.stringify({ order: 'strict', outcomes: 'assert', extra: 'allow' }));
    const reordered = invoke('match', actual, baseline, '--config', config);
    assert.equal(reordered.status, 1, reordered.stdout + reordered.stderr);
    assert.match(reordered.stdout, /outcome assertions differ/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-finite tool arguments cannot silently become null or alter an extracted trace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-number-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    const transcript = join(dir, 'input.jsonl');
    const output = join(dir, 'output.json');
    const trace = (value) => '{"steps":[{"tool":"Check","args":{"limits":[{"value":' + value + '}]}}]}';
    writeFileSync(baseline, trace('null'));
    for (const invalid of ['1e400', '-1e400']) {
      writeFileSync(actual, trace(invalid));
      for (const [runFile, baseFile] of [[actual, baseline], [baseline, actual]]) {
        const result = invoke('match', runFile, baseFile, '--preset', 'strict');
        assert.equal(result.status, 2, result.stdout + result.stderr);
        assert.match(result.stderr, /non-finite number/);
        assert.equal(result.stdout, '');
      }
      writeFileSync(transcript, '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Check","input":{"value":' + invalid + '}}]}}\n');
      writeFileSync(output, 'prior snapshot');
      const result = invoke('extract', transcript, '-o', output);
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, /non-finite number/);
      assert.equal(readFileSync(output, 'utf8'), 'prior snapshot');
    }
    writeFileSync(actual, trace('null'));
    assert.equal(invoke('match', actual, baseline, '--preset', 'strict').status, 0);
    writeFileSync(baseline, trace('1e308'));
    writeFileSync(actual, trace('1e308'));
    assert.equal(invoke('match', actual, baseline, '--preset', 'strict').status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('match rejects ambiguous preset sources before issuing a verdict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-preset-conflict-'));
  try {
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ preset: 'loose' }));
    const conflict = invoke('match', run, snapshot, '--preset', 'strict', '--config', config);
    assert.equal(conflict.status, 2, conflict.stdout + conflict.stderr);
    assert.match(conflict.stderr, /conflicting preset/);
    assert.equal(conflict.stdout, '');
    // Config-only preset remains supported, as do matching declarations.
    assert.equal(invoke('match', run, snapshot, '--config', config).status, 0);
    assert.equal(invoke('match', run, snapshot, '--config', config, '--preset', 'loose').status, 0);
    writeFileSync(config, JSON.stringify({ outcomes: 'ignore' }));
    assert.equal(invoke('match', run, snapshot, '--preset', 'strict', '--config', config).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('match rejects extra trace paths instead of ignoring them', () => {
  const extra = invoke('match', run, snapshot, run);
  assert.equal(extra.status, 2, extra.stdout + extra.stderr);
  assert.match(extra.stderr, /exactly two/);
  assert.equal(extra.stdout, '');
});

test('matrix refuses empty or repeated fixture cases rather than certifying vacuous evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-matrix-'));
  try {
    const spec = join(dir, 'cases.json');
    const source = fixture('identical', 'baseline.trace.json');
    const caseDir = join(dir, 'identical');
    mkdirSync(caseDir);
    for (const name of ['baseline.trace.json', 'run.trace.json']) {
      writeFileSync(join(caseDir, name), readFileSync(source));
    }
    const valid = { dir: 'identical', kind: 'tolerated',
      expect: { strict: 'pass', default: 'pass', loose: 'pass' } };
    for (const [cases, expected] of [
      [[], /at least one case/],
      [[valid, valid], /duplicate case/],
      [[valid, { ...valid, dir: "./identical" }], /duplicate case/],
      [[{ ...valid, expect: { strict: 'pass', default: 'pass' } }], /missing or invalid expectation/],
    ]) {
      writeFileSync(spec, JSON.stringify({ cases }));
      const result = invoke('matrix', dir, '--json');
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.match(result.stderr, expected);
      assert.equal(result.stdout, '');
    }
    writeFileSync(spec, JSON.stringify({ cases: [valid] }));
    const result = invoke('matrix', dir, '--json');
    assert.equal(result.status, 0, result.stderr);
    const verdict = JSON.parse(result.stdout);
    assert.equal(verdict.cases.length, 1);
    assert.equal(verdict.mismatches, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('match fails closed on malformed explicit parallel batch IDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-invalid-batch-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    writeFileSync(baseline, '{"steps":[{"tool":"Read","group":0},{"tool":"Write","group":1}]}');
    for (const malformed of ['null', '"1"', '1.5', '1e400', '9007199254740993']) {
      writeFileSync(actual, '{"steps":[{"tool":"Read","group":0},{"tool":"Write","group":' + malformed + '}]}');
      for (const [runFile, baseFile] of [[actual, baseline], [baseline, actual]]) {
        const result = invoke('match', runFile, baseFile);
        assert.equal(result.status, 2, malformed + ': ' + result.stdout + result.stderr);
        assert.match(result.stderr, /non-safe-integer group/);
        assert.equal(result.stdout, '');
      }
    }
    // Distinct IDs outside the safe integer range can round to the same JS
    // number and falsely turn sequential tool calls into a parallel batch.
    writeFileSync(baseline, '{"steps":[{"tool":"Read","group":0},{"tool":"Write","group":0}]}');
    writeFileSync(actual, '{"steps":[{"tool":"Read","group":9007199254740992},{"tool":"Write","group":9007199254740993}]}');
    assert.equal(invoke('match', actual, baseline).status, 2);
    writeFileSync(baseline, '{"steps":[{"tool":"Read","group":0},{"tool":"Write","group":1}]}');
    // Omitted group IDs still mean individual calls; negative safe IDs are valid.
    writeFileSync(actual, '{"steps":[{"tool":"Read","group":-5},{"tool":"Write"}]}');
    assert.equal(invoke('match', actual, baseline).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('match identifies missing arguments distinctly from explicit null and inherited keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-arg-diff-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    writeFileSync(baseline, '{"steps":[{"tool":"Read","args":{"filter":null,"constructor":null,"__proto__":null}}]}');
    writeFileSync(actual, '{"steps":[{"tool":"Read","args":{}}]}');
    for (const [runFile, baseFile, reverse] of [[actual, baseline, false], [baseline, actual, true]]) {
      const result = invoke('match', runFile, baseFile, '--no-colour');
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /different arguments \(__proto__, constructor, filter\)/);
      for (const key of ['__proto__', 'constructor', 'filter']) {
        assert.ok(result.stdout.includes('- ' + key + ': ' + (reverse ? '<missing>' : 'null')));
        assert.ok(result.stdout.includes('+ ' + key + ': ' + (reverse ? 'null' : '<missing>')));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('match rejects imprecise exit-code evidence before comparing outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-exit-precision-'));
  try {
    const baseline = join(dir, 'baseline.json');
    const actual = join(dir, 'actual.json');
    const config = join(dir, 'config.json');
    writeFileSync(config, '{"outcomes":"assert"}');
    const save = (file, code) => writeFileSync(file,
      '{"version":2,"steps":[{"tool":"Check","ok":false,"exitCode":' + code + '}]}');
    // JSON.parse rounds these distinct integers to the same JS number.
    save(baseline, '9007199254740992');
    save(actual, '9007199254740993');
    const collision = invoke('match', actual, baseline, '--preset', 'strict', '--config', config);
    assert.equal(collision.status, 2, collision.stdout + collision.stderr);
    assert.match(collision.stderr, /non-safe-integer exitCode/);
    for (const malformed of ['-9007199254740993', '1.5', 'null', '"7"']) {
      save(baseline, '7');
      save(actual, malformed);
      for (const [a,b] of [[actual,baseline],[baseline,actual]]) {
        const result = invoke('match', a, b, '--preset', 'strict', '--config', config);
        assert.equal(result.status, 2, result.stdout + result.stderr);
        assert.match(result.stderr, /non-safe-integer exitCode/);
      }
    }
    save(actual, '7');
    assert.equal(invoke('match', actual, baseline, '--preset', 'strict', '--config', config).status, 0);
    save(actual, '8');
    assert.equal(invoke('match', actual, baseline, '--preset', 'strict', '--config', config).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('matrix refuses invalid options or surplus fixture paths instead of certifying the wrong suite', () => {
  const base = fileURLToPath(new URL('../fixtures', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'trace-matrix-options-'));
  try {
    // This deliberately broken suite must never be mistaken for the bundled fixtures.
    writeFileSync(join(dir, 'cases.json'), '{"cases":[]}');
    assert.equal(invoke('matrix', dir).status, 2);
    for (const [args, diagnostic] of [
      [['--config', dir], /unknown option --config for matrix/],
      [['--jsno'], /unknown option --jsno for matrix/],
      [['--json', '--json'], /duplicate option --json/],
      [[base, dir], /matrix accepts at most one fixture directory/],
    ]) {
      const result = invoke('matrix', ...args);
      assert.equal(result.status, 2, args.join(' ') + ': ' + result.stdout + result.stderr);
      assert.match(result.stderr, diagnostic);
      assert.equal(result.stdout, '');
    }
    for (const args of [['--json', base], [base, '--json'], ['--json']]) {
      const result = invoke('matrix', ...args);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).mismatches, 0);
      assert.ok(JSON.parse(result.stdout).cases.length > 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
