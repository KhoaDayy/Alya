import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const defaultPath = new URL('../../harness/chat-guidance.json', import.meta.url);
const maxBundleBytes = 64 * 1024;
const text = z.string().min(1).max(1_000).refine(value => value.trim().length > 0);
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  sections: z.strictObject({
    answerCurrentMessage: text,
    readHistory: text,
    handleFollowUp: text,
    resolveReplyChoice: text,
    formatReply: text,
    useCalendar: text,
    searchHistory: text,
    searchWeb: text,
    skipWebForSmallTalk: text,
    extractWeb: text,
    clarify: text,
  }).readonly(),
  toolDescriptions: z.strictObject({
    get_calendar_date: text,
    get_local_time: text,
    search_history: text,
    search_recent_messages: text,
    web_search: text,
    web_extract: text,
    weather_forecast: text,
    clarify: text,
  }).readonly(),
}).readonly().brand<'ChatGuidance'>();

export type ChatGuidance = z.infer<typeof schema>;

export function parseChatGuidance(value: unknown, expectedDigest?: string) {
  const guidance = schema.parse(value);
  // Zod emits strict objects in schema order. Hash the validated text without file formatting.
  const digest = createHash('sha256').update(JSON.stringify(guidance)).digest('hex');
  if (expectedDigest !== undefined && expectedDigest !== digest) throw new Error('Chat guidance digest mismatch');
  return { guidance, digest };
}

export function loadChatGuidance(path: string | URL = defaultPath, expectedDigest?: string) {
  const bytes = readFileSync(path);
  if (bytes.length > maxBundleBytes) throw new Error('Chat guidance file exceeds 64 KiB');
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error('Invalid chat guidance JSON', { cause: error });
  }
  return parseChatGuidance(value, expectedDigest);
}
