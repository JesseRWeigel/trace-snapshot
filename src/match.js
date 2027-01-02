// The matching engine.
//
// The whole comparison reduces to one idea: the order policy decides the GRANULARITY OF
// SORTING, and then the two step sequences are aligned with an LCS diff.
//
//   strict  no sorting at all, recorded order is the contract
//   groups  sort the keys inside each parallel batch, so three concurrent reads compare equal
//           in any order while write-then-read stays ordered, because they are separate batches
//   any     sort everything, the run becomes an unordered multiset
//
// Everything else (normalisers, per-key rules) is folded into the step key BEFORE the sort, and
// every rule is applied symmetrically to both sides so no pairing is needed to compute a key.

import { canonicalJson, groupsOf } from './trace.js';
import { resolveNormalisers, normaliseValue } from './normalise.js';
import { resolveConfig } from './presets.js';

/** Does an argRule key selector match this key? `/re/` form is a regex, otherwise exact. */
function keyMatches(selector, key) {
  if (selector.length > 1 && selector.startsWith('/') && selector.endsWith('/')) {
    return new RegExp(selector.slice(1, -1)).test(key);
  }
  return selector === key;
}

function ruleFor(cfg, tool, key) {
  for (const r of cfg.argRules) {
    if (r.tool !== undefined && r.tool !== tool) continue;
    if (keyMatches(r.key, key)) return r;
  }
  return null;
}

const DROP = Symbol('drop');

/**
 * Apply one argRule to a value, symmetrically. A pattern-shaped rule collapses the value to a
 * tagged value when the pattern is satisfied, and a differently tagged raw value otherwise.
 * Wrapping both prevents literal arguments colliding with acceptance markers. Identical unmatched
 * values still compare exactly. No knowledge of the other side is required.
 */
function applyRule(rule, value, normalisers) {
  switch (rule.policy) {
    case 'ignore':
      return DROP;
    case 'exact':
      return value;
    case 'normalised':
      return normaliseValue(value, normalisers, rule.key);
    case 'regex':
      return typeof value === 'string' && new RegExp(rule.pattern).test(value)
        ? ['accepted', `<regex:${rule.pattern}>`]
        : ['raw', value];
    case 'oneOf':
      return rule.values.some((v) => canonicalJson(v) === canonicalJson(value))
        ? ['accepted', `<oneOf:${canonicalJson(rule.values)}>`]
        : ['raw', value];
    case 'type': {
      const t = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
      return t === rule.type ? ['accepted', `<type:${rule.type}>`] : ['raw', value];
    }
    default:
      return value;
  }
}

/**
 * Reduce one step's arguments to the comparable form the config asks for.
 * @param {import('./trace.js').Step} step
 * @param {Set<string>|null} keepKeys  when allowExtraKeys is on, the keys the snapshot knows
 *                                     about for this tool; anything else is dropped
 */
export function comparableArgs(step, cfg, normalisers, keepKeys = null) {
  if (cfg.args === 'ignore' && cfg.argRules.length === 0) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of Object.keys(step.args).sort()) {
    if (keepKeys && !keepKeys.has(key)) continue;
    const rule = ruleFor(cfg, step.tool, key);
    let v;
    if (rule) {
      v = applyRule(rule, step.args[key], normalisers);
    } else if (cfg.args === 'ignore') {
      v = DROP;
    } else if (cfg.args === 'exact') {
      v = step.args[key];
    } else {
      v = normaliseValue(step.args[key], normalisers, key);
    }
    // JSON property names are data, including "__proto__"; ordinary assignment
    // would invoke Object.prototype's setter and drop this argument from the key.
    if (v !== DROP) Object.defineProperty(out, key, {
      value: v, enumerable: true, configurable: true, writable: true,
    });
  }
  return out;
}

/** The string two steps must share to count as the same call. */
export function stepKey(step, cfg, normalisers, keepKeys = null) {
  const args = comparableArgs(step, cfg, normalisers, keepKeys);
  return `${step.tool}${args === null ? '' : `(${canonicalJson(args)})`}`;
}

