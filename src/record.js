// Recording a trace.
//
// Three entry points, because traces come from three places in practice:
//   createRecorder()          wrap tool objects, for a live run
//   fromAiSdkResult(result)   read the AI SDK's steps[].toolCalls, for streamText/generateText
//   fromClaudeTranscript(txt) read a Claude Code .jsonl session
//
// The grouping rule is the same in all three and it is not arbitrary. One model turn produces
// a batch of tool calls that the model chose without seeing any of their results. Within that
// batch the model expressed no ordering, so ordering there is not a contract. Between batches
// it did, because the second batch was written after the first batch's results came back.

import { makeTrace, TraceError } from './trace.js';

export class RecordError extends Error {}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A recorder for a live run.
 *
 * @example
 *   const rec = createRecorder();
 *   const result = await generateText({ model, tools: rec.wrapTools(tools),
 *                                       onStepFinish: rec.stepBoundary });
 *   expect(rec.trace()).toMatchAgentTrace('search-flow');
 */
export function createRecorder({ source = 'live', name } = {}) {
  const steps = [];
  const prose = [];
  let group = 0;
  let captureError;

  const captureArgs = (tool, args) => {
    // structuredClone can discard symbols/non-enumerable properties, flatten
    // custom prototypes, or evaluate accessors before makeTrace sees them.
    // Check the original value first; keep executing tools as before, but
    // refuse to certify a snapshot of a run with lossy argument evidence.
    const input = args ?? {};
    try {
      makeTrace({ steps: [{ tool, args: input }] });
    } catch (error) {
      if (!(error instanceof TraceError)) throw error;
      captureError ??= error;
      return {};
    }
    return structuredClone(input);
  };

  const record = (tool, args, ok = true, evidence = {}) => {
    steps.push({
      group,
      tool,
      args: captureArgs(tool, args),
      ok,
      ...(evidence.exitCode === undefined ? {} : { exitCode: evidence.exitCode }),
      ...(evidence.artifacts === undefined ? {} : { artifacts: structuredClone(evidence.artifacts) }),
    });
  };

  return {
    /** Call at the end of each model turn. Everything recorded since the last call is a batch. */
    stepBoundary(step) {
      group += 1;
      const text = step && typeof step === 'object' ? step.text : undefined;
      if (typeof text === 'string' && text.trim()) prose.push(text);
    },
    /** Record a call directly, for runtimes that do not fit the wrapper. */
    record,
    /** Record model prose, which is stored and never compared. */
    say(text) {
      if (typeof text === 'string' && text.trim()) prose.push(text);
    },
    /**
     * Wrap an AI SDK style tools object: `{ name: { description, parameters, execute } }`.
     * Wrapping preserves everything else on the tool, including its schema.
     */
    wrapTools(tools) {
      if (!tools || typeof tools !== 'object') throw new RecordError('wrapTools needs a tools object');
      /** @type {Record<string, any>} */
      const out = {};
      // Tool names are data, including __proto__. Assignment to that name
      // would change the wrapper's prototype instead of registering the tool.
      const setTool = (name, value) => Object.defineProperty(out, name, {
        value, enumerable: true, configurable: true, writable: true,
      });
      for (const [toolName, tool] of Object.entries(tools)) {
        if (!tool || typeof tool.execute !== 'function') {
          setTool(toolName, tool);
          continue;
        }
        setTool(toolName, {
          ...tool,
          execute: async (args, ctx) => {
            // Capture invocation order and the current batch before starting the tool.
            // Pending calls have no terminal evidence yet; a late completion must not
            // move an attempted call across a later stepBoundary.
            const step = { group, tool: toolName, args: captureArgs(toolName, args) };
            steps.push(step);
            try {
              const r = await tool.execute(args, ctx);
              step.ok = true;
              return r;
            } catch (e) {
              step.ok = false;
              throw e;
            }
          },
        });
      }
      return out;
    },
    trace() {
      if (captureError) throw captureError;
      return makeTrace({ source, name, steps: structuredClone(steps), prose });
    },
  };
}

/**
 * Read a trace out of an AI SDK result. Works with the documented shape
 * `result.steps[].toolCalls[]`, where each element carries `toolName` and either `input`
 * (v5 and later) or `args` (v4). One SDK step is one parallel batch.
 */
