// Recording. The grouping rule is the part with teeth: calls issued in one model turn form a
// batch, and the batch boundary is what makes "three parallel reads" order-free while
// "write then read" stays ordered.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecorder, fromAiSdkResult, fromClaudeTranscript, RecordError } from '../src/record.js';
import { matchTrace } from '../src/match.js';
import { groupsOf } from '../src/trace.js';

// --- live recorder -----------------------------------------------------------------------

const tools = () => ({
  read: { description: 'read a file', parameters: { type: 'object' }, execute: async (a) => `contents of ${a.path}` },
  boom: { execute: async () => { throw new Error('tool exploded'); } },
  notATool: { description: 'no execute function' },
});

test('wrapTools records name and arguments and returns the tool result untouched', async () => {
  const rec = createRecorder();
  const w = rec.wrapTools(tools());
  assert.equal(await w.read.execute({ path: 'a.ts' }), 'contents of a.ts');
  const t = rec.trace();
  assert.equal(t.steps.length, 1);
  assert.equal(t.steps[0].tool, 'read');
  assert.deepEqual(t.steps[0].args, { path: 'a.ts' });
});

test('wrapTools preserves the rest of the tool definition', () => {
  const w = createRecorder().wrapTools(tools());
  assert.equal(w.read.description, 'read a file');
  assert.deepEqual(w.read.parameters, { type: 'object' });
  assert.equal(w.notATool.description, 'no execute function');
});

test('a tool that throws is still recorded, and the error is rethrown unchanged', async () => {
  const rec = createRecorder();
  const w = rec.wrapTools(tools());
  await assert.rejects(() => w.boom.execute({}), /tool exploded/);
  const t = rec.trace();
  assert.equal(t.steps.length, 1);
  assert.equal(t.steps[0].ok, false, 'a failed call must not be lost from the trace');
});

test('stepBoundary is what creates a batch', async () => {
  const rec = createRecorder();
  const w = rec.wrapTools(tools());
  await Promise.all([w.read.execute({ path: 'a' }), w.read.execute({ path: 'b' })]);
  rec.stepBoundary({ text: 'read both' });
  await w.read.execute({ path: 'c' });
  rec.stepBoundary({ text: 'and then c' });
  const t = rec.trace();
  assert.deepEqual(groupsOf(t).map((g) => g.length), [2, 1]);
  assert.deepEqual(t.prose, ['read both', 'and then c']);
});

test('negative control: without a stepBoundary every call lands in one batch, so ordering is not asserted', async () => {
  const rec = createRecorder();
  const w = rec.wrapTools(tools());
  await w.read.execute({ path: 'a' });
  await w.read.execute({ path: 'b' });
  const t = rec.trace();
  assert.equal(groupsOf(t).length, 1);
});

test('wrapTools refuses a non-object', () => {
  assert.throws(() => createRecorder().wrapTools(null), RecordError);
});

// --- AI SDK result -----------------------------------------------------------------------

const sdkResult = (key) => ({
  steps: [
    { text: 'let me look', toolCalls: [{ toolName: 'search', [key]: { q: 'strict mode' } }] },
    {
      text: 'reading both',
      toolCalls: [
        { toolName: 'read', [key]: { path: 'a.ts' } },
        { toolName: 'read', [key]: { path: 'b.ts' } },
      ],
    },
  ],
});

for (const key of ['input', 'args']) {
  test(`fromAiSdkResult reads the ${key} field, which is the v5 and v4 spelling`, () => {
    const t = fromAiSdkResult(sdkResult(key));
    assert.equal(t.steps.length, 3);
    assert.deepEqual(t.steps.map((s) => s.tool), ['search', 'read', 'read']);
    assert.deepEqual(t.steps[1].args, { path: 'a.ts' });
    assert.deepEqual(groupsOf(t).map((g) => g.length), [1, 2]);
    assert.deepEqual(t.prose, ['let me look', 'reading both']);
  });
}

test('one AI SDK step is one batch, so its parallel calls compare order-free', () => {
  const a = fromAiSdkResult(sdkResult('input'));
  const swapped = sdkResult('input');
  swapped.steps[1].toolCalls.reverse();
  assert.equal(matchTrace(fromAiSdkResult(swapped), a, { preset: 'default' }).pass, true);
  // negative control: moving a call to a different step is a real order change
  const moved = sdkResult('input');
  moved.steps[0].toolCalls.push(moved.steps[1].toolCalls.pop());
  assert.equal(matchTrace(fromAiSdkResult(moved), a, { preset: 'default' }).pass, false);
});

