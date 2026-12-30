// Where the line sits.
//
// A snapshot that fails on every run gets deleted by its owner inside a week. A snapshot that
// passes when the agent stopped calling a tool is worse, because it reports green forever.
// These three presets are the two ends of that dial and the point between them that this
// project argues for. The fixture matrix in scripts/verify.sh exercises all three, so both
// failure modes are demonstrated rather than asserted.

import { DEFAULT_NORMALISERS, resolveNormalisers } from './normalise.js';

/**
 * @typedef {object} MatchConfig
 * @property {'strict'|'groups'|'any'} order
 *   strict: positional, every call in recorded order.
 *   groups: calls issued in the same model turn (one parallel batch) are order-free among
 *           themselves; the batches themselves stay ordered. This is the honest model, because
 *           a batch is exactly the set the model chose to issue without seeing any result.
 *   any:    the whole run is an unordered multiset.
 * @property {'exact'|'normalised'|'ignore'} args
 * @property {string[]} normalisers
 * @property {ArgRule[]} argRules       per-tool/per-key overrides, first match wins
 * @property {'fail'|'allow'} extra     tool calls present in the run but not in the snapshot
 * @property {'fail'|'allow'} missing   tool calls in the snapshot the run did not make
 * @property {boolean} allowExtraKeys   tolerate argument keys the snapshot does not mention
 * @property {'ignore'|'assert'} outcomes compare recorded outcome evidence on aligned calls
 */

/**
 * @typedef {object} ArgRule
 * @property {string} [tool]    exact tool name, or omitted for any tool
 * @property {string} key       exact key name, or a /regex/ in slashes
 * @property {'exact'|'normalised'|'ignore'|'regex'|'oneOf'|'type'} policy
 * @property {string} [pattern] for policy regex
 * @property {any[]} [values]   for policy oneOf
 * @property {string} [type]    for policy type: string|number|boolean|object|array
 */

/** @type {Record<string, MatchConfig>} */
export const PRESETS = {
  // Everything compared raw, in recorded order. Included so the failure mode is demonstrable,
  // not because anyone should use it.
  strict: {
    order: 'strict',
    args: 'exact',
    normalisers: [],
    argRules: [],
    extra: 'fail',
    missing: 'fail',
    allowExtraKeys: false,
    outcomes: 'ignore',
  },

  // The recommendation: preserve argument values while tolerating order within parallel batches.
  default: {
    order: 'groups',
    args: 'normalised',
    normalisers: [...DEFAULT_NORMALISERS],
    argRules: [],
    extra: 'fail',
    missing: 'fail',
    allowExtraKeys: false,
    outcomes: 'ignore',
  },

  // Tool names only, unordered, missing calls tolerated. This is what a snapshot degrades into
  // after the third time someone "fixes" it by loosening it. It passes on a run that stopped
  // calling a tool entirely, which is the regression the snapshot existed to catch.
  loose: {
    order: 'any',
    args: 'ignore',
    normalisers: [],
    argRules: [],
    extra: 'allow',
    missing: 'allow',
    allowExtraKeys: true,
    outcomes: 'ignore',
  },
};

export const PRESET_NAMES = Object.freeze(Object.keys(PRESETS));

export class ConfigError extends Error {}

/** Merge a partial config over a preset, validating every field. */
export function resolveConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ConfigError('config must be an object');
  }
  for (const key of Object.keys(input)) {
    if (key !== 'preset' && !Object.hasOwn(PRESETS.default, key)) {
      throw new ConfigError(`unknown config field ${JSON.stringify(key)}`);
    }
  }
  const preset = input.preset ?? 'default';
  if (typeof preset !== 'string' || !Object.hasOwn(PRESETS, preset)) {
    throw new ConfigError(
      `unknown preset ${JSON.stringify(input.preset)}; known: ${PRESET_NAMES.join(', ')}`,
    );
  }
  const cfg = { ...PRESETS[preset], ...input };
  delete cfg.preset;

  const oneOf = (field, allowed) => {
    if (!allowed.includes(cfg[field])) {
      throw new ConfigError(
        `config.${field} must be one of ${allowed.join('|')}, got ${JSON.stringify(cfg[field])}`,
      );
    }
  };
  oneOf('order', ['strict', 'groups', 'any']);
  oneOf('args', ['exact', 'normalised', 'ignore']);
  oneOf('extra', ['fail', 'allow']);
  oneOf('missing', ['fail', 'allow']);
  oneOf('outcomes', ['ignore', 'assert']);
  if (typeof cfg.allowExtraKeys !== 'boolean') throw new ConfigError('config.allowExtraKeys must be boolean');
  if (!Array.isArray(cfg.normalisers)) throw new ConfigError('config.normalisers must be an array');
  resolveNormalisers(cfg.normalisers);
  if (!Array.isArray(cfg.argRules)) throw new ConfigError('config.argRules must be an array');
  for (const r of cfg.argRules) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.key !== 'string') {
      throw new ConfigError('every argRule needs a string key');
    }
    for (const key of Object.keys(r)) {
      if (!['tool', 'key', 'policy', 'pattern', 'values', 'type'].includes(key)) {
        throw new ConfigError(`unknown argRule field ${JSON.stringify(key)}`);
      }
    }
    if (r.tool !== undefined && typeof r.tool !== 'string') throw new ConfigError('argRule.tool must be a string');
    if (r.key.length > 1 && r.key.startsWith('/') && r.key.endsWith('/')) {
      validateRegex(r.key.slice(1, -1));
    }
    oneOfRule(r);
  }
  return cfg;
}

function validateRegex(pattern) {
  try { new RegExp(pattern); }
  catch { throw new ConfigError(`invalid argRule regex ${JSON.stringify(pattern)}`); }
}

function oneOfRule(r) {
  const allowed = ['exact', 'normalised', 'ignore', 'regex', 'oneOf', 'type'];
  if (!allowed.includes(r.policy)) {
    throw new ConfigError(`argRule.policy must be one of ${allowed.join('|')}, got ${JSON.stringify(r.policy)}`);
  }
  if (r.policy === 'regex' && typeof r.pattern !== 'string') {
    throw new ConfigError('argRule with policy regex needs a pattern');
  }
  if (r.policy === 'regex') validateRegex(r.pattern);
  if (r.policy === 'oneOf' && !Array.isArray(r.values)) {
    throw new ConfigError('argRule with policy oneOf needs values');
  }
  if (r.policy === 'type' && !['string', 'number', 'boolean', 'object', 'array', 'null'].includes(r.type)) {
    throw new ConfigError('argRule.type must be string|number|boolean|object|array|null');
  }
}
