import type { UsageLedger } from '../../budget/ledger.js';
import { toolRate } from '../../budget/tool-pricing.js';
import { createRouterImageEndpoint } from './images.js';
import { createRouterToolRequest } from './tool-request.js';
import { createRouterWebEndpoints } from './web.js';

export type { GeneratedImage } from './images.js';
export { publicWebUrl } from './web.js';
export type { WebSource } from './web.js';

type ToolConfig = { searchModel?: string; fetchModel?: string; imageModel?: string };

export function createRouterTools(config: ToolConfig & { baseURL: string; apiKey: string }, ledger: UsageLedger, send = fetch) {
  const request = createRouterToolRequest(config, ledger, send);
  return {
    canSearch: Boolean(config.searchModel),
    canFetch: Boolean(config.fetchModel),
    canGenerate: !!config.imageModel && toolRate('image', config.imageModel) !== undefined,
    ...createRouterWebEndpoints(config, request),
    generate: createRouterImageEndpoint(config, request),
  };
}

export type RouterTools = ReturnType<typeof createRouterTools>;
