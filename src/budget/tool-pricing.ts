import { picosPerUsd } from './pricing.js';

export const searchModels = ['brave', 'exa'] as const;
export const fetchModel = 'exa';
export const imageModel = 'cf/@cf/black-forest-labs/flux-2-klein-9b';
export type ToolKind = 'search' | 'fetch' | 'image';

const unit = (usd: number) => Math.round(usd * picosPerUsd);

// One text-to-image output at 1024x1024 costs $0.015 for the first megapixel.
// https://developers.cloudflare.com/workers-ai/platform/pricing/#image-model-pricing
export const imageSize = 1024;

export const toolRates = {
  search: { brave: unit(0.005), exa: unit(0.007) },
  fetch: { exa: unit(0.001) },
  image: { [imageModel]: unit(0.015) },
} satisfies Record<ToolKind, Record<string, number>>;

export function toolRate(kind: ToolKind, model: string) {
  const rates: Readonly<Record<string, number>> = toolRates[kind];
  return Object.hasOwn(rates, model) ? rates[model] : undefined;
}
