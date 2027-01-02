#!/usr/bin/env node
// trace-snapshot CLI.
//
//   trace-snapshot extract <session.jsonl> [-o out.json]     read a Claude Code transcript
//   trace-snapshot match <run.json> <snapshot.json> [--preset default] [--config c.json]
//   trace-snapshot matrix [fixtures-dir] [--json]            every fixture pair x every preset
//   trace-snapshot measure <dir-or-file>...                  opt-in normaliser candidates in a corpus
//   trace-snapshot normalisers                               what the defaults do and why

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrace, serialiseTrace, makeTrace, TraceError } from './trace.js';
import { fromClaudeTranscript } from './record.js';
import { matchTrace } from './match.js';
import { renderDiff } from './diff.js';
import { ConfigError, PRESETS, PRESET_NAMES } from './presets.js';
import { NORMALISERS, DEFAULT_NORMALISERS, OPTIONAL_NORMALISERS, normaliserHits } from './normalise.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function die(msg, code = 2) {
  process.stderr.write(`trace-snapshot: ${msg}\n`);
  process.exit(code);
}

function flag(argv, name, fallback = undefined) {
  const i = argv.indexOf(name);
  if (i === -1) return fallback;
  return argv[i + 1];
}

function cmdExtract(argv) {
  const file = positionalArgs(argv)[0];
  if (!file) die('extract needs a transcript path');
  if (!fs.existsSync(file)) die(`no such file: ${file}`);
  // Capture the identity of the actual transcript read, not merely its path spelling.
  const sourceFd = fs.openSync(file, 'r');
  let sourceStat, input;
  try {
    sourceStat = fs.fstatSync(sourceFd, { bigint: true });
    input = fs.readFileSync(sourceFd, 'utf8');
  } finally {
    fs.closeSync(sourceFd);
  }
  const trace = fromClaudeTranscript(input, { name: path.basename(file, '.jsonl') });
  const out = flag(argv, '-o');
  const text = serialiseTrace(trace);
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    // Open without truncating. Check the actual output descriptor so direct paths,
    // symlinks and hard links cannot replace their own source transcript.
    let outputFd;
    try {
      outputFd = fs.openSync(out, fs.constants.O_WRONLY | fs.constants.O_CREAT |
        (fs.constants.O_NONBLOCK ?? 0));
      const target = fs.fstatSync(outputFd, { bigint: true });
      if (target.dev === sourceStat.dev && target.ino === sourceStat.ino) {
        throw new Error('input transcript and output refer to the same file; nothing was written');
      }
      if (!target.isFile()) throw new Error('extract output must be a regular file');
      fs.ftruncateSync(outputFd, 0);
      fs.writeFileSync(outputFd, text);
    } catch (error) {
      die(`could not write extract output: ${error.message}`);
    } finally {
      if (outputFd !== undefined) fs.closeSync(outputFd);
    }
    process.stdout.write(
      `${trace.steps.length} tool calls in ${new Set(trace.steps.map((s) => s.group)).size} batches, ` +
        `${trace.prose.length} prose blocks, ${trace.malformedLines} unparseable lines -> ${out}\n`,
    );
  } else {
    process.stdout.write(text);
  }
  return 0;
}

function loadConfig(argv) {
  const preset = flag(argv, '--preset', 'default');
  if (!PRESET_NAMES.includes(preset)) die(`unknown preset ${preset}; known: ${PRESET_NAMES.join(', ')}`);
  let cfg = { preset };
  const cfgFile = flag(argv, '--config');
  if (cfgFile) {
    if (!fs.existsSync(cfgFile)) die(`no such config: ${cfgFile}`);
    let input;
    try {
      input = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) die(`${cfgFile}: not valid JSON: ${error.message}`);
      throw error;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      die(`${cfgFile}: config must be an object`);
    }
    for (const key of Object.keys(input)) {
      if (key !== 'preset' && !Object.hasOwn(PRESETS.default, key)) {
        die(`${cfgFile}: unknown config field ${JSON.stringify(key)}`);
      }
    }
    if (argv.includes('--preset') && Object.hasOwn(input, 'preset') && input.preset !== preset) {
      die(`${cfgFile}: conflicting preset declarations in --preset and config`);
    }
    cfg = { ...cfg, ...input };
  }
  return cfg;
}

