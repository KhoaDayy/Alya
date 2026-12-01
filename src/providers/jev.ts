import { z } from 'zod';
import type { UsageLedger } from '../budget/ledger.js';
import { jevModel } from '../budget/pricing.js';
import { withAiSlot } from '../llm/request-slots.js';

export type AssessmentScope = {
  guildId: string;
  userId: string | null;
  isAllowed: () => boolean;
};

export type Question = {
  type: 'noul';
  instructions: string;
  criteria: { true: string; false: string };
};
export type Decision<Key extends string> =
  | { status: 'ok'; scores: Record<Key, number> }
  | { status: 'limit' | 'cancelled' | 'unavailable' };

const probability = z.number().min(0).max(1);
const answer = z.object({ type: z.literal('noul'), noul: probability });
const result = z.object({
  model: z.string(),
  usage: z.object({ input_tokens: z.number().int().nonnegative() }),
  answers: z.unknown().optional(),
});
const rejected = new Set([400, 401, 402, 403, 404, 413, 415, 422, 429, 529]);

export function readScores<Key extends string>(ids: readonly Key[], pick: (id: Key) => unknown): Record<Key, number> | undefined {
  const scores = {} as Record<Key, number>;
  for (const id of ids) {
    const checked = probability.safeParse(pick(id));
    if (!checked.success) return;
    scores[id] = checked.data;
  }
  return scores;
}

export function createJev(
  config: { baseURL: string; apiKey: string },
  ledger: UsageLedger,
  send: typeof fetch = fetch,
) {
  const endpoint = new URL(config.baseURL);
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/systemone`;
  let retryAt = 0;

  return async function evaluate<Key extends string>(
    state: object,
    questions: Record<Key, Question>,
    scope: AssessmentScope,
  ): Promise<Decision<Key>> {
    return withAiSlot(async () => {
      if (!scope.isAllowed()) return { status: 'cancelled' };
      if (Date.now() < retryAt) return { status: 'unavailable' };
      const hold = ledger.reserveChat(scope.guildId, scope.userId, jevModel);
      if (hold.status !== 'reserved') return { status: hold.status === 'limit' ? 'limit' : 'unavailable' };

      let payload: unknown;
      try {
        const response = await send(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: jevModel, state, questions }),
          signal: AbortSignal.timeout(2_000),
        });
        if (!response.ok) {
          if (rejected.has(response.status)) {
            ledger.settleChat(hold.id, jevModel, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
          }
          if ([401, 402, 403, 429, 529].includes(response.status)) retryAt = Date.now() + 60_000;
          await response.body?.cancel();
          return { status: 'unavailable' };
        }
        payload = await response.json();
      } catch {
        return { status: 'unavailable' };
      }

      const parsed = result.safeParse(payload);
      if (!parsed.success) return { status: 'unavailable' };
      const { model, usage, answers } = parsed.data;
      const accounting = ledger.settleChat(hold.id, model, {
        prompt_tokens: usage.input_tokens,
        completion_tokens: 0,
        total_tokens: usage.input_tokens,
      });
      if (accounting !== 'settled') return { status: 'unavailable' };
      if (!scope.isAllowed()) return { status: 'cancelled' };

      const values = z.record(z.string(), answer).safeParse(answers);
      if (!values.success) return { status: 'unavailable' };
      const scores = readScores(Object.keys(questions) as Key[], id => values.data[id]?.noul);
      return scores ? { status: 'ok', scores } : { status: 'unavailable' };
    });
  };
}

export type Jev = ReturnType<typeof createJev>;
