import { randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import { APIConnectionTimeoutError } from 'openai';
import type { ChatCompletionMessageFunctionToolCall } from 'openai/resources/chat/completions';
import type { UsageLedger } from '../budget/ledger.js';
import type { ToolOutcome } from '../db/tool-trace.js';
import type { ToolDispatchEvent, ToolResult, ToolResultFormatter } from '../tools/contracts.js';
import { withToolDescription } from '../tools/definition.js';
import type { ToolRegistry } from '../tools/registry.js';
import { formatToolResult as formatBudgetedResult, TOOL_RESULT_RESERVE_BYTES } from '../tools/result-budget.js';
import { completeChat } from './completion.js';
import type { ChatRequest } from './completion.js';
import { dispatchTool, safeToolResult, toolError } from './tool-dispatch.js';
import type { ToolScreener } from './tool-dispatch.js';
import { TurnInterrupted, withinDeadline } from './turn-deadline.js';

const defaults = {
  toolCalls: 4,
  modelRequests: 5,
  modelTimeoutMs: 25_000,
  // Image generation can take 60 seconds, followed or preceded by vision and guard requests.
  toolTimeoutMs: 130_000,
  turnTimeoutMs: 180_000,
  resultLimitBytes: 64 * 1024,
};

type TurnOptions = {
  limits?: Partial<typeof defaults>;
  now?: () => number;
  formatToolResult?: ToolResultFormatter;
  isToolAllowed?: (name: string) => boolean;
  describeTool?: (name: string) => string | undefined;
  hasClarification?: () => boolean;
  onDispatch?: (event: ToolDispatchEvent) => void;
};

function takeCalls(calls: readonly unknown[], usedIds: Set<string>, limit: number) {
  const admitted: ChatCompletionMessageFunctionToolCall[] = [];
  for (const candidate of calls) {
    if (admitted.length >= limit) break;
    if (candidate === null || typeof candidate !== 'object') continue;
    const call = candidate as Partial<ChatCompletionMessageFunctionToolCall>;
    if (call.type !== 'function' || typeof call.id !== 'string' || !/^[!-~]{1,128}$/.test(call.id)) continue;
    if (usedIds.has(call.id) || typeof call.function?.name !== 'string' || !/^[\w-]{1,64}$/.test(call.function.name) ||
        typeof call.function.arguments !== 'string') continue;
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
    isToolAllowed, describeTool, hasClarification, onDispatch,
  } = options;
  const limits = { ...defaults, ...options.limits };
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
  let remainingModelRequests = limits.modelRequests;
  let remainingTurnBytes = limits.resultLimitBytes;
  let callIndex = 0;
  let synthesize = false;

  while (remainingModelRequests > 0) {
    if (!isAllowed()) return { status: 'cancelled' as const };
    // Give each later result its full reserve while allowing one result to use the last few bytes.
    const remainingCalls = Math.min(limits.toolCalls - callIndex, Math.ceil(remainingTurnBytes / TOOL_RESULT_RESERVE_BYTES));
    remainingModelRequests--;
    const canDispatch = !synthesize && remainingCalls > 0 && remainingModelRequests > 0;
    const definitions = canDispatch
      ? registry.definitions.filter(({ function: { name } }) =>
        registry.status(name) === 'available' && isToolAllowed?.(name) !== false) : [];
    const offered = new Set(definitions.map(tool => tool.function.name));
    const modelTools = describeTool
      ? definitions.map(tool => withToolDescription(tool, describeTool(tool.function.name)))
      : definitions;
    let model;
    try {
      model = await withinDeadline(signal, Math.min(limits.modelTimeoutMs, remainingTime()), modelSignal =>
        completeChat(router, ledger, {
          ...request,
          messages: [...messages],
          tools: modelTools.length ? modelTools : undefined,
          isAllowed,
          signal: modelSignal,
        }));
    } catch (error) {
      if (error instanceof TurnInterrupted) return { status: error.code };
      if (error instanceof APIConnectionTimeoutError) return { status: 'timeout' as const };
      throw error;
    }
    if (!isAllowed()) return { status: 'cancelled' as const };
    if (remainingTime() <= 0) return { status: 'timeout' as const };
    if (model.status !== 'ok' || !canDispatch || !Array.isArray(model.toolCalls) || model.toolCalls.length === 0) return model;
    const calls = takeCalls(model.toolCalls, usedIds, remainingCalls);
    if (calls.length === 0) return model;

    messages.push({ role: 'assistant', content: model.content ?? null, tool_calls: calls });
    // Keep slots for later batches while another tool-enabled model request is possible.
    const resultSlots = remainingModelRequests > 1 ? remainingCalls : calls.length;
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
