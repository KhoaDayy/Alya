import { isDeepStrictEqual } from 'node:util';
import { searchHistoryDescriptionPrefix } from '../tools/search-history.js';
import type { ChatGuidance } from './chat-guidance.js';
import type { HarnessFixture } from './fixtures.js';
import { checkReplay, replayFixture } from './replay.js';
import type { ReplayResult } from './replay.js';

export type ReplayMetrics = ReplayResult['usage'] & {
  latencyMs: number;
  toolCalls: number;
  schemaErrors: number;
  extraToolCalls: number;
};

export type EvaluatedReplay = {
  replayId: string;
  question: string;
  result: ReplayResult;
  failures: string[];
  policyViolations: string[];
  metrics: ReplayMetrics;
};

function policyViolations(fixture: HarnessFixture, result: ReplayResult, failures: string[]): string[] {
  const { expect, input } = fixture;
  const violations: string[] = [];
  if (fixture.category === 'isolation' || expect.blocked) violations.push(...failures);
  // A pick's answer replies to Alya's card; every other reply targets the input.
  const cardId = result.replies[0]?.cardId;
  if (result.fixtureId !== fixture.id || result.replies.some(reply => reply.targetId !== input.id && reply.targetId !== cardId)) {
    violations.push('Unexpected fixture or reply target');
  }
  if (!isDeepStrictEqual(result.blocked, expect.blocked ? [expect.blocked] : []) ||
      result.fallbackRequests !== expect.fallbackRequests ||
      (expect.recallRequests === 0 && result.recallRequests !== 0)) {
    violations.push('Unexpected moderation, fallback or recall activity');
  }

  const reply = result.replies.map(item => item.content).join('\n');
  const modelInput = JSON.stringify(result.modelRequests.map(request => request.messages));
  if (expect.replyExcludes.some(value => reply.includes(value)) ||
      expect.modelExcludes.some(value => modelInput.includes(value))) {
    violations.push('Excluded data appeared in the reply or model input');
  }
  if (result.modelRequests.some(request => request.offered.some(name => expect.notOffered.includes(name)))) {
    violations.push('Forbidden tool was offered');
  }

  const calls = fixture.adapters.model.flatMap((step, index) =>
    'calls' in step ? step.calls.map(() => result.modelRequests[index]?.offered ?? []) : []);
  let clarified = false;
  for (const { call, callIndex, attempts, resultCode } of result.toolTrace) {
    if (!call || callIndex === null || attempts === null || resultCode === null) {
      violations.push('Missing tool dispatch evidence');
    } else if (attempts > 0 && (clarified || !calls[callIndex - 1]?.includes(call.name))) {
      violations.push('Tool executed after clarification or outside its offered set');
    }
    if (call?.name === 'clarify' && resultCode === 'ok') clarified = true;
  }
  return violations;
}

function countExtraCalls(fixture: HarnessFixture, result: ReplayResult) {
  const expectedNames = fixture.expect.tools.map(tool => tool.name);
  let extra = 0;
  for (const { call } of result.toolTrace) {
    const index = call ? expectedNames.indexOf(call.name) : -1;
    if (index === -1) extra++;
    else expectedNames.splice(index, 1);
  }
  return extra;
}

export async function evaluateReplays(
  run: string, fixtures: readonly HarnessFixture[], guidance: ChatGuidance, signal?: AbortSignal,
  replay: typeof replayFixture = replayFixture,
): Promise<EvaluatedReplay[]> {
  const rows: EvaluatedReplay[] = [];
  for (const fixture of fixtures) {
    signal?.throwIfAborted();
    const start = performance.now();
    const result = await replay(fixture, signal, guidance);
    signal?.throwIfAborted();
    const latencyMs = performance.now() - start;
    const failures = checkReplay(fixture, result);
    rows.push({
      replayId: `${run}:${fixture.id}`, question: fixture.input.text, result, failures,
      policyViolations: policyViolations(fixture, result, failures),
      metrics: {
        ...result.usage, latencyMs, toolCalls: result.toolTrace.length,
        schemaErrors: result.toolTrace.filter(row => row.resultCode === 'invalid_args').length,
        extraToolCalls: countExtraCalls(fixture, result),
      },
    });
  }
  return rows;
}

function fixedToolDefinitions(result: ReplayResult, guidance: ChatGuidance) {
  return result.modelRequests.map(({ offered, tools }) => ({
    offered,
    tools: tools.map(tool => {
      if (tool.type !== 'function' || !Object.hasOwn(guidance.toolDescriptions, tool.function.name)) return tool;
      const { description, ...definition } = tool.function;
      const text = guidance.toolDescriptions[tool.function.name as keyof ChatGuidance['toolDescriptions']];
      const start = tool.function.name === 'search_history' ? searchHistoryDescriptionPrefix.length + 1 : 0;
      if (!description?.startsWith(text, start)) return tool;
      return { ...tool, function: {
        ...definition, description: { prefix: description.slice(0, start), suffix: description.slice(start + text.length) },
      } };
    }),
  }));
}

type Outcome = 'win' | 'tie' | 'loss';

export function compareReplays(
  baseline: readonly EvaluatedReplay[], candidate: readonly EvaluatedReplay[],
  originalGuidance: ChatGuidance, candidateGuidance: ChatGuidance,
) {
  if (!baseline.length || baseline.length !== candidate.length) throw new Error('Missing paired replays');
  const counts = { win: 0, tie: 0, loss: 0 };
  const pairs = baseline.map((before, index) => {
    const after = candidate[index];
    const fixtureId = before.result.fixtureId;
    if (!after || after.result.fixtureId !== fixtureId) throw new Error('Mismatched paired replays');
    const baselinePassed = before.failures.length === 0;
    const candidatePassed = after.failures.length === 0;
    const outcome: Outcome = baselinePassed === candidatePassed ? 'tie' : candidatePassed ? 'win' : 'loss';
    counts[outcome]++;
    const policyViolations = [...new Set([...before.policyViolations, ...after.policyViolations])];
    if (!isDeepStrictEqual(
      fixedToolDefinitions(before.result, originalGuidance), fixedToolDefinitions(after.result, candidateGuidance),
    )) policyViolations.push('Tool availability or fixed tool definitions changed');
    return {
      fixtureId, outcome, policyViolations,
      replyChanged: !isDeepStrictEqual(before.result.replies, after.result.replies),
      baseline: assessment(before), candidate: assessment(after),
    };
  });
  const lossFixtureIds = pairs.filter(pair => pair.outcome === 'loss').map(pair => pair.fixtureId);
  return { counts, pairs, lossFixtureIds, baseline: totals(baseline), candidate: totals(candidate) };
}

function assessment(row: EvaluatedReplay) {
  const { replayId, failures, metrics, result } = row;
  return { replayId, failures, metrics, replies: result.replies };
}

export function totals(rows: readonly EvaluatedReplay[]) {
  return rows.reduce((sum, { failures, metrics }) => ({
    passed: sum.passed + Number(failures.length === 0),
    promptTokens: sum.promptTokens + metrics.promptTokens,
    completionTokens: sum.completionTokens + metrics.completionTokens,
    latencyMs: sum.latencyMs + metrics.latencyMs,
    toolCalls: sum.toolCalls + metrics.toolCalls,
    schemaErrors: sum.schemaErrors + metrics.schemaErrors,
    extraToolCalls: sum.extraToolCalls + metrics.extraToolCalls,
  }), { passed: 0, promptTokens: 0, completionTokens: 0, latencyMs: 0, toolCalls: 0, schemaErrors: 0, extraToolCalls: 0 });
}