/** Order policy applied: produce the sequence of slots to align. */
function slotSequence(trace, cfg, normalisers, keepKeysByTool) {
  const keyed = trace.steps.map((s) => ({
    step: s,
    key: stepKey(s, cfg, normalisers, keepKeysByTool ? keepKeysByTool.get(s.tool) ?? new Set() : null),
    evidenceKey: cfg.outcomes === 'assert'
      ? canonicalJson({ ok: s.ok, exitCode: s.exitCode, artifacts: s.artifacts })
      : '',
  }));
  const compare = (a, b) => {
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return a.evidenceKey < b.evidenceKey ? -1 : a.evidenceKey > b.evidenceKey ? 1 : 0;
  };
  if (cfg.order === 'strict') return keyed;
  if (cfg.order === 'any') return [...keyed].sort(compare).map((slot) => ({ ...slot, scope: 0 }));
  // groups: sort inside each parallel batch only
  const out = [];
  for (const [scope, g] of groupsOf(trace).entries()) {
    const inGroup = g.map((s) => ({ ...keyed[s.i], scope }));
    inGroup.sort(compare);
    out.push(...inGroup);
  }
  return out;
}

/** Align structural keys. Strict outcome assertions break LCS ties by choosing
 * compatible recorded evidence without moving calls out of their recorded order.
 * Structural overlap always dominates: missing calls cannot hide bad evidence.
 */
function align(expected, actual, compatible = null) {
  const n = expected.length;
  const m = actual.length;
  const scale = compatible ? Math.min(n, m) + 1 : 1;
  // Use the ordinary 32-bit LCS table when the weighted score also fits.
  const maxScore = Math.min(n, m) * (scale + (compatible ? 1 : 0));
  const ScoreArray = maxScore <= 0xffffffff ? Uint32Array : Float64Array;
  const dp = new ScoreArray((n + 1) * (m + 1));
  const at = (i, j) => i * (m + 1) + j;
  const equal = (i, j) =>
    (expected[i].alignKey ?? expected[i].key) === (actual[j].alignKey ?? actual[j].key);
  const pairedScore = (i, j) => dp[at(i + 1, j + 1)] + scale +
    (compatible && compatible(expected[i], actual[j]) ? 1 : 0);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const skip = Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)]);
      const pair = equal(i, j) ? pairedScore(i, j) : 0;
      dp[at(i, j)] = Math.max(skip, pair);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (equal(i, j) && pairedScore(i, j) === dp[at(i, j)]) {
      ops.push({ op: 'equal', e: expected[i], a: actual[j] });
      i++;
      j++;
    } else if (dp[at(i + 1, j)] >= dp[at(i, j + 1)]) {
      ops.push({ op: 'delete', e: expected[i] });
      i++;
    } else {
      ops.push({ op: 'insert', a: actual[j] });
      j++;
    }
  }
  while (i < n) ops.push({ op: 'delete', e: expected[i++] });
  while (j < m) ops.push({ op: 'insert', a: actual[j++] });
  return ops;
}

/** Which argument keys differ between two steps of the same tool. */
function argDiff(e, a, cfg, normalisers) {
  const ea = comparableArgs(e.step, cfg, normalisers) ?? {};
  const aa = comparableArgs(a.step, cfg, normalisers) ?? {};
  const keys = [...new Set([...Object.keys(ea), ...Object.keys(aa)])].sort();
  const diffs = [];
  const own = (obj, key) => Object.hasOwn(obj, key) ? obj[key] : undefined;
  for (const k of keys) {
    const expected = own(ea, k);
    const actual = own(aa, k);
    // A missing key is distinct from a present JSON null, and an inherited
    // property is not evidence of an argument at all.
    if (Object.hasOwn(ea, k) !== Object.hasOwn(aa, k) || canonicalJson(expected) !== canonicalJson(actual)) {
      diffs.push({ key: k, expected, actual, expectedRaw: own(e.step.args, k), actualRaw: own(a.step.args, k) });
    }
  }
  return diffs;
}

