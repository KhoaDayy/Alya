import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createResearchEvidence } from '../dist/discord/research-evidence.js';
import { formatToolResult, TOOL_RESULT_RESERVE_BYTES } from '../dist/tools/result-budget.js';

const byteLength = value => Buffer.byteLength(JSON.stringify(value));

function format(toolName, result, resultLimitBytes, remainingTurnBytes = resultLimitBytes) {
  const formatted = formatToolResult({ toolName, result, resultLimitBytes, remainingTurnBytes });
  assert.equal(formatted.bytes, Buffer.byteLength(formatted.content));
  assert.ok(formatted.bytes <= Math.min(resultLimitBytes, remainingTurnBytes));
  return { ...formatted, payload: JSON.parse(formatted.content) };
}

test('a result that fits is unchanged and measured as serialized UTF-8', () => {
  const result = { status: 'ok', data: { content: 'Tiếng Việt 🌦️\n"trích dẫn"\\', date: '2026-12-02' } };
  const serialized = JSON.stringify(result);
  assert.ok(Buffer.byteLength(serialized) > serialized.length);
  const formatted = format('skill_view', result, byteLength(result), byteLength(result) + 50);
  assert.equal(formatted.content, serialized);
  assert.equal(formatted.truncated, false);
});

test('long Markdown keeps valid Unicode previews and the original citation IDs', () => {
  const evidence = createResearchEvidence();
  evidence.markAttempted();
  const markdown = '# Tiêu đề\n\n🚀 "Dữ kiện"\\\t\n'.repeat(10_000);
  const pages = ['first', 'second'].map((slug, index) => evidence.add({
    content: markdown,
    publishedAt: `2026-12-0${index + 1}`,
    url: `https://example.com/${slug}`,
    title: slug,
  }));
  const formatted = format('web_extract', { status: 'ok', data: { pages } }, 630, 1_024);
  assert.equal(formatted.truncated, true);
  assert.equal(formatted.payload.truncated, true);
  assert.equal(formatted.payload.status, 'ok');
  assert.equal(formatted.payload.data.pages.length, 2);
  for (const [index, page] of formatted.payload.data.pages.entries()) {
    const { content, ...metadata } = pages[index];
    const { content: excerpt, ...retained } = page;
    assert.deepEqual(retained, metadata);
    assert.ok(excerpt.length > 0 && excerpt.length < content.length);
    assert.ok(content.startsWith(excerpt));
    assert.ok(excerpt.isWellFormed());
  }
  assert.match(evidence.renderAnswer(`[${formatted.payload.data.pages[1].source_id}]`), /https:\/\/example\.com\/second/);
  assert.equal(pages[0].content, markdown);
});

test('a preview never splits a surrogate pair at the byte boundary', () => {
  const result = { status: 'ok', data: { content: '🚀'.repeat(300) } };
  const metadataBytes = byteLength({ ...result, data: { content: '' }, truncated: true });
  assert.equal(format('web_extract', result, metadataBytes + 3).payload.data.content, '');
  assert.equal(format('web_extract', result, metadataBytes + 4).payload.data.content, '🚀');
});

test('sequential results share the turn budget while every tool call keeps a response', () => {
  const turnLimit = 700;
  const callIds = ['first', 'second', 'third', 'fourth'];
  const transcript = [];
  let remaining = turnLimit;
  for (const [index, id] of callIds.entries()) {
    const reserve = TOOL_RESULT_RESERVE_BYTES * (callIds.length - index - 1);
    const result = { status: 'ok', data: { content: '🌦️'.repeat(500) } };
    const { content, bytes, truncated } = format('skill_view', result, 500, remaining - reserve);
    assert.ok(truncated);
    transcript.push({ role: 'tool', tool_call_id: id, content });
    remaining -= bytes;
  }
  assert.deepEqual(transcript.map(message => message.tool_call_id), callIds);
  assert.equal(transcript.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0), turnLimit - remaining);
  assert.ok(remaining >= 0 && remaining < TOOL_RESULT_RESERVE_BYTES);
  assert.ok(transcript.every(message => JSON.parse(message.content).status === 'ok'));
});