function readTrace(p) {
  if (!fs.existsSync(p)) die(`no such trace: ${p}`);
  return parseTrace(fs.readFileSync(p, 'utf8'), p);
}

// Flags that consume the next argument. The earlier version skipped the following argument
// after ANY `--flag`, so `match a.json b.json --no-colour --preset default` swallowed
// `--preset` and silently compared with the wrong config. Only value-taking flags skip.
const VALUE_FLAGS = new Set(['--preset', '--config', '-o', '--limit', '--min-calls']);

export function positionalArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (VALUE_FLAGS.has(argv[i])) { i++; continue; }
    if (argv[i].startsWith('-')) continue;
    out.push(argv[i]);
  }
  return out;
}

// A permissive parser is dangerous for match: a typo or missing configuration
// must not silently evaluate against the default policy and return a passing result.
function validateMatchOptions(argv) {
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (!option.startsWith('-')) continue;
    if (!['--preset', '--config', '--no-colour'].includes(option)) die(`unknown option ${option} for match`);
    if (seen.has(option)) die(`duplicate option ${option}`);
    seen.add(option);
    if (VALUE_FLAGS.has(option)) {
      const value = argv[++i];
      if (!value || value.startsWith('-')) die(`${option} requires a value`);
    }
  }
}

function cmdMatch(argv) {
  validateMatchOptions(argv);
  const positional = positionalArgs(argv);
  if (positional.length !== 2) die('match needs exactly two trace paths: <run.json> <snapshot.json>');
  const actual = readTrace(positional[0]);
  const expected = readTrace(positional[1]);
  let result;
  try {
    result = matchTrace(actual, expected, loadConfig(argv));
  } catch (error) {
    if (error instanceof ConfigError) die(error.message);
    throw error;
  }
  process.stdout.write(renderDiff(result, { colour: process.stdout.isTTY && !argv.includes('--no-colour') }) + '\n');
  return result.pass ? 0 : 1;
}

function loadCases(dir) {
  const casesFile = path.join(dir, 'cases.json');
  if (!fs.existsSync(casesFile)) die(`no cases.json in ${dir}`);
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) die(`${casesFile}: not valid JSON: ${error.message}`);
    throw error;
  }
  // A successful matrix must contain actual, distinct fixture pairs with
  // explicit expectations. An empty manifest previously exited 0.
  if (!Array.isArray(spec?.cases) || spec.cases.length === 0) {
    die(`${casesFile}: expected at least one case`);
  }
  const seen = new Set();
  for (const c of spec.cases) {
    if (typeof c?.dir !== 'string' || !c.dir.trim()) die(`${casesFile}: case needs a directory`);
    const casePath = path.resolve(path.join(dir, c.dir));
    if (seen.has(casePath)) die(`${casesFile}: duplicate case ${JSON.stringify(c.dir)}`);
    seen.add(casePath);
    for (const preset of PRESET_NAMES) {
      if (!['pass', 'fail'].includes(c.expect?.[preset])) {
        die(`${casesFile}: missing or invalid expectation for ${c.dir} (${preset})`);
      }
    }
  }
  return spec;
}

