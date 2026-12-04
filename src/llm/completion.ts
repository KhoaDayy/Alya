import type OpenAI from 'openai';
import type { ChatCompletionFunctionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { UsageLedger } from '../budget/ledger.js';
import { internalChatOutputTokens, rateForRoute } from '../budget/pricing.js';
import { withAiSlot } from './request-slots.js';
import { currentTurnTimer } from './turn-timing.js';

export const userReplyTimeoutMs = 120_000;
export const userReplyRequestTokens = 4_096;

export type ChatRequest = {
  model: string;
  messages: ChatCompletionMessageParam[];
  guildId: string | null;
  userId: string | null;
  probe?: boolean;
  userReply?: boolean;
  tools?: ChatCompletionFunctionTool[];
  isAllowed?: () => boolean;
  signal?: AbortSignal;
  reasoningEffort?: 'none' | 'low';
  json?: boolean;
};

export async function completeChat(router: OpenAI, ledger: UsageLedger, request: ChatRequest) {
  const label = request.json ? 'guard' : 'model';
  return withAiSlot(() => requestCompletion(router, ledger, request, label), label);
}

async function requestCompletion(router: OpenAI, ledger: UsageLedger, request: ChatRequest, label: 'guard' | 'model') {
  if (request.signal?.aborted || (request.isAllowed && !request.isAllowed())) return { status: 'cancelled' as const };
  const rate = rateForRoute(request.model);
  const modelOutputLimit = rate?.maxOutputTokens || userReplyRequestTokens;
  const maxTokens = request.probe ? 32
    : request.userReply ? Math.min(modelOutputLimit, userReplyRequestTokens) : internalChatOutputTokens;
  const reservation = ledger.reserveChat(request.guildId, request.userId, request.model, maxTokens);
  if (reservation.status !== 'reserved') return reservation;

  const signal = request.signal;
  const timer = currentTurnTimer();
  const started = performance.now();
  if (request.userReply) timer?.mark('model_dispatch', started, started);
  let response;
  try {
    response = await router.chat.completions.create({
      model: request.model,
      messages: request.messages,
      tools: request.tools,
      reasoning_effort: request.reasoningEffort ?? 'none',
      ...(request.json ? { response_format: { type: 'json_object' as const } } : {}),
      max_tokens: maxTokens,
      stream: false,
    }, { signal, maxRetries: 0, ...(request.userReply && { timeout: userReplyTimeoutMs }) });
  } catch (error) {
    // A dispatched request can be billed even when the caller receives no response.
    if (request.userReply || !rate) ledger.settleChatEstimate(reservation.id);
    throw error;
  } finally {
    timer?.mark(label, started, performance.now(),
      `${request.model}${request.tools?.length ? ` tools=${request.tools.length}` : ''} messages=${request.messages.length}`);
  }
  const accounting = ledger.settleChat(reservation.id, response?.model, response?.usage);
  if (accounting === 'reserved' && request.userReply) ledger.settleChatEstimate(reservation.id);
  if (request.userReply && signal?.aborted) return { status: 'cancelled' as const };
  if (accounting === 'reserved' && !request.userReply) {
    console.warn('Đã giữ khoản dự trù vì 9router trả về usage thiếu hoặc không hợp lệ.');
  }
  const choice = response?.choices?.[0];
  const content = choice?.message?.content ?? undefined;
  return {
    status: 'ok' as const,
    content: request.userReply ? content : content?.trim(),
    toolCalls: choice?.message?.tool_calls ?? [],
    finishReason: choice?.finish_reason,
  };
}