function evidenceProblem(kind, e, a, message, expected, actual, extra = {}) {
  return {
    kind,
    tool: e.step.tool,
    expectedIndex: e.step.i,
    actualIndex: a.step.i,
    expected,
    actual,
    message: `step ${e.step.i} (${e.step.tool}): ${message}`,
    ...extra,
  };
}

function compareOutcome(e, a, expectedVersion, actualVersion) {
  if (expectedVersion < 2) {
    return [evidenceProblem(
      'outcome-unavailable', e, a,
      `snapshot outcome evidence is unavailable in legacy trace version ${expectedVersion}; expected recorded evidence, actual trace version ${actualVersion}`,
      'recorded outcome evidence', `trace version ${actualVersion}`,
    )];
  }
  if (actualVersion < 2) {
    return [evidenceProblem(
      'outcome-unavailable', e, a,
      `actual outcome evidence is unavailable in legacy trace version ${actualVersion}; expected trace version ${expectedVersion}, actual legacy trace version ${actualVersion}`,
      `trace version ${expectedVersion}`, `legacy trace version ${actualVersion}`,
    )];
  }
  const problems = [];
  if (e.step.ok === undefined) {
    problems.push(evidenceProblem(
      'outcome-unavailable', e, a,
      'snapshot completion status is unavailable; expected an explicit boolean, actual cannot be asserted',
      'boolean completion status', a.step.ok,
    ));
    return problems;
  }
  if (a.step.ok === undefined) {
    problems.push(evidenceProblem(
      'outcome-unavailable', e, a,
      `actual completion status is unavailable; expected ok=${e.step.ok}, actual unavailable`,
      e.step.ok, 'unavailable',
    ));
    return problems;
  }
  if (e.step.ok !== a.step.ok) {
    problems.push(evidenceProblem(
      'outcome', e, a,
      `completion status differs: expected ok=${e.step.ok}, actual ok=${a.step.ok}`,
      e.step.ok, a.step.ok,
    ));
  }
  if (e.step.exitCode !== undefined) {
    if (a.step.exitCode === undefined) {
      problems.push(evidenceProblem(
        'outcome-unavailable', e, a,
        `command exit code is unavailable: expected ${e.step.exitCode}, actual unavailable`,
        e.step.exitCode, 'unavailable', { field: 'exitCode' },
      ));
    } else if (e.step.exitCode !== a.step.exitCode) {
      problems.push(evidenceProblem(
        'exit-code', e, a,
        `command exit code differs: expected ${e.step.exitCode}, actual ${a.step.exitCode}`,
        e.step.exitCode, a.step.exitCode, { field: 'exitCode' },
      ));
    }
  }
  if (e.step.artifacts !== undefined) {
    if (a.step.artifacts === undefined) {
      for (const artifact of e.step.artifacts) {
        problems.push(evidenceProblem(
          'outcome-unavailable', e, a,
          `artifact ${JSON.stringify(artifact.path)} actual evidence is unavailable; expected a recorded artifact, actual unavailable`,
          artifact, 'unavailable', { field: 'artifacts', path: artifact.path },
        ));
      }
      return problems;
    }
    const actualByPath = new Map(a.step.artifacts.map((artifact) => [artifact.path, artifact]));
    for (const expectedArtifact of e.step.artifacts) {
      const actualArtifact = actualByPath.get(expectedArtifact.path);
      if (!actualArtifact) {
        problems.push(evidenceProblem(
          'outcome-unavailable', e, a,
          `artifact ${JSON.stringify(expectedArtifact.path)} actual evidence is unavailable; expected a recorded artifact, actual unavailable`,
          expectedArtifact, 'unavailable', { field: 'artifacts', path: expectedArtifact.path },
        ));
        continue;
      }
      if (expectedArtifact.exists !== actualArtifact.exists) {
        problems.push(evidenceProblem(
          'artifact-existence', e, a,
          `artifact ${JSON.stringify(expectedArtifact.path)} existence differs: expected ${expectedArtifact.exists}, actual ${actualArtifact.exists}`,
          expectedArtifact.exists, actualArtifact.exists, { field: 'exists', path: expectedArtifact.path },
        ));
        continue;
      }
      if (expectedArtifact.sha256 !== undefined) {
        if (actualArtifact.sha256 === undefined) {
          problems.push(evidenceProblem(
            'outcome-unavailable', e, a,
            `artifact ${JSON.stringify(expectedArtifact.path)} hash is unavailable: expected ${expectedArtifact.sha256}, actual unavailable`,
            expectedArtifact.sha256, 'unavailable', { field: 'sha256', path: expectedArtifact.path },
          ));
        } else if (expectedArtifact.sha256 !== actualArtifact.sha256) {
          problems.push(evidenceProblem(
            'artifact-hash', e, a,
            `artifact ${JSON.stringify(expectedArtifact.path)} hash differs: expected ${expectedArtifact.sha256}, actual ${actualArtifact.sha256}`,
            expectedArtifact.sha256, actualArtifact.sha256, { field: 'sha256', path: expectedArtifact.path },
          ));
        }
      }
    }
  }
  return problems;
}

