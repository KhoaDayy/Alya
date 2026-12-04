// A skill may describe a machine-readable output contract. That contract is working structure: users get chat text.

type JsonRecord = Record<string, unknown>;

/** Fields that usually hold the answer, in priority order. */
const answerKeys = [
  'translated_text', 'translation', 'answer', 'reply', 'response', 'summary', 'text', 'content', 'message', 'output', 'result',
] as const;
/** Bookkeeping fields that never belong in a chat reply. */
const metaKeys = new Set([
  'status', 'action', 'meta', 'metadata', 'debug', 'version', 'id', 'type', 'ok', 'success', 'code', 'model', 'usage',
  'timestamp', 'request_id', 'took_ms', 'latency_ms', 'source_lang', 'target_lang', 'source_language', 'target_language',
  'detected_lang', 'detected_language', 'lang', 'language', 'format', 'schema',
]);

const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value);

/** True when the user asked to see JSON or raw output, so the reply stays as written. */
export function asksForRawOutput(text: string): boolean {
  return /(?<![\p{L}\p{N}_])(?:json|raw|thô)(?![\p{L}\p{N}_])/iu.test(text);
}

function parseSingleObject(content: string): JsonRecord | undefined {
  let body = content.trim();
  const fenced = /^```[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/iu.exec(body);
  if (fenced?.[1] !== undefined) body = fenced[1].trim();
  if (!body.startsWith('{') || !body.endsWith('}')) return;
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function findAnswer(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!isRecord(value) || depth > 4) return;
  for (const key of answerKeys) {
    const found = Object.hasOwn(value, key) ? findAnswer(value[key], depth + 1) : undefined;
    if (found) return found;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (metaKeys.has(key) || !isRecord(nested)) continue;
    const found = findAnswer(nested, depth + 1);
    if (found) return found;
  }
}

const label = (key: string) => key.replace(/[_-]+/g, ' ').trim();
const scalar = (value: unknown) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

function renderLines(value: JsonRecord, indent = ''): string[] {
  return Object.entries(value).flatMap(([key, item]) => {
    if (metaKeys.has(key) || item === null || item === undefined || item === '') return [];
    if (scalar(item)) return [`${indent}- ${label(key)}: ${String(item)}`];
    if (Array.isArray(item)) {
      const rows = item.flatMap(entry => scalar(entry) ? [`${indent}  - ${String(entry)}`]
        : isRecord(entry) ? renderLines(entry, `${indent}  `) : []);
      return rows.length ? [`${indent}- ${label(key)}:`, ...rows] : [];
    }
    if (isRecord(item)) {
      const rows = renderLines(item, `${indent}  `);
      return rows.length ? [`${indent}- ${label(key)}:`, ...rows] : [];
    }
    return [];
  });
}

/** Re-render a reply that is one JSON object as chat text. Any other reply is returned unchanged. */
export function renderStructuredReply(content: string): string {
  const object = parseSingleObject(content);
  if (!object) return content;
  const answer = findAnswer(object);
  if (answer) return answer;
  const lines = renderLines(object);
  return lines.length ? lines.join('\n') : content;
}