export function fromAiSdkResult(result, { name } = {}) {
  if (!result || !Array.isArray(result.steps)) {
    throw new RecordError('expected an AI SDK result with a steps array');
  }
  const steps = [];
  const prose = [];
  const callIds = new Map();
  const evidenceByGroup = [];
  for (const [gi, s] of result.steps.entries()) {
    if (!Object.hasOwn(result.steps, gi) || !isRecord(s)) throw new RecordError(`step ${gi}: expected an object`);
    if (typeof s.text === 'string' && s.text.trim()) prose.push(s.text);
    const calls = s.toolCalls ?? [];
    if (!Array.isArray(calls)) throw new RecordError(`step ${gi}: toolCalls is not an array`);
    for (const [ci, c] of calls.entries()) {
      if (!isRecord(c)) throw new RecordError(`step ${gi}: tool call ${ci} is not an object`);
      const tool = c.toolName ?? c.name;
      if (typeof tool !== 'string') throw new RecordError(`step ${gi}: tool call has no toolName`);
      const args = c.input ?? c.args ?? {};
      const step = { group: gi, tool, args };
      steps.push(step);
      if (typeof c.toolCallId === 'string' && c.toolCallId.trim()) {
        // IDs may be reused by some providers. Do not guess at which invocation
        // a delayed or repeated output belongs to.
        const id = c.toolCallId;
        callIds.set(id, callIds.has(id) ? null : { step, terminal: false });
      }
    }
    // In SDK 5+ the toolResults getter filters content to only tool-result parts,
    // omitting tool-error. Prefer content and don't count the same result twice.
    // SDK 4 and callers who project toolResults alone can still report success.
    if (s.content !== undefined) {
      if (Array.isArray(s.content)) evidenceByGroup.push([gi, s.content, true]);
    } else if (Array.isArray(s.toolResults)) {
      evidenceByGroup.push([gi, s.toolResults, false]);
    }
  }
  for (const [group, parts, fromContent] of evidenceByGroup) {
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const id = part.toolCallId;
      const call = callIds.get(id);
      if (!call) continue;
      const { type, preliminary } = part;
      if (fromContent && type !== 'tool-result' && type !== 'tool-error') continue;
      const legacy = (type === 'tool-result' || (!fromContent && type === undefined)) &&
        Object.hasOwn(part, 'result') && !Object.hasOwn(part, 'output');
      const success = (type === 'tool-result' && Object.hasOwn(part, 'output') &&
        !Object.hasOwn(part, 'result')) || legacy;
      const failure = type === 'tool-error' && Object.hasOwn(part, 'error');
      const invalid =
        call.terminal || call.step.group !== group || part.toolName !== call.step.tool ||
        part.status !== undefined ||
        (preliminary !== undefined && typeof preliminary !== 'boolean') ||
        (success === failure) ||
        (success && Object.hasOwn(part, 'error')) ||
        (failure && (preliminary === true || Object.hasOwn(part, 'output')));
      if (invalid) {
        delete call.step.ok;
        callIds.set(id, null);
      } else if (preliminary !== true) {
        call.step.ok = success;
        call.terminal = true;
      }
    }
  }
  return makeTrace({ source: 'ai-sdk', name, steps, prose });
}

/**
 * Read a trace out of a Claude Code session transcript (.jsonl).
 *
 * Parallel batches are recovered from `requestId`: every tool_use block emitted for one model
 * request is one batch. Measured on this machine's sessions, that grouping is real, one session
 * had 147 batches of two calls alongside 601 single calls.
 *
 * Sidechain records (subagent turns) are excluded by default, because a subagent is a different
 * agent's trace and mixing the two makes both untestable.
 */
