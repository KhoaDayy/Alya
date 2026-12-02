import type { ResearchEvidence } from '../discord/research-evidence.js';
import type { Guard } from '../llm/guard.js';
import type { RouterTools } from '../providers/9router/tools.js';
import { cancelledResearch } from '../providers/research-http.js';
import type { ToolFailure } from './contracts.js';

export type ResearchScope = Parameters<RouterTools['search']>[1];
export type ResearchExecution = Pick<ResearchScope, 'isAllowed' | 'signal'>;
export type ResearchContext = {
  guard: Guard;
  scope: ResearchScope;
  evidence: ResearchEvidence;
};

export const researchUnavailable = 'Tớ chưa thực hiện được yêu cầu này.';

export function scopeForResearch(scope: ResearchScope, execution?: ResearchExecution): ResearchScope {
  return execution ? {
    ...scope,
    signal: execution.signal,
    isAllowed: () => scope.isAllowed() && execution.isAllowed() && !execution.signal?.aborted,
  } : scope;
}

export function researchError(failure: ToolFailure) {
  return { status: 'error' as const, ...failure, error: failure.message };
}

export function webFailure(result: { status: string; failure?: ToolFailure }): ToolFailure {
  if (result.status === 'cancelled') return cancelledResearch;
  if (result.status === 'limit') return { code: 'rate_limited', message: researchUnavailable };
  return result.failure ?? { code: 'unavailable', message: researchUnavailable };
}

export async function screenResearch(value: unknown, { guard, scope }: ResearchContext): Promise<ToolFailure | undefined> {
  if (!scope.isAllowed()) return cancelledResearch;
  const screened = await guard.screen(JSON.stringify(value), 'tool result', scope);
  if (!scope.isAllowed() || screened === 'cancelled') return cancelledResearch;
  if (screened === 'safe') return;
  return { code: screened === 'blocked' ? 'blocked' : 'unavailable', message: researchUnavailable };
}