function cmdMatrix(argv) {
  // Matrix is a validation command: a typo or discarded fixture path must
  // never silently fall back to the passing bundled suite.
  let json = false;
  for (const option of argv.filter((arg) => arg.startsWith('-'))) {
    if (option !== '--json') die(`unknown option ${option} for matrix`);
    if (json) die('duplicate option --json');
    json = true;
  }
  const positional = positionalArgs(argv);
  if (positional.length > 1) die('matrix accepts at most one fixture directory');
  const dir = positional[0] ?? path.join(ROOT, 'fixtures');
  const spec = loadCases(dir);
  const rows = [];
  let mismatches = 0;

  for (const c of spec.cases) {
    const a = readTrace(path.join(dir, c.dir, 'baseline.trace.json'));
    const b = readTrace(path.join(dir, c.dir, 'run.trace.json'));
    const row = { case: c.dir, kind: c.kind, results: {}, expected: c.expect, ok: true, problems: {} };
    for (const preset of PRESET_NAMES) {
      const r = matchTrace(b, a, { preset });
      row.results[preset] = r.pass ? 'pass' : 'fail';
      row.problems[preset] = r.problems.map((p) => p.kind);
      if (c.expect[preset] !== row.results[preset]) {
        row.ok = false;
        mismatches++;
      }
    }
    rows.push(row);
  }

  if (json) {
    process.stdout.write(JSON.stringify({ cases: rows, mismatches }, null, 2) + '\n');
  } else {
    const w = Math.max(18, ...rows.map((r) => r.case.length));
    const cw = 9;
    process.stdout.write(
      `${'case'.padEnd(w)}  ${PRESET_NAMES.map((p) => p.padEnd(cw)).join('')}should be\n`,
    );
    process.stdout.write(`${'-'.repeat(w)}  ${'-'.repeat(PRESET_NAMES.length * cw)}----------\n`);
    for (const r of rows) {
      process.stdout.write(
        `${r.case.padEnd(w)}  ${PRESET_NAMES.map((p) => r.results[p].padEnd(cw)).join('')}` +
          `${r.kind}${r.ok ? '' : '   <-- DOES NOT MATCH DECLARED EXPECTATION'}\n`,
      );
    }
    process.stdout.write(
      `\n${rows.length} cases x ${PRESET_NAMES.length} presets = ${rows.length * PRESET_NAMES.length} cells, ` +
        `${mismatches} disagree with fixtures/cases.json\n`,
    );
  }
  return mismatches === 0 ? 0 : 1;
}

function* walkJsonl(target) {
  const st = fs.statSync(target);
  if (st.isFile()) {
    yield target;
    return;
  }
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    const p = path.join(target, e.name);
    if (e.isDirectory()) yield* walkJsonl(p);
    else if (e.name.endsWith('.jsonl')) yield p;
  }
}

function cmdMeasure(argv) {
  // `measure dir --limit 5` used to treat "5" as a second directory and die on it.
  const targets = positionalArgs(argv);
  if (targets.length === 0) die('measure needs a directory or file');
  const limit = Number(flag(argv, '--limit', '40'));
  const minCalls = Number(flag(argv, '--min-calls', '5'));

  const files = [];
  for (const t of targets) {
    if (!fs.existsSync(t)) die(`no such path: ${t}`);
    for (const f of walkJsonl(t)) files.push(f);
  }
  files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);

  const totals = Object.fromEntries(DEFAULT_NORMALISERS.map((n) => [n, 0]));
  const availableTotals = Object.fromEntries(OPTIONAL_NORMALISERS.map((n) => [n, 0]));
  let sessions = 0;
  let calls = 0;
  let batches = 0;
  let parallelBatches = 0;
  let leaves = 0;
  let changedCalls = 0;
  let availableChangedCalls = 0;
  let malformed = 0;

  for (const f of files) {
    if (sessions >= limit) break;
    let trace;
    try {
      trace = fromClaudeTranscript(fs.readFileSync(f, 'utf8'));
    } catch {
      continue;
    }
    if (trace.steps.length < minCalls) continue;
    sessions++;
    malformed += trace.malformedLines;
    const seen = new Map();
    for (const s of trace.steps) {
      calls++;
      leaves += countLeaves(s.args);
      const hits = normaliserHits(s.args);
      let any = false;
      for (const [k, v] of Object.entries(hits)) {
        totals[k] += v;
        if (v) any = true;
      }
      if (any) changedCalls++;
      const availableHits = normaliserHits(s.args, OPTIONAL_NORMALISERS);
      let anyAvailable = false;
      for (const [k, v] of Object.entries(availableHits)) {
        availableTotals[k] += v;
        if (v) anyAvailable = true;
      }
      if (anyAvailable) availableChangedCalls++;
      seen.set(s.group, (seen.get(s.group) ?? 0) + 1);
    }
    batches += seen.size;
    for (const n of seen.values()) if (n > 1) parallelBatches++;
  }

  const out = {
    sessions,
    calls,
    batches,
    parallelBatches,
    argLeaves: leaves,
    callsTouchedByADefaultNormaliser: changedCalls,
    malformedLines: malformed,
    hitsByNormaliser: totals,
    callsTouchedByAnAvailableNormaliser: availableChangedCalls,
    availableHitsByNormaliser: availableTotals,
  };
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return sessions > 0 ? 0 : 1;
  }
  process.stdout.write(
    `${sessions} sessions, ${calls} tool calls, ${batches} batches (${parallelBatches} with more than one call), ` +
      `${leaves} argument leaf values\n`,
  );
  process.stdout.write(
    `${changedCalls} calls (${pct(changedCalls, calls)}) contain at least one value a default normaliser rewrites\n`,
  );
  for (const [k, v] of Object.entries(totals).sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${k.padEnd(20)} ${String(v).padStart(7)}  ${pct(v, leaves)} of leaves\n`);
  }
  process.stdout.write(
    `${availableChangedCalls} calls (${pct(availableChangedCalls, calls)}) contain at least one value ` +
      'an available opt-in normaliser would rewrite\n',
  );
  for (const [k, v] of Object.entries(availableTotals).sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${k.padEnd(20)} ${String(v).padStart(7)}  ${pct(v, leaves)} of leaves\n`);
  }
  return sessions > 0 ? 0 : 1;
}