test('fromAiSdkResult refuses a shape it does not understand instead of returning an empty trace', () => {
  assert.throws(() => fromAiSdkResult({}), RecordError);
  assert.throws(() => fromAiSdkResult({ steps: [{ toolCalls: {} }] }), RecordError);
  assert.throws(() => fromAiSdkResult({ steps: [{ toolCalls: [{ nope: 1 }] }] }), RecordError);
});

// --- Claude Code transcripts --------------------------------------------------------------

const line = (o) => JSON.stringify(o) + '\n';
const asst = (requestId, blocks, extra = {}) =>
  line({ type: 'assistant', requestId, uuid: `u-${requestId}`, message: { role: 'assistant', content: blocks }, ...extra });
const use = (name, input) => ({ type: 'tool_use', id: `t${Math.random()}`, name, input });

const TRANSCRIPT =
  line({ type: 'user', message: { role: 'user', content: 'which tsconfig is strict?' } }) +
  asst('req_1', [{ type: 'text', text: 'Let me look.' }, use('Glob', { pattern: '**/tsconfig*.json' })]) +
  asst('req_2', [use('Read', { file_path: 'a.json' })]) +
  asst('req_2', [use('Read', { file_path: 'b.json' })]) +
  asst('req_3', [use('Task', { prompt: 'sub' })], { isSidechain: true }) +
  '{ not json\n' +
  asst('req_4', [use('Write', { file_path: 'out.md', content: 'done' })]);

test('parallel calls are recovered from requestId, which is how they appear on disk', () => {
  const t = fromClaudeTranscript(TRANSCRIPT);
  assert.deepEqual(t.steps.map((s) => s.tool), ['Glob', 'Read', 'Read', 'Write']);
  assert.deepEqual(groupsOf(t).map((g) => g.length), [1, 2, 1]);
});

test('sidechain records are excluded by default and included on request', () => {
  assert.equal(fromClaudeTranscript(TRANSCRIPT).steps.some((s) => s.tool === 'Task'), false);
  assert.equal(
    fromClaudeTranscript(TRANSCRIPT, { includeSidechains: true }).steps.some((s) => s.tool === 'Task'),
    true,
  );
});

test('unparseable lines are counted, not silently swallowed', () => {
  // "could not read" and "read, found nothing" must not collapse into the same value.
  assert.equal(fromClaudeTranscript(TRANSCRIPT).malformedLines, 1);
  assert.equal(fromClaudeTranscript(asst('r', [use('Read', {})])).malformedLines, 0);
});

test('assistant text becomes prose and never a step', () => {
  const t = fromClaudeTranscript(TRANSCRIPT);
  assert.deepEqual(t.prose, ['Let me look.']);
});

test('a transcript with no requestId still groups, one record per batch', () => {
  const noReq =
    line({ type: 'assistant', uuid: 'a1', message: { content: [use('Read', { file_path: 'x' })] } }) +
    line({ type: 'assistant', uuid: 'a2', message: { content: [use('Read', { file_path: 'y' })] } });
  const t = fromClaudeTranscript(noReq);
  assert.equal(t.steps.length, 2);
  assert.deepEqual(groupsOf(t).map((g) => g.length), [1, 1]);
});

test('an empty transcript yields an empty trace rather than throwing', () => {
  const t = fromClaudeTranscript('');
  assert.equal(t.steps.length, 0);
  assert.equal(t.malformedLines, 0);
});

test('Claude transcript counts non-record JSON without dropping good calls or splitting batches', () => {
  const t = fromClaudeTranscript(
    asst('r1', [use('Read', { file_path: 'a' })]) +
    'null\n[]\n42\n"not a record"\n\n' +
    line({ type: 'system', subtype: 'api_error' }) +
    asst('r1', [use('Read', { file_path: 'b' })]) +
    asst('r2', [use('Write', { file_path: 'c' })]),
  );
  assert.equal(t.malformedLines, 4);
  assert.deepEqual(t.steps.map((s) => s.args.file_path), ['a', 'b', 'c']);
  assert.deepEqual(groupsOf(t).map((g) => g.length), [2, 1]);
});

test('AI SDK reports malformed step and tool-call envelopes as RecordError', () => {
  for (const bad of [null, false, []]) {
    assert.throws(() => fromAiSdkResult({ steps: [bad] }), {
      constructor: RecordError, message: /^step 0: expected an object$/,
    });
    assert.throws(() => fromAiSdkResult({ steps: [{ toolCalls: [bad] }] }), {
      constructor: RecordError, message: /^step 0: tool call 0 is not an object$/,
    });
  }
});

