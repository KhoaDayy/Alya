import type { UsageLedger } from '../../budget/ledger.js';
import { toolRate } from '../../budget/tool-pricing.js';
import type { ToolKind, WebRouteKind } from '../../budget/tool-pricing.js';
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

export type WebPricingConfig = {
  searchPricePicos?: number;
  fetchPricePicos?: number;
  searchRouteKind?: WebRouteKind;
  fetchRouteKind?: WebRouteKind;
};

export function createRouterToolRequest(config: WebPricingConfig & { baseURL: string; apiKey: string }, ledger: UsageLedger, send: typeof fetch) {
  const base = new URL(config.baseURL.replace(/\/+$/, '') + '/');
  const fallbackPrices = { search: config.searchPricePicos, fetch: config.fetchPricePicos };
  const routeKinds = { search: config.searchRouteKind, fetch: config.fetchRouteKind };
  return async function request<T>(kind: ToolKind, model: string | undefined, scope: ToolScope, args: object, parse: (data: unknown, directModel?: string) => {
    value?: T; cost?: number; issues?: readonly ToolFailure[];
  }): Promise<ToolResult<T>> {
    if (!model) return { status: 'unavailable' };
    const routeKind = kind === 'image' ? undefined : routeKinds[kind];
    const direct = routeKind !== 'combo' && toolRate(kind, model) !== undefined;
    const unavailable = (failure: ToolFailure): ToolResult<T> =>
      kind === 'image' ? { status: 'unavailable' } : { status: 'unavailable', failure };
    return withAiSlot(async () => {
      const parentSignal = kind === 'image' ? undefined : scope.signal;
      if (parentSignal?.aborted || !scope.isAllowed()) return { status: 'cancelled' };
      const held = ledger.reserveTool(scope.guildId, scope.userId, kind, model, kind === 'image' ? undefined : fallbackPrices[kind], routeKind);
      if (held.status !== 'reserved') return { status: held.status === 'limit' ? 'limit' : 'unavailable' };
      const timeout = AbortSignal.timeout(kind === 'image' ? 60_000 : 15_000);
      try {
        const result = await send(new URL(endpoints[kind], base), {
          method: 'POST', redirect: 'error',
          headers: {
            Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json', 'X-9Router-Token-Saver': 'off',
          },
          body: JSON.stringify({ model, ...args }),
          signal: parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout,
        });
        if (!result.ok) {
          // A combo may have run other providers before returning this status.
          if (failedBeforeWork.has(result.status) && direct) ledger.settleTool(held.id, 0);
          else if (held.cost === undefined) ledger.settleTool(held.id, undefined);
          await result.body?.cancel().catch(() => {});
          return unavailable(researchHttpFailure(result.status));
        }
        const data = await readJson(result, kind === 'image' ? 9 * 1024 * 1024 : webLimit);
        const checked = parse(data, direct ? model : undefined);
        const cost = checked.cost ?? (kind !== 'image' && checked.value !== undefined ? held.cost : undefined);
        if (cost !== undefined || held.cost === undefined) ledger.settleTool(held.id, cost);
        if (parentSignal?.aborted || !scope.isAllowed()) return { status: 'cancelled' };
        if (checked.value === undefined) return unavailable(missingResearchData);
        return checked.issues
          ? { status: 'ok', value: checked.value, issues: checked.issues }
          : { status: 'ok', value: checked.value };
      } catch (error) {
        if (held.cost === undefined) ledger.settleTool(held.id, undefined);
        if (kind !== 'image' && (parentSignal?.aborted || !scope.isAllowed())) return { status: 'cancelled' };
        return unavailable(researchRequestFailure(error, timeout));
      }
    }, 'tool');
  };
}

export type RouterToolRequest = ReturnType<typeof createRouterToolRequest>;
