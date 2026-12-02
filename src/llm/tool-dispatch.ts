import type { ToolErrorCode, ToolExecutionContext, ToolFailure, ToolResult, ToolResultFormatter } from '../tools/contracts.js';
import type { ToolRegistry } from '../tools/registry.js';
import { TurnInterrupted, withinDeadline } from './turn-deadline.js';

const messages: Record<ToolErrorCode, string> = {
  invalid_args: 'Tham số không hợp lệ.',
  denied: 'Công cụ này không được cấp cho lượt hiện tại.',
  unavailable: 'Công cụ này hiện không dùng được.',
  timeout: 'Công cụ không trả kết quả kịp thời.',
  cancelled: 'Lượt gọi công cụ đã dừng.',
  rate_limited: 'Chưa thể gọi công cụ lúc này.',
  blocked: 'Không thể cung cấp nội dung từ công cụ này.',
  execution_failed: 'Công cụ không lấy được kết quả.',
  execution_unknown: 'Kết quả thao tác chưa xác định. Hãy kiểm tra trạng thái trước khi gửi lại.',
};

// These legacy validators return fixed correction text. Other untyped errors may contain internal data.
const legacyValidationMessages = new Map<string, readonly string[]>([
  ['search_history', ['Ngày bắt đầu cần sớm hơn hoặc bằng ngày kết thúc.']],
  ['heartbeat_manage', [
    'Cần nêu rõ kênh nhận báo cáo trong tin nhắn.',
    'Lịch cron 5 trường không hợp lệ.',
    'Cần biết chu kỳ và việc cần làm.',
    'Cần ID của lịch trong máy chủ này.',
    'Cần cho biết phần muốn sửa.',
  ]],
]);

