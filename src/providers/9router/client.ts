import OpenAI from 'openai';

export function createRouterClient({ baseURL, apiKey }: { baseURL: string; apiKey: string }) {
  return new OpenAI({
    baseURL,
    apiKey,
    defaultHeaders: { 'X-9Router-Token-Saver': 'off' },
    timeout: 20_000,
    maxRetries: 0,
  });
}