function maximumCompatiblePairs(expected, actual, expectedVersion, actualVersion) {
  const compatible = expected.map((e) => actual
    .map((a, ai) => e.key === a.key && compareOutcome(e, a, expectedVersion, actualVersion).length === 0 ? ai : -1)
    .filter((ai) => ai >= 0));
  const actualToExpected = new Array(actual.length).fill(-1);
  const assign = (ei, seen) => {
    for (const ai of compatible[ei]) {
      if (seen.has(ai)) continue;
      seen.add(ai);
      if (actualToExpected[ai] === -1 || assign(actualToExpected[ai], seen)) {
        actualToExpected[ai] = ei;
        return true;
      }
    }
    return false;
  };
  for (let ei = 0; ei < expected.length; ei++) assign(ei, new Set());
  return actualToExpected
    .map((ei, ai) => ({ ei, ai }))
    .filter(({ ei }) => ei >= 0)
    .sort((x, y) => x.ei - y.ei);
}

function scopeBuckets(slots) {
  const byScope = new Map();
  slots.forEach((slot, index) => {
    if (!byScope.has(slot.scope)) byScope.set(slot.scope, new Map());
    const byKey = byScope.get(slot.scope);
    if (!byKey.has(slot.key)) byKey.set(slot.key, []);
    byKey.get(slot.key).push(index);
  });
  return byScope;
}

