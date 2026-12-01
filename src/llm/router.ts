import OpenAI from 'openai';
import type { ChatCompletionFunctionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { UsageLedger } from '../budget/ledger.js';
import { bgeEmbeddingRoute, maxChatOutputTokens } from '../budget/pricing.js';

export const embeddingDimensions = 1024;

const waiting: Array<() => void> = [];
let activeRequests = 0;

async function acquireSlot(): Promise<void> {
  if (activeRequests < 2) {
    activeRequests++;
    return;
  }
  await new Promise<void>(resolve => waiting.push(resolve));
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else activeRequests--;
}

export async function withAiSlot<T>(run: () => Promise<T>): Promise<T> {
  await acquireSlot();
  try {
    return await run();
  } finally {
    releaseSlot();
  }
}

export function createRouterClient({ baseURL, apiKey }: { baseURL: string; apiKey: string }) {
  return new OpenAI({
    baseURL,
    apiKey,
    defaultHeaders: { 'X-9Router-Token-Saver': 'off' },
    timeout: 20_000,
    maxRetries: 0,
  });
}

export type ChatRequest = {
  model: string;
  messages: ChatCompletionMessageParam[];
  guildId: string | null;
  userId: string | null;
  probe?: boolean;
  tools?: ChatCompletionFunctionTool[];
  isAllowed?: () => boolean;
  reasoningEffort?: 'none' | 'low';
  json?: boolean;
};

export async function completeChat(router: OpenAI, ledger: UsageLedger, request: ChatRequest) {
  return withAiSlot(async () => {
    if (request.isAllowed && !request.isAllowed()) return { status: 'cancelled' as const };
    const reservation = ledger.reserveChat(request.guildId, request.userId, request.model);
    if (reservation.status !== 'reserved') return reservation;

    const response = await router.chat.completions.create({
      model: request.model,
      messages: request.messages,
      tools: request.tools,
      reasoning_effort: request.reasoningEffort ?? 'none',
      ...(request.json ? { response_format: { type: 'json_object' as const } } : {}),
      max_tokens: request.probe ? 32 : maxChatOutputTokens,
      stream: false,
    });
    const accounting = ledger.settleChat(reservation.id, response?.model, response?.usage);
    if (accounting === 'unpriced') {
      console.error('Đã dừng chat trong tháng vì phản hồi 9router nằm ngoài bảng giá hoặc giới hạn token đã cấu hình.');
      return { status: 'unpriced' as const };
    }
    if (accounting === 'reserved') {
      console.warn('Đã giữ khoản dự trù vì 9router trả về usage thiếu hoặc không hợp lệ.');
    }
    const message = response?.choices?.[0]?.message;
    return { status: 'ok' as const, content: message?.content?.trim(), toolCalls: message?.tool_calls ?? [] };
  });
}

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