test('partial results retain successful sources and structured failures', () => {
  const issues = [
    { code: 'timeout', message: 'Page timed out.', retryable: true },
    { code: 'unavailable', message: 'Source unavailable.', retryable: false },
  ];
  const data = { pages: [{ source_id: 'S9', url: 'https://example.com/paper', content: 'Study findings. '.repeat(500) }] };
  const formatted = format('web_extract', { status: 'partial', data, issues }, 1_000, 470);
  assert.equal(formatted.payload.status, 'partial');
  assert.deepEqual(formatted.payload.issues, issues);
  assert.equal(formatted.payload.data.pages[0].source_id, 'S9');
  assert.equal(formatted.payload.data.pages[0].url, data.pages[0].url);
  assert.ok(formatted.payload.truncated);
});

test('a shortened schedule page resumes after the last visible schedule', () => {
  const schedules = [1, 2, 3].map(id => ({
    id, channel_id: '12345678901234567', cron: '0 12 * * *', next: '2026-12-02', instruction: 'Read news. '.repeat(100),
  }));
  const data = { schedules, next_after_id: null };
  const formatted = format('heartbeat_manage', { status: 'ok', data }, 195);
  assert.equal(formatted.payload.truncated, true);
  assert.deepEqual(formatted.payload.data.schedules.map(schedule => schedule.id), [1]);
  assert.equal(formatted.payload.data.schedules[0].next, schedules[0].next);
  assert.equal(formatted.payload.data.next_after_id, schedules[0].id);
});

test('binary and inline images are omitted even when the result would fit', () => {
  const secret = 'aW1hZ2UgYnl0ZXM=';
  const data = {
    generated: true, filename: 'forecast.png', buffer: Buffer.from('image bytes'),
    nested: { typed: new Uint8Array([254, 255]), serialized: Buffer.from('bytes').toJSON() },
    base64: secret, b64_json: secret,
    description: `![chart](data:image/png;base64,${secret})`,
  };
  const formatted = format('image_generate', { status: 'ok', data }, 1_024);
  assert.equal(formatted.payload.status, 'ok');
  assert.equal(formatted.payload.data.generated, true);
  assert.equal(formatted.payload.data.filename, data.filename);
  assert.deepEqual(formatted.payload.data.nested, {});
  assert.equal(formatted.truncated, true);
  assert.equal(formatted.payload.truncated, true);
  assert.doesNotMatch(formatted.content, /data:image|buffer|base64|b64_json|aW1hZ2UgYnl0ZXM/);
});

test('exhausted payload space falls back to the most detailed JSON that fits', () => {
  const result = { status: 'error', code: 'execution_failed', retryable: false, message: 'Failure. '.repeat(500) };
  assert.deepEqual(format('web_extract', result, TOOL_RESULT_RESERVE_BYTES).payload, {
    status: 'error', code: 'execution_failed', retryable: false, truncated: true,
  });
  const compactError = { status: 'error', code: 'execution_failed', truncated: true };
  assert.deepEqual(format('web_extract', result, byteLength(compactError)).payload, compactError);
  assert.deepEqual(format('web_extract', result, 18).payload, { truncated: true });
  assert.deepEqual(format('web_extract', result, 2).payload, {});
  assert.equal(format('web_extract', result, 1).payload, 0);
  assert.throws(() => format('web_extract', result, 0), RangeError);
});

test('no original tool payload is logged when formatting or when serialization fails', t => {
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
  const spies = methods.map(method => t.mock.method(console, method, () => {}));
  const data = { content: 'private content'.repeat(500) };
  assert.ok(format('search_history', { status: 'ok', data }, 100).truncated);
  data.circular = data;
  assert.deepEqual(format('search_history', { status: 'ok', data }, 100).payload, { status: 'ok', truncated: true });
  assert.ok(spies.every(spy => spy.mock.callCount() === 0));
});