// Find a maximum-weight order-preserving alignment between parallel groups. Shared structural
// calls are the primary score. Compatible evidence breaks ties, and can select the right one of
// two otherwise identical surplus groups. The sparse Fenwick-tree alignment only creates edges
// for group pairs that share a structural key.
function alignedGroupScopes(expected, actual, expectedVersion, actualVersion) {
  const expectedBuckets = scopeBuckets(expected);
  const actualBuckets = scopeBuckets(actual);
  const expectedGroups = [...expectedBuckets.values()];
  const actualGroups = [...actualBuckets.values()];
  const actualByKey = new Map();
  actualGroups.forEach((byKey, scope) => {
    for (const [key, indexes] of byKey) {
      if (!actualByKey.has(key)) actualByKey.set(key, []);
      actualByKey.get(key).push({ scope, count: indexes.length });
    }
  });

  const scale = Math.min(expected.length, actual.length) + 1;
  const nodes = [];
  const tree = new Int32Array(actualGroups.length + 1);
  tree.fill(-1);
  const scoreOf = (nodeIndex) => nodeIndex < 0 ? 0 : nodes[nodeIndex].score;
  const query = (count) => {
    let best = -1;
    for (let p = count; p > 0; p -= p & -p) {
      if (scoreOf(tree[p]) > scoreOf(best)) best = tree[p];
    }
    return best;
  };
  const update = (position, nodeIndex) => {
    for (let p = position; p < tree.length; p += p & -p) {
      if (scoreOf(nodeIndex) > scoreOf(tree[p])) tree[p] = nodeIndex;
    }
  };

  expectedGroups.forEach((expectedByKey, expectedScope) => {
    const overlapByActual = new Map();
    for (const [key, expectedIndexes] of expectedByKey) {
      for (const candidate of actualByKey.get(key) ?? []) {
        const overlap = Math.min(expectedIndexes.length, candidate.count);
        overlapByActual.set(candidate.scope, (overlapByActual.get(candidate.scope) ?? 0) + overlap);
      }
    }
    const pending = [];
    for (const [actualScope, overlap] of [...overlapByActual].sort((a, b) => a[0] - b[0])) {
      const expectedSlots = [...expectedByKey.values()].flat().map((i) => expected[i]);
      const actualSlots = [...actualGroups[actualScope].values()].flat().map((i) => actual[i]);
      const evidenceMatches = maximumCompatiblePairs(
        expectedSlots, actualSlots, expectedVersion, actualVersion,
      ).length;
      const previous = query(actualScope);
      nodes.push({
        expectedScope,
        actualScope,
        previous,
        score: scoreOf(previous) + overlap * scale + evidenceMatches,
      });
      pending.push(nodes.length - 1);
    }
    // Delay updates until the whole expected group is evaluated, so it cannot pair twice.
    for (const nodeIndex of pending) update(nodes[nodeIndex].actualScope + 1, nodeIndex);
  });

  const pairs = [];
  for (let nodeIndex = query(actualGroups.length); nodeIndex >= 0; nodeIndex = nodes[nodeIndex].previous) {
    pairs.push(nodes[nodeIndex]);
  }
  return pairs.reverse();
}

// Calls with the same structural key are indistinguishable under groups/any ordering. Reorder all
// candidates before structural alignment so compatible evidence is paired even when an equivalent
// call becomes an allowed extra or missing call. Parallel calls only pair inside aligned groups.
function pairEquivalentOutcomes(expected, actual, cfg, expectedVersion, actualVersion) {
  if (cfg.order === 'strict') return;
  const expectedBuckets = scopeBuckets(expected);
  const actualBuckets = scopeBuckets(actual);
  const scopePairs = cfg.order === 'any'
    ? [{ expectedScope: 0, actualScope: 0 }]
    : alignedGroupScopes(expected, actual, expectedVersion, actualVersion);

  const expectedPair = new Map(scopePairs.map((pair, i) => [pair.expectedScope, i]));
  const actualPair = new Map(scopePairs.map((pair, i) => [pair.actualScope, i]));
  for (const slot of expected) {
    const pair = expectedPair.get(slot.scope);
    slot.alignKey = `${pair === undefined ? `expected:${slot.scope}` : `pair:${pair}`}\0${slot.key}`;
  }
  for (const slot of actual) {
    const pair = actualPair.get(slot.scope);
    slot.alignKey = `${pair === undefined ? `actual:${slot.scope}` : `pair:${pair}`}\0${slot.key}`;
  }

  for (const { expectedScope, actualScope } of scopePairs) {
    const expectedByKey = expectedBuckets.get(expectedScope);
    const actualByKey = actualBuckets.get(actualScope);
    if (!expectedByKey || !actualByKey) continue;
    for (const [key, expectedIndexes] of expectedByKey) {
      const actualIndexes = actualByKey.get(key);
      if (!actualIndexes) continue;
      const expectedSlots = expectedIndexes.map((i) => expected[i]);
      const actualSlots = actualIndexes.map((i) => actual[i]);
      const pairs = maximumCompatiblePairs(
        expectedSlots, actualSlots, expectedVersion, actualVersion,
      );
      const pairedExpected = new Set(pairs.map(({ ei }) => ei));
      const pairedActual = new Set(pairs.map(({ ai }) => ai));
      const orderedExpected = [
        ...pairs.map(({ ei }) => expectedSlots[ei]),
        ...expectedSlots.filter((_, ei) => !pairedExpected.has(ei)),
      ];
      const orderedActual = [
        ...pairs.map(({ ai }) => actualSlots[ai]),
        ...actualSlots.filter((_, ai) => !pairedActual.has(ai)),
      ];
      expectedIndexes.forEach((index, i) => { expected[index] = orderedExpected[i]; });
      actualIndexes.forEach((index, i) => { actual[index] = orderedActual[i]; });
    }
  }
}

