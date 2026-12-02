import type OpenAI from 'openai';
import type { ChatCompletionFunctionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { UsageLedger } from '../budget/ledger.js';
import { maxChatOutputTokens } from '../budget/pricing.js';
import { withAiSlot } from './request-slots.js';

export type ChatRequest = {
  model: string;
  messages: ChatCompletionMessageParam[];
  guildId: string | null;
  userId: string | null;
  probe?: boolean;
  tools?: ChatCompletionFunctionTool[];
  isAllowed?: () => boolean;
  signal?: AbortSignal;
  reasoningEffort?: 'none' | 'low';
  json?: boolean;
};

export async function completeChat(router: OpenAI, ledger: UsageLedger, request: ChatRequest) {
  return withAiSlot(async () => {
    if (request.signal?.aborted || (request.isAllowed && !request.isAllowed())) return { status: 'cancelled' as const };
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
    }, request.signal ? { signal: request.signal, maxRetries: 0 } : undefined);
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
