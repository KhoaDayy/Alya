import type { Guard } from '../llm/guard.js';
import { publicWebUrl } from '../providers/9router/tools.js';
import type { GeneratedImage, RouterTools } from '../providers/9router/tools.js';
import { defineClarifyTool } from '../tools/clarify.js';
import type { ChatTool } from '../tools/definition.js';
import { defineImageGenerateTool } from '../tools/image-generate.js';
import type { ResearchScope } from '../tools/research-context.js';
import { defineWeatherForecastTool } from '../tools/weather-forecast.js';
import { defineWebExtractTool } from '../tools/web-extract.js';
import { defineWebSearchTool } from '../tools/web-search.js';
import type { createVision } from '../vision/vision.js';
import { createResearchEvidence, webUrlToken } from './research-evidence.js';

export function createResearchTools(
  router: RouterTools,
  guard: Guard,
  vision: ReturnType<typeof createVision>,
  scope: ResearchScope,
  text: string,
  route: { needsWeb: boolean; wantsImage: boolean; uncertain: boolean; canSearchHistory: boolean },
  onBlocked: () => void,
  replyText?: string,
) {
  const urlSources = replyText ? [text, replyText] : [text];
  const inputUrls = new Set(urlSources.flatMap(source => source.match(new RegExp(webUrlToken, 'gi')) ?? [])
    .flatMap(value => publicWebUrl(value.replace(/[.,;!?]+$/, '')) ?? []));
  const imageRequested = route.wantsImage || (route.uncertain && /vẽ|tạo (?:một )?ảnh|generate (?:an )?image|draw/iu.test(text));
  const candidates: ChatTool[] = [];
  const evidence = createResearchEvidence();
  const context = { guard, scope, evidence };
  let image: GeneratedImage | undefined;
  let question: string | undefined;
  let options: readonly string[] | undefined;
  const clarify = (value: string, choices?: readonly string[]) => { question = value; options = choices; };

  if (route.needsWeb || route.uncertain) candidates.push(defineWeatherForecastTool(context, clarify));
  candidates.push(defineWebSearchTool(router, context), defineWebExtractTool(router, context, inputUrls));
  if (imageRequested) {
    candidates.push(defineImageGenerateTool({ router, guard, vision, scope, onBlocked, save: value => { image = value; } }));
  }
  if (candidates.some(tool => tool.metadata.availability.status === 'available') || route.canSearchHistory) {
    candidates.push(defineClarifyTool(clarify));
  }

  return {
    candidates,
    image: () => image,
    question: () => question,
    /** Options of the clarify question, when the model gave any. */
    clarifyOptions: () => question === undefined ? undefined : options,
    citations: evidence.citations,
    sourcesById: evidence.sourcesById,
    failedLinkReply: evidence.failedLinkReply,
    renderAnswer: (content: string) => question ? content : evidence.renderAnswer(content),
  };
}
