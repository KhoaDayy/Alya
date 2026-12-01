import type { UsageLedger } from '../../budget/ledger.js';
import { toolRate } from '../../budget/tool-pricing.js';
import type { ToolKind } from '../../budget/tool-pricing.js';
import { withAiSlot } from '../../llm/request-slots.js';
import type { AssessmentScope } from '../jev.js';

export type ToolScope = AssessmentScope & { userId: string };
type ToolResult<T> = { status: 'ok'; value: T } | { status: 'limit' | 'cancelled' | 'unavailable' };

const webLimit = 256 * 1024;
const failedBeforeWork = new Set([400, 401, 402, 403, 404, 422, 429]);
const endpoints: Record<ToolKind, string> = { search: 'search', fetch: 'web/fetch', image: 'images/generations' };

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
    value?: T; cost?: number;
  }): Promise<ToolResult<T>> {
    const maximum = model ? toolRate(kind, model) : undefined;
    if (!model || maximum === undefined) return { status: 'unavailable' };
    return withAiSlot(async () => {
      if (!scope.isAllowed()) return { status: 'cancelled' };
      const held = ledger.reserveTool(scope.guildId, scope.userId, kind, model);
      if (held.status !== 'reserved') return { status: held.status === 'limit' ? 'limit' : 'unavailable' };
      try {
        const result = await send(new URL(endpoints[kind], base), {
          method: 'POST', redirect: 'error',
          headers: {
            Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json', 'X-9Router-Token-Saver': 'off',
          },
          body: JSON.stringify({ model, ...args }),
          signal: AbortSignal.timeout(kind === 'image' ? 60_000 : 15_000),
        });
        if (!result.ok) {
          if (failedBeforeWork.has(result.status)) ledger.settleTool(held.id, 0);
          await result.body?.cancel();
          return { status: 'unavailable' };
        }
        const data = await readJson(result, kind === 'image' ? 9 * 1024 * 1024 : webLimit);
        const checked = parse(data);
        if (checked.cost === undefined || ledger.settleTool(held.id, checked.cost) !== 'settled') {
          return { status: 'unavailable' };
        }
        if (!scope.isAllowed()) return { status: 'cancelled' };
        return checked.value === undefined ? { status: 'unavailable' } : { status: 'ok', value: checked.value };
      } catch {
        return { status: 'unavailable' };
      }
    });
  };
}

export type RouterToolRequest = ReturnType<typeof createRouterToolRequest>;
