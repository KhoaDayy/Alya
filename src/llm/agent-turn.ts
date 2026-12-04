import { randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import { APIConnectionTimeoutError, APIError } from 'openai';
import type { ChatCompletionMessageFunctionToolCall } from 'openai/resources/chat/completions';
import type { UsageLedger } from '../budget/ledger.js';
import type { ToolOutcome } from '../db/tool-trace.js';
import { errorSummary } from '../logging.js';
import type { ToolDispatchEvent, ToolResult, ToolResultFormatter } from '../tools/contracts.js';
import { withToolDescription } from '../tools/definition.js';
import type { ToolRegistry } from '../tools/registry.js';
import { formatToolResult as formatBudgetedResult, TOOL_RESULT_RESERVE_BYTES } from '../tools/result-budget.js';
import { completeChat, userReplyTimeoutMs } from './completion.js';
import type { ChatRequest } from './completion.js';
import { dispatchTool, safeToolResult, toolError } from './tool-dispatch.js';
import type { ToolScreener } from './tool-dispatch.js';
import { TurnInterrupted, withinDeadline } from './turn-deadline.js';

const chatToolCallLimit = 12;
const skillTools = new Set(['skill_view', 'skills_list']);
const defaults = {
  toolCalls: 4,
  modelRequests: 5,
  modelTimeoutMs: 25_000,
  // Image generation can take 60 seconds, followed or preceded by vision and guard requests.
  toolTimeoutMs: 130_000,
  turnTimeoutMs: 180_000,
  resultLimitBytes: 64 * 1024,
};

const continueReply = 'Viết tiếp đúng chỗ câu trả lời trước bị dừng. Chỉ trả về phần tiếp theo, giữ khoảng trắng hoặc xuống dòng cần thiết ở điểm nối, không nhắc lại phần đã viết.';
const sentenceEnd = /[.!?…]+["”’»*_)\]]*(?:[ \t]*\[S\d+\])*(?=\s|$)/gi;

export function completeReplyPrefix(content: string, maxLength = Infinity): string {
  let end = 0;
  let offset = 0;
  let fence = 0;
  let codeEnd = 0;
  let closingTicks = 0;
  for (const line of content.split('\n')) {
    if (offset >= maxLength) break;
    const lineEnd = offset + line.length;
    const ticks = /^\s*(`{3,})/.exec(line)?.[1]?.length;
    if (ticks && !fence) fence = ticks;
    else if (fence && ticks && ticks >= fence && /^\s*`+\s*$/.test(line)) {
      fence = 0;
      if (lineEnd <= maxLength) end = lineEnd;
    } else if (fence) {
      if (lineEnd < content.length && lineEnd + 1 + fence <= maxLength && line.trim()) {
        codeEnd = lineEnd + 1;
        closingTicks = fence;
      }
    } else {
      const listMarkerLength = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)])(?:\s+|$)/.exec(line)?.[0].length ?? 0;
      if (listMarkerLength && lineEnd < content.length && lineEnd <= maxLength && line.slice(listMarkerLength).trim()) {
        end = lineEnd;
      } else {
        for (const match of line.matchAll(sentenceEnd)) {
          const boundary = offset + match.index + match[0].length;
          if (boundary > maxLength) break;
          if (match.index >= listMarkerLength) end = boundary;
        }
      }
    }
    offset += line.length + 1;
  }
  if (codeEnd > end) return content.slice(0, codeEnd).trimStart() + '`'.repeat(closingTicks);
  return content.slice(0, end).trim();
}

type TurnOptions = {
  limits?: Partial<typeof defaults>;
  now?: () => number;
  formatToolResult?: ToolResultFormatter;
  isToolAllowed?: (name: string) => boolean;
  describeTool?: (name: string) => string | undefined;
  hasClarification?: () => boolean;
  shouldStopContinuing?: (content: string) => boolean;
  onDispatch?: (event: ToolDispatchEvent) => void;
  /**
   * Resolves once the caller may act on model output. The first model request can start before an input check finishes;
   * no tool runs and no content is returned until the gate resolves true.
   */
  gate?: Promise<boolean>;
};

