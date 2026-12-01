import type { ResearchEvidence } from '../discord/research-evidence.js';
import type { Guard } from '../llm/guard.js';
import type { RouterTools } from '../providers/9router/tools.js';

export type ResearchScope = Parameters<RouterTools['search']>[1];
export type ResearchContext = {
  guard: Guard;
  scope: ResearchScope;
  evidence: ResearchEvidence;
};

export const researchUnavailable = 'Tớ chưa thực hiện được yêu cầu này.';