function pct(a, b) {
  return b === 0 ? '0.0%' : `${((100 * a) / b).toFixed(1)}%`;
}

function countLeaves(v) {
  if (Array.isArray(v)) return v.reduce((n, x) => n + countLeaves(x), 0);
  if (v && typeof v === 'object') return Object.values(v).reduce((n, x) => n + countLeaves(x), 0);
  return 1;
}

function cmdNormalisers(argv) {
  if (argv.includes('--json')) {
    process.stdout.write(
      JSON.stringify(
        {
          default: DEFAULT_NORMALISERS.map((n) => ({ name: n, why: NORMALISERS[n].why })),
          optional: OPTIONAL_NORMALISERS.map((n) => ({ name: n, why: NORMALISERS[n].why })),
        },
        null,
        2,
      ) + '\n',
    );
    return 0;
  }
  process.stdout.write(`on by default (${DEFAULT_NORMALISERS.length}):\n`);
  if (DEFAULT_NORMALISERS.length === 0) {
    process.stdout.write('  none; every argument value is compared\n');
  }
  for (const n of DEFAULT_NORMALISERS) process.stdout.write(`  ${n.padEnd(20)} ${NORMALISERS[n].why}\n`);
  process.stdout.write(`\noff by default (${OPTIONAL_NORMALISERS.length}):\n`);
  for (const n of OPTIONAL_NORMALISERS) process.stdout.write(`  ${n.padEnd(20)} ${NORMALISERS[n].why}\n`);
  return 0;
}

function cmdPresets(argv) {
  process.stdout.write(JSON.stringify(PRESETS, null, 2) + '\n');
  return 0;
}

const COMMANDS = {
  extract: cmdExtract,
  match: cmdMatch,
  matrix: cmdMatrix,
  measure: cmdMeasure,
  normalisers: cmdNormalisers,
  presets: cmdPresets,
};

export function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help') {
    process.stdout.write(
      'trace-snapshot <command>\n\n' +
        '  extract <session.jsonl> [-o out.json]\n' +
        '  match <run.json> <snapshot.json> [--preset strict|default|loose] [--config c.json]\n' +
        '  matrix [fixtures-dir] [--json]\n' +
        '  measure <dir-or-file>... [--limit N] [--json]\n' +
        '  normalisers [--json]\n' +
        '  presets\n',
    );
    return cmd ? 0 : 2;
  }
  const fn = COMMANDS[cmd];
  if (!fn) die(`unknown command ${cmd}; try --help`);
  try {
    return fn(rest);
  } catch (error) {
    if (error instanceof TraceError) die(error.message);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)));
}
