import type OpenAI from 'openai';
import type { ChatCompletionFunctionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { UsageLedger } from '../budget/ledger.js';
import { internalChatOutputTokens, rateForRoute } from '../budget/pricing.js';
import { withAiSlot } from './request-slots.js';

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
  return withAiSlot(async () => {
    if (request.signal?.aborted || (request.isAllowed && !request.isAllowed())) return { status: 'cancelled' as const };
    const modelOutputLimit = rateForRoute(request.model)?.maxOutputTokens ?? userReplyRequestTokens;
    const maxTokens = request.probe ? 32
      : request.userReply ? Math.min(modelOutputLimit, userReplyRequestTokens) : internalChatOutputTokens;
    if (maxTokens === 0) return { status: 'unpriced' as const };
    const reservation = ledger.reserveChat(request.guildId, request.userId, request.model, maxTokens);
    if (reservation.status !== 'reserved') return reservation;

    const signal = request.signal;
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
      if (request.userReply) ledger.settleChatEstimate(reservation.id);
      throw error;
    }
    const accounting = ledger.settleChat(reservation.id, response?.model, response?.usage);
    if (accounting === 'reserved' && request.userReply) ledger.settleChatEstimate(reservation.id);
    if (request.userReply && signal?.aborted) return { status: 'cancelled' as const };
    if (accounting === 'unpriced') {
      console.error('Đã dừng chat trong tháng vì phản hồi 9router nằm ngoài bảng giá hoặc giới hạn token đã cấu hình.');
      return { status: 'unpriced' as const };
    }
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
  });
}
