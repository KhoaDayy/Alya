import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { ToolTrace } from '../db/tool-trace.js';
import type { ChatGuidance } from './chat-guidance.js';
import type { HarnessFixture, ReplayInput } from './fixtures.js';

type StoredRun = ReturnType<ToolTrace['recent']>[number];
type ModelStep = HarnessFixture['adapters']['model'][number];
type Call = Extract<ModelStep, { calls: object }>['calls'][number];

export type ReplayWorkerData = ReplayInput & { chatGuidance?: ChatGuidance };

export type ReplayResult = {
  fixtureId: string;
  /** `cardId` and `choices` are set when the reply was a card with buttons. */
  replies: { targetId: string | null; content: string; cardId?: string; choices?: string[]; dividers?: number }[];
  refusedPicks: number;
  toolTrace: (StoredRun & { call: Call | undefined })[];
  modelRequests: { messages: ChatCompletionMessageParam[]; offered: string[]; tools: ChatCompletionTool[] }[];
  blocked: string[];
  fallbackRequests: number;
  recallRequests: number;
  usage: { promptTokens: number; completionTokens: number };
};

export async function replayFixture(fixture: HarnessFixture, signal?: AbortSignal, chatGuidance?: ChatGuidance): Promise<ReplayResult> {
  signal?.throwIfAborted();
  const { id, input, state, adapters } = fixture;
  const workerData: ReplayWorkerData = { id, input, state, adapters, chatGuidance };

  // Chat and weather currently capture fetch at their respective call sites.
  // Keep the fake transport and empty environment private to this replay.
  const worker = new Worker(new URL('./replay-worker.js', import.meta.url), { workerData, env: {}, execArgv: [] });
  return new Promise<ReplayResult>((resolve, reject) => {
    let result: ReplayResult | undefined;
    let failure: Error | undefined;
    const abort = () => { void worker.terminate().catch(reject); };
    worker.once('message', (value: ReplayResult) => { result = value; });
    worker.once('error', (error: Error) => { failure = error; });
    worker.once('exit', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0 || !result) reject(new Error(`Replay ${id} exited with code ${code} before returning a result`));
      else resolve(result);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export async function* replayFixtures(fixtures: readonly HarnessFixture[], signal?: AbortSignal, chatGuidance?: ChatGuidance) {
  for (const fixture of fixtures) yield await replayFixture(fixture, signal, chatGuidance);
}

export function checkReplay(fixture: HarnessFixture, result: ReplayResult): string[] {
  const { expect } = fixture;
  const issues: string[] = [];
  const check = (actual: unknown, expected: unknown, label: string) => {
    if (!isDeepStrictEqual(actual, expected)) issues.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  };
  const checkText = (actual: string, includes: string[], excludes: string[], label: string) => {
    for (const value of includes) if (!actual.includes(value)) issues.push(`${label}: missing ${JSON.stringify(value)}`);
    for (const value of excludes) if (actual.includes(value)) issues.push(`${label}: unexpected ${JSON.stringify(value)}`);
  };
  check(result.fixtureId, fixture.id, 'fixture ID');
  if (expect.choices) check(result.replies[0]?.choices, expect.choices, 'card choices');
  if (expect.dividers !== undefined) check(result.replies[0]?.dividers, expect.dividers, 'card dividers');
  if (expect.plainReply && result.replies.some(reply => reply.cardId)) issues.push('Discord reply: unexpected card');
  const replyText = result.replies.map(reply => reply.content).join('\n');
  for (const { text, count } of expect.replyOccurrences ?? []) {
    check(replyText.split(text).length - 1, count, `occurrences of ${JSON.stringify(text)}`);
  }
  if (expect.refusedPicks !== undefined) check(result.refusedPicks, expect.refusedPicks, 'refused picks');
  if (expect.pickedTurn) {
    const cardId = result.replies[0]?.cardId;
    const picked = result.modelRequests.find(request => {
      const content = request.messages[1]?.content;
      if (!cardId || typeof content !== 'string') return false;
      try {
        return (JSON.parse(content) as { replyChain?: string[] }).replyChain?.[0] === cardId;
      } catch {
        return false;
      }
    });
    if (!picked) issues.push('picked turn: no model request continued from the card');
    else {
      const transcript = JSON.parse(picked.messages[1]!.content as string) as { message?: { content?: string } };
      check(transcript.message?.content, expect.pickedTurn.content, 'picked turn content');
      for (const name of expect.pickedTurn.notOffered ?? []) {
        if (picked.offered.includes(name)) issues.push(`picked turn: unexpected tool offered: ${name}`);
      }
    }
  }
  check(result.replies.length, expect.replyCount, 'reply count');
  if (result.replies.length) check(result.replies[0]?.targetId, fixture.input.id, 'first reply target');
  check(result.modelRequests.length, fixture.adapters.model.length, 'model requests');
  check(result.blocked, expect.blocked ? [expect.blocked] : [], 'moderation events');
  check(result.fallbackRequests, expect.fallbackRequests, 'guard fallback requests');
  if (expect.recallRequests !== undefined) check(result.recallRequests, expect.recallRequests, 'memory recall requests');
  check(result.toolTrace.map(({ call, resultCode, attempts }) => ({
    name: call?.name, args: call?.args, code: resultCode, attempts,
  })), expect.tools, 'tool calls');
  checkText(result.replies.map(reply => reply.content).join('\n'), expect.replyIncludes, expect.replyExcludes, 'Discord reply');
  checkText(JSON.stringify(result.modelRequests.map(request => request.messages)), expect.modelIncludes, expect.modelExcludes, 'model input');
  const offered = new Set(result.modelRequests.flatMap(request => request.offered));
  for (const name of expect.offered) if (!offered.has(name)) issues.push(`Tool was never offered: ${name}`);
  for (const name of expect.notOffered) if (offered.has(name)) issues.push(`Unexpected tool offered: ${name}`);
  return issues;
}
