import type { ToolResult, ToolResultFormatter } from './contracts.js';

const truncationMarker = '{"truncated":true}';

/** Bytes to reserve per pending call for a compact result with status and error metadata. */
export const TOOL_RESULT_RESERVE_BYTES = Buffer.byteLength(JSON.stringify({
  status: 'error', code: 'execution_failed', retryable: false, truncated: true,
}));

const previewFields = new Set([
  'altText', 'body', 'caption', 'content', 'data', 'description', 'instruction', 'markdown', 'message', 'snippet', 'text',
]);
const inlineImage = /data:image\/[\w.+-]+(?:;[^,\s"'()<>]*)?,[^\s"'()<>]*/gi;
const imageFields = new Set(['base64', 'b64_json', 'buffer']);

function serializeForModel(result: ToolResult, toolName: string) {
  let omittedImage = false;
  const content = JSON.stringify(result, (key, value) => {
    // Buffer.toJSON runs before the replacer. Also handle buffers already serialized by adapters.
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer ||
        (value?.type === 'Buffer' && Array.isArray(value.data)) ||
        (toolName === 'image_generate' && imageFields.has(key))) {
      omittedImage = true;
      return undefined;
    }
    if (typeof value === 'string') {
      const screened = value.replace(inlineImage, '[image omitted]');
      if (screened !== value) omittedImage = true;
      return screened;
    }
    return value;
  });
  return { content, omittedImage };
}

function preview(text: string, length: number): string {
  if (text.length <= length) return text;
  const last = text.charCodeAt(length - 1);
  const next = text.charCodeAt(length);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, length - Number(splitsPair));
}

function project(result: object, textLength: number, rowCount: number, issueCount = Infinity): string {
  return JSON.stringify(result, (key, value) => {
    if (typeof value === 'string' && previewFields.has(key)) return preview(value, textLength);
    if (Array.isArray(value)) return value.slice(0, key === 'issues' ? issueCount : rowCount);
    if (Array.isArray(value?.schedules) && value.schedules.length > rowCount && 'next_after_id' in value) {
      // The cursor must permit resuming after the last schedule actually shown to the model.
      return { ...value, next_after_id: rowCount > 0 ? value.schedules[rowCount - 1]?.id : undefined };
    }
    return value;
  });
}

function largestFit(limit: number, render: (count: number) => string) {
  let low = 0;
  let high = limit;
  let best: { count: number; content: string } | undefined;
  while (low <= high) {
    const count = low + Math.floor((high - low) / 2);
    const content = render(count);
    if (Buffer.byteLength(content) <= limit) {
      best = { count, content };
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  return best;
}

function statusMetadata(result: ToolResult) {
  if (result.status === 'error') {
    return { status: result.status, code: result.code, retryable: result.retryable, truncated: true };
  }
  return { status: result.status, truncated: true };
}

function fallback(result: ToolResult, limit: number): string {
  const status = { status: result.status, truncated: true };
  const candidates = result.status === 'error'
    ? [JSON.stringify(statusMetadata(result)), JSON.stringify({ ...status, code: result.code })]
    : [];
  return [...candidates, JSON.stringify(status), truncationMarker, '{}', '0']
    .find(content => Buffer.byteLength(content) <= limit)!;
}

function compact(result: ToolResult, limit: number): string {
  const marked = { ...result, truncated: true };
  let rows = Infinity;
  if (Buffer.byteLength(project(marked, 0, rows)) > limit) {
    // Keep metadata and adapter ranking first. Allocate the remaining space to text below.
    const fittingRows = largestFit(limit, count => project(marked, 0, count));
    if (!fittingRows) {
      if (result.status === 'partial') {
        const issuesOnly = { ...statusMetadata(result), issues: result.issues };
        const fittingIssues = largestFit(limit, count => project(issuesOnly, 0, 0, count));
        if (fittingIssues) {
          return largestFit(limit, length => project(issuesOnly, length, 0, fittingIssues.count))!.content;
        }
      }
      return fallback(result, limit);
    }
    rows = fittingRows.count;
  }
  return largestFit(limit, length => project(marked, length, rows))!.content;
}

/** The caller attaches the call ID and subtracts bytes from the turn budget. One byte is required for JSON. */
export const formatToolResult: ToolResultFormatter = ({ toolName, result, resultLimitBytes, remainingTurnBytes }) => {
  const limit = Math.min(resultLimitBytes, remainingTurnBytes, Number.MAX_SAFE_INTEGER);
  if (!(limit >= 1)) throw new RangeError('A tool result requires at least one byte for JSON.');

  let content: string;
  let omittedImage: boolean;
  try {
    ({ content, omittedImage } = serializeForModel(result, toolName));
  } catch {
    content = fallback(result, limit);
    return { content, bytes: Buffer.byteLength(content), truncated: true };
  }

  const bytes = Buffer.byteLength(content);
  if (!omittedImage && bytes <= limit) return { content, bytes, truncated: false };

  const sanitized: ToolResult = JSON.parse(content);
  // Include the marker before measuring, including for results with image data removed.
  const marked = JSON.stringify({ ...sanitized, truncated: true });
  content = Buffer.byteLength(marked) <= limit ? marked : compact(sanitized, Math.floor(limit));
  return { content, bytes: Buffer.byteLength(content), truncated: true };
};
