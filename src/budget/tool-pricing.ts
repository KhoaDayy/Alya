import { picosPerUsd } from './pricing.js';

export const searchModels = ['brave', 'exa'] as const;
export const fetchModel = 'exa';
export const imageModel = 'gemini/gemini-2.5-flash-image';
export type ToolKind = 'search' | 'fetch' | 'image';

const unit = (usd: number) => Math.round(usd * picosPerUsd);
// Gemini 2.5 Flash Image has a 64K input and 32K output bound. Worst case reserves every
// output token at the image rate. 9router's Gemini image response omits token usage.
const imageTokenLimit = 32_768;
const imageInputPicos = 65_536 * 300_000;
const imageOutputPicos = imageTokenLimit * 30_000_000;

export const toolRates = {
  search: { brave: unit(0.005), exa: unit(0.007) },
  fetch: { exa: unit(0.001) },
  image: { [imageModel]: imageInputPicos + imageOutputPicos },
} satisfies Record<ToolKind, Record<string, number>>;

export function toolRate(kind: ToolKind, model: string) {
  const rates: Readonly<Record<string, number>> = toolRates[kind];
  return Object.hasOwn(rates, model) ? rates[model] : undefined;
}

export function estimateImagePicos(images: number) {
  const imageTokens = 1_290 * images;
  return imageInputPicos + imageTokens * 30_000_000 +
    Math.max(0, imageTokenLimit - imageTokens) * 2_500_000;
}