// Completed SDK steps report outcome evidence separately from the call shape.
const sdkCall = (id, name = 'read', input = {}) => ({ type: 'tool-call', toolCallId: id, toolName: name, input });
const sdkOutput = (id, output, extra = {}) => ({ type: 'tool-result', toolCallId: id, toolName: 'read', output, ...extra });
const sdkError = (id, error, extra = {}) => ({ type: 'tool-error', toolCallId: id, toolName: 'read', error, ...extra });
const sdkFlags = (...steps) => fromAiSdkResult({ steps }).steps.map((s) => s.ok);

test('AI SDK completion uses matching call identifiers rather than parallel output order', () => {
  const toolCalls = ['good', 'failed', 'pending'].map((id) => sdkCall(id));
  const success = sdkOutput('good', { secret: 'synthetic-result', exitCode: 3, artifacts: [] });
  const failed = sdkError('failed', new Error('synthetic-error'));
  const trace = fromAiSdkResult({ steps: [{ toolCalls, content: [...toolCalls, failed, success], toolResults: [success] }] });
  assert.deepEqual(trace.steps.map((s) => s.ok), [true, false, undefined]);
  assert.deepEqual(trace.steps.map((s) => s.group), [0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(trace), /synthetic-result|synthetic-error|exitCode|artifacts/);
});

test('AI SDK legacy v4 result and v5 projection can provide evidence without content', () => {
  assert.deepEqual(sdkFlags({ toolCalls: [{ toolCallId: 'legacy', toolName: 'read', args: {} }],
    toolResults: [{ type: 'tool-result', toolCallId: 'legacy', toolName: 'read', args: {}, result: false }] },
    { toolCalls: [sdkCall('modern')], toolResults: [sdkOutput('modern', undefined)] }), [true, true]);
});

test('AI SDK preliminary, missing, invalid and mismatched evidence cannot become success', () => {
  const toolCalls = ['preliminary', 'missing', 'wrong-name', 'bad-shape', 'wrong-type', 'approval', 'status', 'mixed', 'final'].map((id) => sdkCall(id));
  assert.deepEqual(sdkFlags({ toolCalls, content: [...toolCalls,
    sdkOutput('preliminary', 'working', { preliminary: true }),
    sdkOutput('wrong-name', 'bad', { toolName: 'write' }),
    { type: 'tool-result', toolCallId: 'bad-shape', toolName: 'read' },
    sdkOutput('wrong-type', 'bad', { preliminary: 'false' }),
    { type: 'tool-approval-request', toolCallId: 'approval', toolName: 'read' },
    sdkOutput('status', 'working', { status: 'running' }),
    sdkOutput('mixed', 'done', { result: 'other' }),
    sdkOutput('final', 'working', { preliminary: true }), sdkOutput('final', 'done'),
  ] }), [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true]);
});

test('AI SDK repeated terminal records and duplicate call IDs are unavailable, not optimistic', () => {
  const toolCalls = [sdkCall('dup-call'), sdkCall('dup-call'), sdkCall('dup-result'), sdkCall('valid')];
  assert.deepEqual(sdkFlags({ toolCalls, content: [...toolCalls, sdkOutput('dup-call', 'done'),
    sdkOutput('dup-result', 'done'), sdkError('dup-result', 'failed'), sdkOutput('valid', 'done')] }),
  [undefined, undefined, undefined, true]);
});

test('AI SDK outcomes never attach across ambiguous or mismatched steps', () => {
  assert.deepEqual(sdkFlags(
    { toolCalls: [sdkCall('late'), sdkCall('reuse'), sdkCall('unique'), sdkCall('duplicate-late')], toolResults: [sdkOutput('reuse', 1), sdkOutput('unique', 1), sdkOutput('duplicate-late', 1)] },
    { toolCalls: [sdkCall('reuse'), sdkCall('other')], toolResults: [sdkOutput('late', 1), sdkOutput('reuse', 2), sdkOutput('other', 1), sdkError('duplicate-late', 'bad')] },
  ), [undefined, undefined, true, undefined, undefined, true]);
});

test('AI SDK result evidence is optional and cannot override authoritative malformed or missing modern content', () => {
  const toolCalls = [sdkCall('a')];
  assert.deepEqual(sdkFlags({ toolCalls, content: [], toolResults: [sdkOutput('a', 'done')] },
    { toolCalls: [sdkCall('b')], content: null, toolResults: [sdkOutput('b', 'done')] },
    { toolCalls: [sdkCall('c')], toolResults: [{ type: 'tool-error', toolCallId: 'c', toolName: 'read', output: 'bad' }] }),
  [undefined, undefined, undefined]);
});

test('AI SDK success snapshot rejects errored or incomplete runs only in outcome assertion mode', () => {
  const toolCalls = [sdkCall('a', 'read', { path: 'example.txt' })];
  const good = fromAiSdkResult({ steps: [{ toolCalls, content: [...toolCalls, sdkOutput('a', 'done')] }] });
  const bad = fromAiSdkResult({ steps: [{ toolCalls, content: [...toolCalls, sdkError('a', 'failed')] }] });
  const incomplete = fromAiSdkResult({ steps: [{ toolCalls, content: toolCalls }] });
  assert.equal(matchTrace(bad, good).pass, true);
  assert.equal(matchTrace(good, good, { outcomes: 'assert' }).pass, true);
  assert.deepEqual(matchTrace(bad, good, { outcomes: 'assert' }).problems.map((p) => p.kind), ['outcome']);
  assert.deepEqual(matchTrace(incomplete, good, { outcomes: 'assert' }).problems.map((p) => p.kind), ['outcome-unavailable']);
});

test('live wrapping preserves invocation order and batch across delayed completion', async () => {
  const rec = createRecorder();
  let finish;
  const wrapped = rec.wrapTools({
    slow: { execute: () => new Promise(resolve => { finish = resolve; }) },
    fast: { execute: async () => 'done' },
  });
  const pending = wrapped.slow.execute({ path: 'slow' });
  await wrapped.fast.execute({ path: 'fast' });
  rec.stepBoundary();
  await wrapped.fast.execute({ path: 'next' });
  const provisional = rec.trace();
  assert.deepEqual(provisional.steps.map(s => [s.tool, s.group, s.ok]), [
    ['slow', 0, undefined], ['fast', 0, true], ['fast', 1, true],
  ]);
  finish('late');
  assert.equal(await pending, 'late');
  const actual = rec.trace();
  assert.deepEqual(actual.steps.map(s => [s.tool, s.group, s.ok]), [
    ['slow', 0, true], ['fast', 0, true], ['fast', 1, true],
  ]);
  assert.equal(provisional.steps[0].ok, undefined);
  const baseline = createRecorder();
  baseline.record('slow', { path: 'slow' });
  baseline.record('fast', { path: 'fast' });
  baseline.stepBoundary();
  baseline.record('fast', { path: 'next' });
  assert.equal(matchTrace(actual, baseline.trace(), { preset: 'strict', outcomes: 'assert' }).pass, true);
});

test('a delayed rejection stays in its invocation batch and retains the original error', async () => {
  const rec = createRecorder();
  let rejectCall;
  const error = new Error('delayed failure');
  const wrapped = rec.wrapTools({
    slow: { execute: () => new Promise((_, reject) => { rejectCall = reject; }) },
  });
  const pending = wrapped.slow.execute({});
  const rejected = assert.rejects(pending, thrown => thrown === error);
  rec.stepBoundary();
  rec.record('next', {});
  rejectCall(error);
  await rejected;
  assert.deepEqual(rec.trace().steps.map(s => [s.tool, s.group, s.ok]), [
    ['slow', 0, false], ['next', 1, true],
  ]);
});

test('live recorder snapshots arguments before a tool or caller mutates them', async () => {
  const rec = createRecorder();
  const args = { payload: { labels: ['original'] } };
  const w = rec.wrapTools({
    mutate: { execute: async (input) => {
      input.payload.labels.push('tool');
      return 'untouched result';
    } },
  });
  assert.equal(await w.mutate.execute(args), 'untouched result');
  args.payload.labels.push('caller');
  assert.deepEqual(rec.trace().steps[0].args, { payload: { labels: ['original'] } });
});

test('direct recording and returned snapshots are detached from mutable evidence', () => {
  const rec = createRecorder();
  const args = { path: 'original' };
  const evidence = { artifacts: [{ path: 'report.md', exists: true }] };
  rec.record('write', args, true, evidence);
  args.path = 'changed';
  evidence.artifacts[0].exists = false;
  const snapshot = rec.trace();
  assert.equal(snapshot.steps[0].args.path, 'original');
  assert.equal(snapshot.steps[0].artifacts[0].exists, true);
  snapshot.steps[0].args.path = 'snapshot changed';
  assert.equal(rec.trace().steps[0].args.path, 'original');
});

test('included sidechains do not merge main batches sharing a request identifier', () => {
  const transcript =
    asst('shared', [use('Read', {file_path: 'main'})]) +
    asst('shared', [use('Write', {file_path: 'sub'})], {isSidechain:true});
  assert.deepEqual(groupsOf(fromClaudeTranscript(transcript, {includeSidechains:true})).map(g=>g.map(s=>s.tool)), [['Read'], ['Write']]);
  assert.deepEqual(groupsOf(fromClaudeTranscript(transcript)).map(g=>g.map(s=>s.tool)), [['Read']]);
});

test('invalid request identifiers are counted once per record without discarding calls', () => {
  const transcript = asst(0, [use('Read', {})]) + asst(false, [use('Write', {})]) +
    asst('   ', [use('Glob', {})], {uuid:'unrelated'}) +
    line({type:'assistant', uuid: {}, message:{content:[use('Finish', {})]}});
  const trace = fromClaudeTranscript(transcript);
  assert.equal(trace.malformedLines, 4);
  assert.deepEqual(groupsOf(trace).map(g=>g.map(s=>s.tool)), [['Read'], ['Write'], ['Glob'], ['Finish']]);
});

test('wrapTools preserves own tool names that collide with Object prototype properties', async () => {
  const rec = createRecorder();
  const original = Object.fromEntries([
    ['__proto__', { execute: async (args) => args.value }],
    ['constructor', { description: 'non-executable schema' }],
  ]);
  const wrapped = rec.wrapTools(original);
  assert.deepEqual(Object.keys(wrapped), Object.keys(original));
  assert.equal(Object.getPrototypeOf(wrapped), Object.prototype);
  assert.equal(await wrapped.__proto__.execute({ value: 'synthetic' }), 'synthetic');
  assert.deepEqual(rec.trace().steps, [
    { i: 0, group: 0, tool: '__proto__', args: { value: 'synthetic' }, ok: true },
  ]);
  assert.equal(wrapped.constructor, original.constructor);
  const schemaOnly = Object.fromEntries([['__proto__', { description: 'schema only' }]]);
  const wrappedSchema = rec.wrapTools(schemaOnly);
  assert.equal(Object.getPrototypeOf(wrappedSchema), Object.prototype);
  assert.equal(wrappedSchema.__proto__, schemaOnly.__proto__);
});

test('live traces reject argument values that cannot be faithfully compared or stored as JSON', async () => {
  const cycle = {};
  cycle.self = cycle;
  for (const value of [new Date('2026-01-01'), new Map([['a', 1]]), undefined, 1n, [,,], cycle]) {
    const rec = createRecorder();
    const w = rec.wrapTools({ example: { execute: async () => 'done' } });
    assert.equal(await w.example.execute({ value }), 'done');
    assert.throws(() => rec.trace(), /JSON-compatible|cyclic/);
  }
  const rec = createRecorder();
  const repeated = { number: 42 };
  rec.record('example', { one: repeated, two: repeated, array: [null, true, 'text'] });
  assert.deepEqual(rec.trace().steps[0].args, { one: { number: 42 }, two: { number: 42 }, array: [null, true, 'text'] });
});

test('recorder does not silently flatten custom objects or discard hidden arguments before validation', async () => {
  class Query {
    constructor() { this.limit = 3; }
  }
  const nonEnumerable = Object.defineProperty({ visible: true }, 'hidden', { value: 42 });
  const symbolKey = { visible: true, [Symbol('hidden')]: 42 };
  let getterReads = 0;
  const accessor = { get value() { getterReads++; return 42; } };
  for (const args of [new Query(), { nested: new Query() }, nonEnumerable, symbolKey, accessor]) {
    const rec = createRecorder();
    const wrapped = rec.wrapTools({ example: { execute: async input => input === args } });
    assert.equal(await wrapped.example.execute(args), true);
    assert.throws(() => rec.trace(), /JSON-compatible/);
    const direct = createRecorder();
    direct.record('example', args);
    assert.throws(() => direct.trace(), /JSON-compatible/);
  }
  assert.equal(getterReads, 0, 'capture should not evaluate argument accessors');
});

test('AI SDK sparse step evidence is not silently projected as a shorter run', () => {
  const step = { toolCalls: [{ toolName: 'Read', input: {} }] };
  assert.throws(() => fromAiSdkResult({ steps: new Array(1) }), /step 0: expected an object/);
  const steps = [step];
  steps.length = 2;
  assert.throws(() => fromAiSdkResult({ steps }), /step 1: expected an object/);
  assert.equal(fromAiSdkResult({ steps: [step, { toolCalls: [] }] }).steps.length, 1);
});
