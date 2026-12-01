import type OpenAI from 'openai';
import type { ChatCompletionMessageFunctionToolCall } from 'openai/resources/chat/completions';
import type { UsageLedger } from '../budget/ledger.js';
import type { ToolOutcome } from '../db/tool-trace.js';
import { completeChat } from '../llm/router.js';
import type { ChatRequest } from '../llm/router.js';
import type { ChatTool } from './chat-tools.js';

const maxToolCalls = 4;

function toolSucceeded(content: string): boolean {
  try {
    const result: unknown = JSON.parse(content);
    return !!result && typeof result === 'object' && !('error' in result);
  } catch {
    return false;
  }
}

export async function runChatTurn(
  router: OpenAI,
  ledger: UsageLedger,
  request: Omit<ChatRequest, 'probe' | 'tools'>,
  tools: ChatTool[],
  channelAllowed: () => boolean,
  screenTool?: (toolName: string, content: string) => Promise<string>,
  onToolRun?: (item: ToolOutcome) => void,
) {
  const registry = new Map(tools.map(tool => [tool.definition.function.name, tool]));
  const definitions = tools.map(tool => tool.definition);
  const messages = [...request.messages];
  let remainingCalls = maxToolCalls;

  while (channelAllowed()) {
    const enabled = remainingCalls > 0;
    const result = await completeChat(router, ledger, {
      ...request,
      messages,
      tools: enabled && definitions.length ? definitions : undefined,
      isAllowed: channelAllowed,
    });
    if (result.status !== 'ok' || !enabled || result.toolCalls.length === 0) return result;

    const calls = result.toolCalls
      .filter((call): call is ChatCompletionMessageFunctionToolCall =>
        call.type === 'function' && Boolean(call.id) &&
        typeof call.function?.name === 'string' &&
        typeof call.function.arguments === 'string')
      .slice(0, remainingCalls);
    if (calls.length === 0) return result;
    remainingCalls -= calls.length;
    messages.push({ role: 'assistant', content: result.content ?? null, tool_calls: calls });
    for (const call of calls) {
      if (!channelAllowed()) return;
      const tool = registry.get(call.function.name);
      const started = performance.now();
      let outcome: ToolOutcome['outcome'] = tool ? 'error' : 'denied';
      try {
        const content = tool
          ? await tool.execute(call.function.arguments)
          : JSON.stringify({ error: 'Công cụ này không được cấp cho lượt hiện tại.' });
        const screened = tool && screenTool ? await screenTool(call.function.name, content) : content;
        if (tool && toolSucceeded(screened)) outcome = 'ok';
        messages.push({ role: 'tool', tool_call_id: call.id, content: screened });
      } finally {
        try {
          onToolRun?.({
            tool: tool?.definition.function.name ?? 'unregistered', outcome,
            durationMs: Math.round(performance.now() - started),
          });
        } catch {
          console.warn('Không ghi được nhật ký công cụ.');
        }
      }
    }
  }
}