function takeCalls(calls: readonly unknown[], usedIds: Set<string>, remaining: number, resultSlots: number,
  isExempt: (name: string) => boolean) {
  const admitted: ChatCompletionMessageFunctionToolCall[] = [];
  for (const candidate of calls) {
    if (admitted.length >= resultSlots) break;
    if (candidate === null || typeof candidate !== 'object') continue;
    const call = candidate as Partial<ChatCompletionMessageFunctionToolCall>;
    if (call.type !== 'function' || typeof call.id !== 'string' || !/^[!-~]{1,128}$/.test(call.id)) continue;
    if (usedIds.has(call.id) || typeof call.function?.name !== 'string' || !/^[\w-]{1,64}$/.test(call.function.name) ||
        typeof call.function.arguments !== 'string') continue;
    if (!isExempt(call.function.name)) {
      if (remaining <= 0) continue;
      remaining--;
    }
    usedIds.add(call.id);
    admitted.push({ id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments } });
  }
  return admitted;
}

function trace(write: () => void): void {
  try {
    write();
  } catch {
    console.warn('Không ghi được nhật ký công cụ.');
  }
}

export async function runChatTurn(
  router: OpenAI,
  ledger: UsageLedger,
  request: Omit<ChatRequest, 'probe' | 'tools'>,
  registry: ToolRegistry,
  channelAllowed: () => boolean,
  screenTool?: ToolScreener,
  onToolRun?: (item: ToolOutcome) => void,
  options: TurnOptions = {},
) {
  const {
    now = () => performance.now(), formatToolResult = formatBudgetedResult,
    isToolAllowed, describeTool, hasClarification, onDispatch, gate,
  } = options;
  const modelTimeoutMs = request.userReply ? userReplyTimeoutMs : defaults.modelTimeoutMs;
  const limits = {
    ...defaults, modelTimeoutMs,
    // Leave room to offer skill tools after the last counted call and then synthesize.
    ...(request.userReply && { toolCalls: chatToolCallLimit, modelRequests: chatToolCallLimit + 2 }),
    ...options.limits,
  };
  const turnId = randomUUID();
  const messages = [...request.messages];
  const usedIds = new Set<string>();
  const invokedEffects = new Set<string>();
  const { signal } = request;
  const deadline = now() + limits.turnTimeoutMs;
  const remainingTime = () => deadline - now();
  let active = true;
  const isAllowed = () => {
    active &&= !signal?.aborted && channelAllowed();
    return active;
  };
  async function complete(input: ChatRequest['messages'], tools?: ChatRequest['tools']) {
    try {
      return await withinDeadline(signal, Math.min(limits.modelTimeoutMs, remainingTime()), modelSignal =>
        completeChat(router, ledger, { ...request, messages: input, tools, isAllowed, signal: modelSignal }));
    } catch (error) {
      if (error instanceof TurnInterrupted) return { status: error.code };
      if (error instanceof APIConnectionTimeoutError) return { status: 'timeout' as const };
      throw error;
    }
  }

  async function finishReply(first: string) {
    let content = first;
    while (remainingTime() > 0 && !options.shouldStopContinuing?.(content)) {
      if (!isAllowed()) return { status: 'cancelled' as const };
      const next = await complete([
        ...messages,
        ...(content ? [{ role: 'assistant' as const, content }] : []),
        { role: 'user', content: continueReply },
      ]).catch((error: unknown) => {
        if (!(error instanceof APIError)) throw error;
        console.warn('Lỗi viết tiếp câu trả lời Alya:', errorSummary(error));
        return undefined;
      });
      if (!isAllowed() || next?.status === 'cancelled') return { status: 'cancelled' as const };
      if (next?.status !== 'ok' || remainingTime() <= 0) break;
      if (next.finishReason !== 'length' && next.finishReason !== 'stop' && next.finishReason !== undefined) break;
      if (!next.content?.trim()) break;
      content += next.content;
      if (next.finishReason !== 'length') return { ...next, content: content.trim() };
    }
    return { status: 'ok' as const, content: completeReplyPrefix(content), incomplete: true };
  }
  let remainingModelRequests = limits.modelRequests;
  let remainingTurnBytes = limits.resultLimitBytes;
  let callIndex = 0;
  let countedCalls = 0;
  let synthesize = false;

  while (remainingModelRequests > 0) {
    if (!isAllowed()) return { status: 'cancelled' as const };
    // Give each later result its full reserve while allowing one result to use the last few bytes.
    const byteSlots = Math.ceil(remainingTurnBytes / TOOL_RESULT_RESERVE_BYTES);
    const remainingCalls = limits.toolCalls - countedCalls;
    remainingModelRequests--;
    const canDispatch = !synthesize && byteSlots > 0 && remainingModelRequests > 0;
    const definitions = canDispatch
      ? registry.definitions.filter(({ function: { name } }) =>
        (remainingCalls > 0 || (request.userReply && skillTools.has(name))) &&
        registry.status(name) === 'available' && isToolAllowed?.(name) !== false) : [];
    const offered = new Set(definitions.map(tool => tool.function.name));
    const modelTools = describeTool
      ? definitions.map(tool => withToolDescription(tool, describeTool(tool.function.name)))
      : definitions;
    const model = await complete([...messages], modelTools.length ? modelTools : undefined);
    if (!isAllowed()) return { status: 'cancelled' as const };
    if (remainingTime() <= 0) return { status: 'timeout' as const };
    if (gate && !await gate.catch(() => false)) return { status: 'cancelled' as const };
    if (!isAllowed()) return { status: 'cancelled' as const };
    if (model.status !== 'ok') return model;
    if (request.userReply && model.finishReason === 'length') return finishReply(model.content ?? '');
    model.content = model.content?.trim();
    if (!canDispatch || !Array.isArray(model.toolCalls) || model.toolCalls.length === 0) return model;
    const isExempt = (name: string) => Boolean(request.userReply && skillTools.has(name) && offered.has(name));
    const calls = takeCalls(model.toolCalls, usedIds, remainingCalls, byteSlots, isExempt);
    if (calls.length === 0) return model;
    const counted = calls.filter(call => !isExempt(call.function.name)).length;
    countedCalls += counted;
    if (counted === 0 && options.limits?.modelRequests === undefined) remainingModelRequests++;

    messages.push({ role: 'assistant', content: model.content ?? null, tool_calls: calls });
    // Keep slots for later batches while another tool-enabled model request is possible.
    const resultSlots = remainingModelRequests > 1
      ? Math.min(byteSlots, remainingCalls + calls.length - counted) : calls.length;
    let clarified = false;
    for (const [index, call] of calls.entries()) {
      const name = call.function.name;
      const started = now();
      const entry = registry.entry(name);
      const dispatch = clarified || synthesize
        ? { result: toolError('cancelled'), attempts: 0, interrupted: false }
        : await dispatchTool({
          registry, offered, invokedEffects, name, args: call.function.arguments, isAllowed, isToolAllowed, signal,
          timeoutMs: Math.min(limits.toolTimeoutMs, remainingTime()), screen: screenTool,
        });
      if (dispatch.result.status === 'ok' && (name === 'clarify' || hasClarification?.())) clarified = true;
      if (dispatch.interrupted) synthesize = true;
      let result: ToolResult = safeToolResult(dispatch.result);
      const resultLimitBytes = entry?.metadata.resultLimitBytes ?? 1024;
      const pendingResults = (clarified || synthesize ? calls.length : resultSlots) - index - 1;
      const reserve = pendingResults * TOOL_RESULT_RESERVE_BYTES;
      const formatInput = {
        toolName: entry ? name : 'unregistered', result, resultLimitBytes, remainingTurnBytes: remainingTurnBytes - reserve,
      };
      let formatted;
      try {
        formatted = formatToolResult(formatInput);
      } catch {
        result = toolError('execution_failed');
        formatted = formatBudgetedResult({ ...formatInput, result });
      }
      if (formatted.failure) result = { status: 'error', ...formatted.failure };
      remainingTurnBytes -= formatted.bytes;
      messages.push({ role: 'tool', tool_call_id: call.id, content: formatted.content });

      callIndex++;
      const event: ToolDispatchEvent = {
        turnId, turnKind: registry.kind, callId: `${turnId}:${callIndex}`, callIndex,
        ...(entry ? { toolName: name } : {}),
        attempts: dispatch.attempts, durationMs: Math.round(now() - started), truncated: formatted.truncated,
        ...(result.status === 'error' ? { status: 'error', code: result.code } : { status: result.status }),
      };
      trace(() => onDispatch?.(event));
      trace(() => onToolRun?.({
        tool: event.toolName ?? 'unregistered',
        outcome: event.status === 'error' ? (event.code === 'denied' ? 'denied' : 'error') : 'ok',
        durationMs: event.durationMs,
      }));
    }
    if (clarified) return { status: 'clarified' as const };
  }
}
