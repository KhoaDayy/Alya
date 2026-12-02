import type OpenAI from 'openai';
import type { UsageLedger } from '../budget/ledger.js';
import { bgeEmbeddingRoute } from '../budget/pricing.js';
import { withAiSlot } from './request-slots.js';

export const embeddingDimensions = 1024;

export async function embedText(router: OpenAI, ledger: UsageLedger, input: string, scope: {
  guildId: string;
  userId: string;
  isAllowed: () => boolean;
}): Promise<number[]> {
  return withAiSlot(async () => {
    if (!scope.isAllowed()) throw new Error('Embedding cancelled');
    const reservation = ledger.reserveChat(scope.guildId, scope.userId, bgeEmbeddingRoute);
    if (reservation.status !== 'reserved') throw new Error('Embedding budget unavailable');
    let response;
    try {
      response = await router.embeddings.create({ model: bgeEmbeddingRoute, input, encoding_format: 'float' });
    } catch {
      throw new Error('Embedding request failed');
    }
    const usage = response.usage && {
      prompt_tokens: response.usage.prompt_tokens,
      completion_tokens: 0,
      total_tokens: response.usage.total_tokens,
    };
    if (ledger.settleChat(reservation.id, response.model, usage) !== 'settled') {
      throw new Error('Embedding usage unavailable');
    }
    const vector = response.data?.[0]?.embedding;
    if (vector?.length !== embeddingDimensions || !vector.every(Number.isFinite)) {
      throw new Error('Invalid embedding');
    }
    return vector;
  });
}