/**
 * Compare a recorded run against a snapshot.
 * @param {import('./trace.js').Trace} actual
 * @param {import('./trace.js').Trace} expected
 * @param {object} [configInput]
 * @returns {{pass:boolean, config:object, ops:any[], problems:any[], summary:object}}
 */
export function matchTrace(actual, expected, configInput = {}) {
  const cfg = resolveConfig(configInput);
  const normalisers = resolveNormalisers(cfg.normalisers);

  // allowExtraKeys is approximated per tool name: the snapshot's known keys for a tool are the
  // union over its steps of that tool, and anything else in the run is dropped before keying.
  // This is pairing-free, which is what lets the whole comparison stay a string alignment.
  let keepKeysByTool = null;
  if (cfg.allowExtraKeys) {
    keepKeysByTool = new Map();
    for (const s of expected.steps) {
      if (!keepKeysByTool.has(s.tool)) keepKeysByTool.set(s.tool, new Set());
      for (const k of Object.keys(s.args)) keepKeysByTool.get(s.tool).add(k);
    }
  }

  const es = slotSequence(expected, cfg, normalisers, null);
  const as = slotSequence(actual, cfg, normalisers, keepKeysByTool);
  if (cfg.outcomes === 'assert') {
    pairEquivalentOutcomes(es, as, cfg, expected.version, actual.version);
  }
  const strictCompatibility = cfg.order === 'strict' && cfg.outcomes === 'assert'
    ? (e, a) => compareOutcome(e, a, expected.version, actual.version).length === 0
    : null;
  let ops = align(es, as, strictCompatibility);

  // A delete immediately followed by an insert of the same tool is an argument change, not a
  // pair of unrelated structural edits. Reporting it as a change is the difference between
  // "the trajectory diverged here" and a wall of red and green.
  const merged = [];
  for (let k = 0; k < ops.length; k++) {
    const cur = ops[k];
    const next = ops[k + 1];
    if (
      cur.op === 'delete' &&
      next &&
      next.op === 'insert' &&
      cur.e.step.tool === next.a.step.tool
    ) {
      merged.push({ op: 'change', e: cur.e, a: next.a, args: argDiff(cur.e, next.a, cfg, normalisers) });
      k++;
    } else {
      merged.push(cur);
    }
  }
  ops = merged;

  // A delete whose key reappears as an insert elsewhere is a move, not a loss plus a gain.
  //
  // The pairing is one to one and consumes as it goes. An earlier version kept one index per
  // key, so a run that dropped one of two identical calls and moved the other marked BOTH
  // deletes as moved: the genuinely missing call disappeared from the count and was reported
  // as an ordering change. With `missing: 'allow'` that turned a tolerated drop into a failure.
  const insertsByKey = new Map();
  ops.forEach((o, idx) => {
    if (o.op !== 'insert') return;
    if (!insertsByKey.has(o.a.key)) insertsByKey.set(o.a.key, []);
    insertsByKey.get(o.a.key).push(idx);
  });
  for (const o of ops) {
    if (o.op !== 'delete') continue;
    const queue = insertsByKey.get(o.e.key);
    if (!queue || queue.length === 0) continue;
    o.moved = true;
    ops[queue.shift()].moved = true;
  }

  const problems = [];
  for (const o of ops) {
    if (o.op === 'change') {
      problems.push({
        kind: 'args',
        tool: o.e.step.tool,
        expectedIndex: o.e.step.i,
        actualIndex: o.a.step.i,
        args: o.args,
        message:
          `${o.e.step.tool} called with different arguments (` +
          o.args.map((d) => d.key).join(', ') +
          ')',
      });
    } else if (o.op === 'delete') {
      if (o.moved) {
        problems.push({
          kind: 'order',
          tool: o.e.step.tool,
          expectedIndex: o.e.step.i,
          message: `${o.e.step.tool} moved relative to the snapshot`,
        });
      } else if (cfg.missing === 'fail') {
        problems.push({
          kind: 'missing',
          tool: o.e.step.tool,
          expectedIndex: o.e.step.i,
          message: `${o.e.step.tool} was in the snapshot and the run never called it`,
        });
      }
    } else if (o.op === 'insert' && !o.moved && cfg.extra === 'fail') {
      problems.push({
        kind: 'extra',
        tool: o.a.step.tool,
        actualIndex: o.a.step.i,
        message: `${o.a.step.tool} was called and is not in the snapshot`,
      });
    }
    if (o.op === 'equal' && cfg.outcomes === 'assert') {
      o.outcomeProblems = compareOutcome(o.e, o.a, expected.version, actual.version);
      problems.push(...o.outcomeProblems);
    }
  }

  // A flattened LCS can align calls even when two dependent turns were
  // merged into one parallel batch (or one parallel batch was split). In a
  // structurally passing match, compare consecutive aligned calls, skipping
  // only allowed extras and omissions. Otherwise a tolerated unrelated call
  // could hide a changed batch boundary. IDs are local to each recorder.
  if (cfg.order === 'groups' && problems.length === 0) {
    const aligned = ops.filter((o) => o.op === 'equal');
    for (let i = 1; i < aligned.length; i++) {
      const previous = aligned[i - 1];
      const current = aligned[i];
      const expectedBoundary = previous.e.scope !== current.e.scope;
      const actualBoundary = previous.a.scope !== current.a.scope;
      if (expectedBoundary !== actualBoundary) {
        const problem = {
          kind: 'order',
          tool: current.e.step.tool,
          expectedIndex: current.e.step.i,
          actualIndex: current.a.step.i,
          message: `batch boundary changed before ${current.e.step.tool}: expected ` +
            `${expectedBoundary ? 'a new batch' : 'the same batch'}, actual ` +
            `${actualBoundary ? 'a new batch' : 'the same batch'}`,
        };
        current.batchBoundaryProblem = problem;
        problems.push(problem);
      }
    }
  }

  // A malformed transcript may have omitted an entire tool call or result.
  // Even an identical-looking recovered prefix is not a complete assertion.
  for (const [side, trace] of [['snapshot', expected], ['run', actual]]) {
    if (trace.malformedLines > 0) problems.unshift({
      kind: 'trace-incomplete',
      message: `${side} contains ${trace.malformedLines} unparseable line(s); re-extract a complete transcript`,
    });
  }

  const summary = {
    equal: ops.filter((o) => o.op === 'equal').length,
    changed: ops.filter((o) => o.op === 'change').length,
    missing: ops.filter((o) => o.op === 'delete' && !o.moved).length,
    extra: ops.filter((o) => o.op === 'insert' && !o.moved).length,
    moved: ops.filter((o) => o.moved && o.op === 'delete').length,
    expectedSteps: expected.steps.length,
    actualSteps: actual.steps.length,
    outcomeProblems: problems.filter((p) => p.kind.startsWith('outcome') || p.kind.startsWith('exit-') || p.kind.startsWith('artifact-')).length,
  };

  return { pass: problems.length === 0, config: cfg, ops, problems, summary };
}