export function fromClaudeTranscript(text, { name, includeSidechains = false } = {}) {
  const steps = [];
  const prose = [];
  const groupIds = new Map();
  // Keep main and sidechain evidence separate even when both are requested. A null
  // entry means ambiguous evidence (e.g. a duplicate ID), never a successful call.
  const callsByScope = [new Map(), new Map()];
  let malformed = 0;
  let lineNo = 0;

  for (const line of text.split('\n')) {
    lineNo++;
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    if (!isRecord(rec)) {
      malformed++;
      continue;
    }
    if (rec.isSidechain && !includeSidechains) continue;
    const content = rec.message?.content;
    if (!Array.isArray(content)) {
      // A syntactically valid assistant record can still be damaged. Do not
      // certify the remaining calls as a complete run if its content vanished.
      // Ordinary user prompts may be strings, but a damaged user envelope
      // can hide a tool result and leave an earlier completion falsely intact.
      if (rec.type === 'assistant' ||
          (rec.type === 'user' && (typeof content !== 'string' ||
            (rec.message.role !== undefined && rec.message.role !== 'user')))) malformed++;
      continue;
    }
    const callIds = callsByScope[rec.isSidechain ? 1 : 0];
    if (rec.type === 'user') {
      if (rec.message.role !== undefined && rec.message.role !== 'user') {
        malformed++;
        continue;
      }
      let damaged = false;
      for (const block of content) {
        if (!isRecord(block) || typeof block.type !== 'string') {
          damaged = true;
          continue;
        }
        if (block.type !== 'tool_result') continue;
        if (typeof block.tool_use_id !== 'string' || !block.tool_use_id.trim()) {
          damaged = true;
          continue;
        }
        const id = block.tool_use_id;
        const call = callIds.get(id);
        // A result without a prior call must not attach to a later one.
        if (!call) {
          callIds.set(id, null);
          continue;
        }

        const { is_error: isError, status } = block;
        // Anthropic tool results omit is_error on success; running results are
        // nonterminal. Unknown/malformed evidence must leave ok unavailable.
        const invalid =
          call.terminal || call.toolset !== block.toolset_name ||
          (isError !== undefined && (typeof isError !== 'boolean' || status !== undefined)) ||
          (status !== undefined && !['running', 'completed', 'failed'].includes(status)) ||
          (block.content !== undefined && typeof block.content !== 'string' && !Array.isArray(block.content));
        if (invalid) {
          delete call.step.ok;
          callIds.set(id, null);
        } else if (status !== 'running') {
          call.step.ok = status !== 'failed' && isError !== true;
          call.terminal = true;
        }
      }
      if (damaged) malformed++;
      continue;
    }
    if (rec.type !== 'assistant') continue;
    if (rec.message.role !== undefined && rec.message.role !== 'assistant') {
      malformed++;
      continue;
    }
    // Every tool_use in one request shares a batch. Fall back to the record uuid when a
    // transcript has no requestId, which happens for replayed or synthesised records.
    // These are different identifier namespaces: a record UUID or synthetic line
    // identifier must not accidentally turn a later request into a parallel call.
    // Invalid explicit identifiers are damage, not evidence of a shared batch.
    const validId = (id) => typeof id === 'string' && id.trim() !== '';
    let damaged = (rec.requestId != null && !validId(rec.requestId)) ||
      (rec.requestId == null && rec.uuid != null && !validId(rec.uuid));
    const identity = validId(rec.requestId) ? ['request', rec.requestId]
      : validId(rec.uuid) ? ['record', rec.uuid] : ['line', lineNo];
    const rid = JSON.stringify([rec.isSidechain ? 'sidechain' : 'main', ...identity]);
    if (!groupIds.has(rid)) groupIds.set(rid, groupIds.size);
    const group = groupIds.get(rid);
    for (const block of content) {
      if (!isRecord(block) || typeof block.type !== 'string') {
        damaged = true;
        continue;
      }
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        prose.push(block.text);
      } else if (block.type === 'tool_use') {
        if (typeof block.name !== 'string' || !block.name ||
            (block.input != null && !isRecord(block.input))) {
          damaged = true;
          continue;
        }
        const step = { group, tool: block.name, args: block.input ?? {} };
        steps.push(step);
        if (typeof block.id === 'string' && block.id.trim()) {
          if (callIds.has(block.id)) {
            // Replayed or duplicate call IDs are ambiguous: do not attach their
            // result to either call, even if the first previously had evidence.
            const prior = callIds.get(block.id);
            if (prior) delete prior.step.ok;
            callIds.set(block.id, null);
          } else {
            callIds.set(block.id, { step, terminal: false, toolset: block.toolset_name });
          }
        }
      }
    }
    if (damaged) malformed++;
  }

  const trace = makeTrace({ source: 'claude-code-transcript', name, steps, prose });
  // Carried, not thrown: a session file that is 3% unparseable is normal (partial last line),
  // and collapsing "could not read" into "read, found nothing" is how this goes wrong silently.
  trace.malformedLines = malformed;
  return trace;
}
