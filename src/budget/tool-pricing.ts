import { picosPerUsd } from './pricing.js';

export const imageModel = 'gemini/gemini-2.5-flash-image';
export type WebToolKind = 'search' | 'fetch';
export type ToolKind = WebToolKind | 'image';
export type WebRouteKind = 'auto' | 'combo';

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

export function toolReservationPicos(kind: ToolKind, model: string, fallbackPicos?: number, routeKind?: WebRouteKind) {
  const rate = toolRate(kind, model);
  if (kind === 'image' || (routeKind !== 'combo' && rate !== undefined)) return rate;
  if (fallbackPicos === undefined) return Math.max(...Object.values(toolRates[kind]));
  if (Number.isSafeInteger(fallbackPicos) && fallbackPicos > 0) return fallbackPicos;
}

export function estimateImagePicos(images: number) {
  const imageTokens = 1_290 * images;
  return imageInputPicos + imageTokens * 30_000_000 +
    Math.max(0, imageTokenLimit - imageTokens) * 2_500_000;
}