export function toolError(code: ToolErrorCode): Extract<ToolResult, { status: 'error' }> {
  return { status: 'error', code, message: messages[code] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFailure(value: unknown): value is ToolFailure {
  return isRecord(value) && typeof value.code === 'string' && Object.hasOwn(messages, value.code)
    && typeof value.message === 'string';
}

function normalize(name: string, value: unknown): ToolResult {
  if (!isRecord(value)) return value === undefined ? toolError('execution_failed') : { status: 'ok', data: value };
  if (value.status === 'error' && isFailure(value)) {
    return { status: 'error', code: value.code, message: value.message, retryable: value.retryable === true };
  }
  if (value.status === 'ok' && Object.hasOwn(value, 'data')) return { status: 'ok', data: value.data };
  if (value.status === 'partial' && Object.hasOwn(value, 'data') && Array.isArray(value.issues) && value.issues.every(isFailure)) {
    return { status: 'partial', data: value.data, issues: value.issues };
  }
  if (Object.hasOwn(value, 'error')) {
    if (typeof value.error === 'string' && legacyValidationMessages.get(name)?.includes(value.error)) {
      return { status: 'error', code: 'invalid_args', message: value.error };
    }
    return toolError('execution_failed');
  }

  // Compatibility for web_extract until its adapter returns the typed partial result.
  if (name === 'web_extract' && Array.isArray(value.pages)) {
    const issues: ToolFailure[] = [];
    const pages = value.pages.map(page => {
      if (!isRecord(page) || !Object.hasOwn(page, 'error')) return page;
      const { code, message } = toolError('execution_failed');
      issues.push({ code, message });
      return { url: page.url, error: message };
    });
    if (issues.length) return { status: 'partial', data: { pages }, issues };
  }
  return { status: 'ok', data: value };
}

function modelFailure({ code, message }: ToolFailure) {
  return { code, message: code === 'rate_limited' || code === 'execution_failed' ? messages[code] : message };
}

export function safeToolResult(result: ToolResult): ToolResult {
  if (result.status === 'error') return { status: 'error', ...modelFailure(result) };
  if (result.status === 'partial') return { ...result, issues: result.issues.map(modelFailure) };
  return result;
}

export const identityToolFormatter: ToolResultFormatter = ({ result }) => {
  let value: unknown;
  if (result.status === 'error') {
    const { code, message } = modelFailure(result);
    value = { error: message, code };
  } else if (result.status === 'partial') {
    const data = isRecord(result.data) ? result.data : { data: result.data };
    value = { ...data, status: 'partial', issues: result.issues.map(modelFailure) };
  } else {
    value = result.data;
  }
  const content = JSON.stringify(value);
  return { content, bytes: Buffer.byteLength(content), truncated: false };
};

export type ToolScreener = (toolName: string, content: string, context: ToolExecutionContext) => Promise<string | ToolFailure>;

type DispatchInput = {
  registry: ToolRegistry;
  offered: ReadonlySet<string>;
  invokedEffects: Set<string>;
  name: string;
  args: string;
  isAllowed: () => boolean;
  signal?: AbortSignal;
  timeoutMs: number;
  screen?: ToolScreener;
};

type DispatchResult = {
  result: ToolResult;
  attempts: number;
  interrupted: boolean;
};

function canRetry(result: ToolResult): boolean {
  return result.status === 'error' && result.retryable === true
    && ['unavailable', 'timeout', 'rate_limited', 'execution_failed'].includes(result.code);
}

export async function dispatchTool(input: DispatchInput): Promise<DispatchResult> {
  const { registry, offered, name, args } = input;
  let attempts = 0;
  let effectStarted = false;
  const failure = (code: ToolErrorCode, interrupted = false) => ({ result: toolError(code), attempts, interrupted });
  function gate(): ToolErrorCode | undefined {
    if (input.signal?.aborted || !input.isAllowed()) return 'cancelled';
    const status = registry.status(name);
    if (status === 'unavailable') return 'unavailable';
    if (status !== 'available' || !offered.has(name)) return 'denied';
  }

  try {
    const blocked = gate();
    if (blocked) return failure(blocked);
    const tool = registry.get(name);
    if (!tool) return failure('denied');
    const prepared = tool.prepare(args);
    if (prepared.status === 'error') return { result: prepared, attempts, interrupted: false };

    const { effects, effectsForArgs } = tool.metadata;
    const readOnly = (effectsForArgs?.(prepared.args) ?? effects).every(effect => effect === 'read');
    const effectKey = readOnly ? undefined : JSON.stringify([name, prepared.args]);
    if (effectKey !== undefined && input.invokedEffects.has(effectKey)) return failure('denied');

    return await withinDeadline(input.signal, input.timeoutMs, async signal => {
      const context = { signal, isAllowed: () => !signal.aborted && !gate() };
      if (effectKey !== undefined) {
        input.invokedEffects.add(effectKey);
        effectStarted = true;
      }
      attempts++;
      let result = normalize(name, await prepared.run(context));
      const afterRun = gate();
      if (afterRun) return failure(afterRun);
      if (readOnly && canRetry(result) && context.isAllowed()) {
        attempts++;
        result = normalize(name, await prepared.run(context));
      }
      const beforeScreen = gate();
      if (beforeScreen) return failure(beforeScreen);
      if (input.screen && result.status !== 'error' && context.isAllowed()) {
        const content = JSON.stringify(result.data);
        const screened = await input.screen(name, content, context);
        if (typeof screened !== 'string') result = { ...screened, status: 'error' };
        else if (screened !== content) {
          const filtered = normalize(name, JSON.parse(screened));
          result = result.status === 'partial' && filtered.status === 'ok'
            ? { ...result, data: filtered.data } : filtered;
        }
      }
      const beforeReturn = gate();
      if (beforeReturn && (result.status !== 'error' || result.code !== 'blocked')) return failure(beforeReturn);
      return { result, attempts, interrupted: false };
    });
  } catch (error) {
    if (error instanceof TurnInterrupted) return failure(effectStarted ? 'execution_unknown' : error.code, true);
    return failure(gate() ?? 'execution_failed');
  }
}
