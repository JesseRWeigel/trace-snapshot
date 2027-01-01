// `toMatchAgentTrace`, in the Jest/Vitest custom matcher protocol.
//
//   import { expect } from 'vitest';
//   import { toMatchAgentTrace } from 'trace-snapshot';
//   expect.extend({ toMatchAgentTrace });
//
//   expect(rec.trace()).toMatchAgentTrace('search-flow');
//   expect(rec.trace()).toMatchAgentTrace('search-flow', {
//     order: 'strict',
//     argRules: [{ tool: 'Bash', key: 'command', policy: 'regex', pattern: '^git ' }],
//   });
//
// The protocol contract this implements, and which tests/test_matcher.js pins:
//   - called with `this` bound to a matcher context carrying `isNot` and optionally `testPath`
//   - first argument is the received value, the rest are the matcher's own arguments
//   - returns `{ pass: boolean, message: () => string }`
//   - when `isNot` is set the message must describe the inverted expectation

import path from 'node:path';
import { makeTrace } from './trace.js';
import { resolveConfig } from './presets.js';
import { matchTrace } from './match.js';
import { renderDiff } from './diff.js';
import { readSnapshot, writeSnapshot, shouldUpdate, UPDATE_ENV } from './snapshot.js';

/** Coerce whatever the test passed into a trace, so a recorder or a plain object both work. */
function asTrace(received) {
  if (received && typeof received.trace === 'function') return received.trace();
  if (received && Array.isArray(received.steps)) return makeTrace(received);
  throw new TypeError(
    'toMatchAgentTrace expects a trace, a recorder, or an object with a steps array, got ' +
      Object.prototype.toString.call(received),
  );
}

// Creation and update must not certify a run that could never serve as an
// outcome-asserting baseline. Keep this guard at the write boundary: permitted
// extra or missing calls need not defeat a comparison against an existing snapshot.
function invalidOutcomeBaseline(trace, config) {
  if (config.outcomes !== 'assert' || trace.steps.length === 0) return null;
  if (trace.version < 2) return 'legacy trace version cannot store outcome evidence';
  const unavailable = trace.steps.find((step) => typeof step.ok !== 'boolean');
  return unavailable
    ? `step ${unavailable.i} (${unavailable.tool}) completion status is unavailable`
    : null;
}

function refuseOutcomeWrite(trace, config) {
  const problem = invalidOutcomeBaseline(trace, config);
  return problem === null ? null : {
    pass: false,
    message: () => `${problem}; refusing to create or update an outcome-asserting snapshot`,
  };
}

export function toMatchAgentTrace(received, nameOrOptions, maybeOptions) {
  const isNot = this?.isNot === true;
  const name = typeof nameOrOptions === 'string' ? nameOrOptions : nameOrOptions?.name;
  const options = (typeof nameOrOptions === 'string' ? maybeOptions : nameOrOptions) ?? {};
  if (!name) {
    if (isNot) throw new Error('toMatchAgentTrace needs a snapshot name');
    return {
      pass: false,
      message: () => 'toMatchAgentTrace needs a snapshot name, for example toMatchAgentTrace("search-flow")',
    };
  }

  // Storage controls are not comparison options. Validate the comparison
  // before any first-run or update write can bless an invalid configuration.
  const { name: _name, dir: _dir, env: _env, ...comparison } = options;
  const config = resolveConfig(comparison);
  const actual = asTrace(received);
  if (actual.malformedLines > 0) {
    if (isNot) throw new Error('refusing to match an incomplete snapshot: run contains unparseable lines');
    return {
      pass: false,
      message: () => `run contains ${actual.malformedLines} unparseable line(s); refusing to match or write an incomplete snapshot`,
    };
  }
  const dir =
    options.dir ??
    (this?.testPath ? path.dirname(this.testPath) : process.cwd());

  const snap = readSnapshot(dir, name);
  const env = options.env ?? process.env;

  if (snap.status === 'absent') {
    // A negated assertion is a comparison, never a baseline writer. Throw instead
    // of returning false, which the test runner would invert into success.
    if (isNot) throw new Error(`negated toMatchAgentTrace requires an existing snapshot at ${snap.file}`);
    // Writing a snapshot on first sight is convenient locally and dangerous in CI, where it
    // turns a missing baseline into a silent pass forever. So CI must be told explicitly.
    if (env.CI && !shouldUpdate(env)) {
      return {
        pass: false,
        message: () =>
          `no trace snapshot at ${snap.file}\n` +
          `  Refusing to create one under CI, because a snapshot written by the run it is meant\n` +
          `  to check asserts nothing. Commit the snapshot, or set ${UPDATE_ENV}=1 deliberately.`,
      };
    }
    const refused = refuseOutcomeWrite(actual, config);
    if (refused) return refused;
    writeSnapshot(dir, name, { ...actual, name });
    return {
      pass: true,
      message: () => `wrote a new trace snapshot at ${snap.file} (${actual.steps.length} calls)`,
    };
  }

  if (isNot && snap.trace.malformedLines > 0) {
    throw new Error('refusing to match an incomplete snapshot: baseline contains unparseable lines');
  }
  const result = matchTrace(actual, snap.trace, config);

  if (!isNot && !result.pass && shouldUpdate(env)) {
    const refused = refuseOutcomeWrite(actual, config);
    if (refused) return refused;
    writeSnapshot(dir, name, { ...actual, name });
    return {
      pass: true,
      message: () => `updated the trace snapshot at ${snap.file} (${UPDATE_ENV} was set)`,
    };
  }

  return {
    pass: result.pass,
    result,
    message: () =>
      isNot
        ? `expected the run NOT to match the trace snapshot ${name}, and it matched ` +
          `(${result.summary.equal} calls aligned)`
        : `${snap.file}\n${renderDiff(result, { colour: false })}`,
  };
}

/** Convenience for `expect.extend`. */
export const traceMatchers = { toMatchAgentTrace };
