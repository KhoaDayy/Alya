import type { CompletionUsage } from 'openai/resources/completions';

export const picosPerUsd = 1_000_000_000_000;
export const internalChatOutputTokens = 512;
export const deepInfraChatRoute = 'deepinfra/tencent/Hy4-flash';
export const geminiVisionRoute = 'gemini/gemini-2.5-flash';
export const bgeEmbeddingRoute = 'deepinfra/BAAI/bge-m3';
export const jevModel = 'jev-1.14.0';

// TypeSafe charges $0.042 per million input tokens and no output fee.
const jev = {
  responses: [jevModel],
  maxInputTokens: 65_536,
  maxOutputTokens: 0,
  inputPicos: 42_000,
  cachedPicos: 42_000,
  outputPicos: 0,
};

// DeepInfra BGE-M3, USD per million input tokens: $0.01.
const bge = {
  responses: ['baai/bge-m3', bgeEmbeddingRoute.toLowerCase()],
  maxInputTokens: 8192,
  maxOutputTokens: 0,
  inputPicos: 10_000,
  cachedPicos: 10_000,
  outputPicos: 0,
};

// DeepInfra Hy4-flash, USD per million tokens: $0.07 input, $0.003 cached, $0.281 output.
const hy4 = {
  responses: ['tencent/hy4-flash', deepInfraChatRoute.toLowerCase()],
  maxInputTokens: 1_048_576,
  // DeepInfra endpoint metadata: https://openrouter.ai/api/v1/models/tencent/hy4-flash/endpoints
  maxOutputTokens: 131_072,
  inputPicos: 70_000,
  cachedPicos: 3_000,
  outputPicos: 281_000,
};

// Standard Gemini image/text rates. The 2.5 Flash route transitions to 3.5 Flash-Lite at the same rates.
const geminiFlash = {
  responses: ['gemini-2.5-flash', geminiVisionRoute, 'gemini-3.5-flash-lite', 'gemini/gemini-3.5-flash-lite'],
  maxInputTokens: 1_048_576,
  // https://ai.google.dev/gemini-api/docs/models/gemini-2.5-flash
  maxOutputTokens: 65_536,
  inputPicos: 300_000,
  cachedPicos: 30_000,
  outputPicos: 2_500_000,
};

export function rateForRoute(route: string) {
  if (route === deepInfraChatRoute) return hy4;
  if (route === geminiVisionRoute) return geminiFlash;
  if (route === bgeEmbeddingRoute) return bge;
  if (route === jevModel) return jev;
}

// Reserve the full documented input window at uncached pricing before dispatch.
export function reserveAtRate(rate: typeof hy4, outputTokens = rate.maxOutputTokens): number {
  return rate.maxInputTokens * rate.inputPicos + outputTokens * rate.outputPicos;
}

export const reservationPicos = reserveAtRate(hy4);

export function chatTokens(usage: CompletionUsage | undefined) {
  if (!usage) return null;
  const input = usage.prompt_tokens;
  const output = usage.completion_tokens;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  if (
    !Number.isSafeInteger(input) || input < 0 ||
    !Number.isSafeInteger(output) || output < 0 ||
    !Number.isSafeInteger(cached) || cached < 0 || cached > input
  ) {
    return null;
  }
  return { input, cached, output };
}

export function priceChatUsage(usage: CompletionUsage | undefined, rate: typeof hy4) {
  const tokens = chatTokens(usage);
  if (!tokens) return null;
  const { input, cached, output } = tokens;
  if (input > rate.maxInputTokens || output > rate.maxOutputTokens) return 'unpriced';
  return {
    input,
    cached,
    output,
    cost: (input - cached) * rate.inputPicos + cached * rate.cachedPicos + output * rate.outputPicos,
  };
}
