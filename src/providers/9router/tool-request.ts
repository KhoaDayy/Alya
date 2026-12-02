import type { UsageLedger } from '../../budget/ledger.js';
import { toolRate } from '../../budget/tool-pricing.js';
import type { ToolKind } from '../../budget/tool-pricing.js';
import { withAiSlot } from '../../llm/request-slots.js';
import type { ToolFailure } from '../../tools/contracts.js';
import type { AssessmentScope } from '../jev.js';
import { missingResearchData, researchHttpFailure, researchRequestFailure } from '../research-http.js';

export type ToolScope = AssessmentScope & { userId: string; signal?: AbortSignal };
type ToolResult<T> =
  | { status: 'ok'; value: T; issues?: readonly ToolFailure[] }
  | { status: 'limit' | 'cancelled' | 'unavailable'; failure?: ToolFailure };

const webLimit = 256 * 1024;
const failedBeforeWork = new Set([400, 401, 402, 403, 404, 422, 429]);
const endpoints: Record<ToolKind, string> = { search: 'search', fetch: 'web/fetch', image: 'images/generations' };
const imageExecutionUnknown: ToolFailure = {
  code: 'execution_unknown', message: 'Chưa xác định được kết quả tạo ảnh.',
};
const invalidImageData: ToolFailure = {
  code: 'execution_failed', message: 'Ảnh trả về không hợp lệ.',
};

async function readJson(response: Response, max: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const pieces: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        return;
      }
      pieces.push(value);
    }
    return JSON.parse(Buffer.concat(pieces, size).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

export function createRouterToolRequest(config: { baseURL: string; apiKey: string }, ledger: UsageLedger, send: typeof fetch) {
  const base = new URL(config.baseURL.replace(/\/+$/, '') + '/');
  return async function request<T>(kind: ToolKind, model: string | undefined, scope: ToolScope, args: object, parse: (data: unknown) => {
    value?: T; cost?: number; issues?: readonly ToolFailure[];
  }): Promise<ToolResult<T>> {
    const maximum = model ? toolRate(kind, model) : undefined;
    if (!model || maximum === undefined) return { status: 'unavailable' };
    const unavailable = (failure: ToolFailure): ToolResult<T> => ({ status: 'unavailable', failure });
    const image = kind === 'image';
    return withAiSlot(async () => {
      // An in-flight image request may still run and incur a charge after the turn ends.
      const parentSignal = image ? undefined : scope.signal;
      if (scope.signal?.aborted || !scope.isAllowed()) return { status: 'cancelled' };
      const held = ledger.reserveTool(scope.guildId, scope.userId, kind, model);
      if (held.status !== 'reserved') return { status: held.status === 'limit' ? 'limit' : 'unavailable' };
      const timeout = AbortSignal.timeout(image ? 60_000 : 15_000);
      try {
        const result = await send(new URL(endpoints[kind], base), {
          method: 'POST', redirect: 'error',
          headers: {
            ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
            'Content-Type': 'application/json', 'X-9Router-Token-Saver': 'off',
          },
          body: JSON.stringify({ model, ...args }),
          signal: parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout,
        });
        if (!result.ok) {
          if (failedBeforeWork.has(result.status)) ledger.settleTool(held.id, 0);
          await result.body?.cancel().catch(() => {});
          const failure = researchHttpFailure(result.status);
          return unavailable(image && result.status >= 500 && failure.code !== 'timeout' ? imageExecutionUnknown : failure);
        }
        const data = await readJson(result, image ? 9 * 1024 * 1024 : webLimit);
        const checked = parse(data);
        if (checked.cost === undefined || ledger.settleTool(held.id, checked.cost) !== 'settled') {
          return unavailable(image ? invalidImageData : missingResearchData);
        }
        if (scope.signal?.aborted || !scope.isAllowed()) return { status: 'cancelled' };
        if (checked.value === undefined) return unavailable(image ? invalidImageData : missingResearchData);
        return checked.issues
          ? { status: 'ok', value: checked.value, issues: checked.issues }
          : { status: 'ok', value: checked.value };
      } catch (error) {
        if (!image && (parentSignal?.aborted || !scope.isAllowed())) return { status: 'cancelled' };
        const failure = researchRequestFailure(error, timeout);
        if (!image || failure.code === 'timeout') return unavailable(failure);
        return unavailable(error instanceof SyntaxError ? invalidImageData : imageExecutionUnknown);
      }
    });
  };
}

export type RouterToolRequest = ReturnType<typeof createRouterToolRequest>;
