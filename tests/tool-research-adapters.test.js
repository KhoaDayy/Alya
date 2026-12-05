import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageFlags } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { picosPerUsd } from '../dist/budget/pricing.js';
import { openDatabase } from '../dist/db/database.js';
import { createResearchEvidence, stripUnresolvedCitations } from '../dist/discord/research-evidence.js';
import { createResearchTools } from '../dist/discord/research-tools.js';
import { buildDiscordReply } from '../dist/discord/reply-presentation.js';
import { presentSources } from '../dist/discord/research-evidence.js';
import { createRouterTools } from '../dist/providers/9router/tools.js';
import { lookupWeather } from '../dist/providers/weather.js';
import { createToolRegistry } from '../dist/tools/registry.js';

const config = { baseURL: 'http://127.0.0.1:20128/v1', apiKey: 'test-key', searchModel: 'brave', fetchModel: 'exa' };
const turn = { guildId: 'guild', userId: 'author', isAllowed: () => true };
const route = { needsWeb: true, wantsImage: false, uncertain: false, canSearchHistory: false };
const guard = { screen: async () => 'safe' };

test('citation rendering preserves literals and complete links while resolving bare markers', () => {
  const source = { url: 'https://example.com/manual', title: 'Manual' };
  const verified = '[Manual](https://example.com/manual)';
  const cases = [
    ['no source', 'Chưa xác minh [S1].', 'Chưa xác minh.', undefined],
    ['valid and out of range', 'Đã xác minh [S1]. Chưa rõ [S3].', 'Đã xác minh. Chưa rõ.',
      `Đã xác minh ${verified}. Chưa rõ.`],
    ['inline code', '`const token = [S1]` [S1].', '`const token = [S1]`.',
      `\`const token = [S1]\` ${verified}.`],
    ['fenced code', '```js\nconst token = [S1]\n```\n\nNguồn [S1].',
      '```js\nconst token = [S1]\n```\n\nNguồn.',
      `\`\`\`js\nconst token = [S1]\n\`\`\`\n\nNguồn ${verified}.`],
    ['quoted text', 'Gõ "[S1]", ‘[S3]’ hoặc “[S1]” [S1].', 'Gõ "[S1]", ‘[S3]’ hoặc “[S1]”.',
      `Gõ "[S1]", ‘[S3]’ hoặc “[S1]” ${verified}.`],
    ['block quote', '> Trích [S1]\n\nNguồn [S1].', '> Trích [S1]\n\nNguồn.',
      `> Trích [S1]\n\nNguồn ${verified}.`],
    ['link label', '[S1](https://example.com/manual) [S3].', '[S1](https://example.com/manual).',
      '[S1](https://example.com/manual).'],
  ];
  for (const [name, input, plain, researched] of cases) {
    assert.equal(stripUnresolvedCitations(input), plain, `${name} in plain or summary text`);
    if (researched !== undefined) {
      const evidence = createResearchEvidence();
      evidence.markAttempted();
      evidence.add(source);
      assert.equal(stripUnresolvedCitations(evidence.renderAnswer(input)), researched, `${name} with evidence`);
    }
  }
});

function setup(t, send, text = '', screening = guard, scope = turn) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const router = createRouterTools(config, ledger, send);
  const research = createResearchTools(router, screening, { enabled: false }, scope, text, route, () => {});
  const registry = createToolRegistry('discord', research.candidates);
  const run = async (name, args) => JSON.parse(await registry.get(name).execute(JSON.stringify(args)));
  return { ledger, research, run };
}

for (const [name, respond, code, message, shouldKeepReservation] of [
  ['401', () => new Response('SECRET', { status: 401 }), 'denied', /từ chối quyền/, false],
  ['429', () => new Response('SECRET', { status: 429 }), 'rate_limited', /tạm giới hạn/, false],
  ['503', () => new Response('SECRET', { status: 503 }), 'unavailable', /lỗi máy chủ/, true],
  ['timeout', () => { throw new DOMException('SECRET', 'TimeoutError'); }, 'timeout', /thời gian chờ/, true],
  ['invalid JSON', () => new Response('SECRET'), 'unavailable', /đủ dữ liệu/, true],
  ['missing fields', () => Response.json({ provider: 'brave-search' }), 'unavailable', /đủ dữ liệu/, false],
]) {
  test(`web search classifies ${name} without exposing the provider body or retrying`, async t => {
    const send = t.mock.fn(async () => respond());
    const { run, research, ledger } = setup(t, send);
    const result = await run('web_search', { query: 'tin công khai' });
    assert.equal(result.status, 'error');
    assert.equal(result.code, code);
    assert.match(result.message, message);
    assert.doesNotMatch(JSON.stringify(result), /SECRET|retryable/);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(ledger.summary().reserved > 0, shouldKeepReservation);
    assert.equal(research.renderAnswer('Thông tin tự suy diễn [S1].'), 'Tớ chưa lấy được nguồn để xác minh câu này.');
  });
}

test('web_search keeps valid screened hits and excludes blocked and malformed rows', async t => {
  const { run, research, ledger } = setup(t, async () => Response.json({
    provider: 'brave-search', usage: { search_cost_usd: 0.005 },
    results: [
      { url: 'https://example.org/public#fragment', title: 'Nguồn an toàn' },
      { url: 'https://example.org/public', title: 'Bản trùng' },
      { url: 'https://private.local/a', title: 'URL không hợp lệ' },
      { url: 'https://example.org/blocked', snippet: 'BLOCKED_TEXT' },
      { url: 'https://example.com/', title: 'Nguồn thứ hai' },
    ],
  }), '', { screen: async body => body.includes('BLOCKED_TEXT') ? 'blocked' : 'safe' });
  const result = await run('web_search', { query: 'tin công khai' });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.data.results.map(({ url, source_id }) => [url, source_id]), [
    ['https://example.org/public', 'S1'], ['https://example.com/', 'S2'],
  ]);
  assert.deepEqual(result.issues.map(issue => issue.code), ['unavailable', 'blocked']);
  assert.doesNotMatch(JSON.stringify(result), /BLOCKED_TEXT|private\.local/);
  assert.equal((await run('web_extract', { urls: ['https://example.org/blocked'] })).code, 'denied');
  assert.match(research.renderAnswer('Xem [S2].'), /Nguồn thứ hai/);
  assert.equal(ledger.summary().spent, 0.005 * picosPerUsd);
});

test('web_extract records a failed page and assigns successful source IDs in request order', async t => {
  const urls = ['https://example.org/Article_(city)', 'https://example.net/missing', 'https://example.com/other'];
  let completeFirst;
  const gate = new Promise(resolve => { completeFirst = resolve; });
  const send = t.mock.fn(async (_endpoint, request) => {
    const { url } = JSON.parse(request.body);
    if (url === urls[1]) return new Response('PRIVATE_ERROR', { status: 429 });
    if (url === urls[0]) await gate;
    else completeFirst();
    return Response.json({
      provider: 'exa', usage: { fetch_cost_usd: 0.001 }, url,
      title: url === urls[0] ? 'Trang thứ nhất' : 'Trang thứ ba', content: 'Nội dung đã xác minh.',
    });
  });
  const { run, ledger, research } = setup(t, send, `Đọc [bài] (${urls[0]}), ${urls[1]} và ${urls[2]}.`);
  const result = await run('web_extract', { urls });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.data.pages.map(page => [page.url, page.source_id ?? page.code]), [
    [urls[0], 'S1'], [urls[1], 'rate_limited'], [urls[2], 'S2'],
  ]);
  assert.equal(result.data.pages[1].position, 2);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ERROR/);
  assert.equal(ledger.summary().reserved, 0);
  assert.equal(ledger.summary().spent, 0.002 * picosPerUsd);
  const answer = research.renderAnswer(`Xem [bài](${urls[0]}) và ${urls[2]}. [S99] https://unknown.example.com/`);
  const content = presentSources(answer, research.citations());
  assert.deepEqual(buildDiscordReply(content), {
    content: 'Xem (1) và (2).\n\n-# Nguồn: (1) [example.org](https://example.org/Article_%28city%29) · (2) [example.com](https://example.com/other)',
    flags: MessageFlags.SuppressEmbeds,
  });
});

test('web_extract only fetches current-message or same-turn search URLs', async t => {
  const original = 'https://example.org/original';
  const canonical = 'https://example.net/canonical';
  const send = t.mock.fn(async () => Response.json({
    provider: 'exa', url: canonical, title: 'Trang đích', content: 'Nội dung đã xác minh.',
  }));
  const { run, research } = setup(t, send, original);
  const first = await run('web_extract', { urls: [original, `${original}#section`] });
  assert.equal(first.data.pages[0].source_id, 'S1');
  const second = await run('web_extract', { urls: [canonical, 'https://127.0.0.1/', 'https://unknown.example.org/'] });
  assert.equal(second.status, 'error');
  assert.deepEqual(second.pages.map(page => [page.position, page.code]), [[1, 'denied'], [2, 'denied'], [3, 'denied']]);
  assert.doesNotMatch(JSON.stringify(second), /127\.0\.0\.1|unknown\.example/);
  assert.equal(send.mock.callCount(), 1);
  assert.match(research.renderAnswer('Nguồn [S1].'), /https:\/\/example\.net\/canonical/);
  const fresh = setup(t, send);
  assert.equal((await fresh.run('web_extract', { urls: [original] })).code, 'denied');
  assert.equal(send.mock.callCount(), 1);
});

test('cancelled web requests leave unresolved reservations and do not add evidence', async t => {
  const controller = new AbortController();
  const { run, ledger, research } = setup(t, async (_url, { signal }) => {
    controller.abort();
    assert.equal(signal.aborted, true);
    signal.throwIfAborted();
  }, '', guard, { ...turn, signal: controller.signal });
  assert.equal((await run('web_search', { query: 'tin công khai' })).code, 'cancelled');
  assert.ok(ledger.summary().reserved > 0);
  assert.deepEqual(research.citations(), []);
});

const newYork = { name: 'New York', country: 'Hoa Kỳ', latitude: 40.71, longitude: -74, timezone: 'America/New_York' };

test('Open-Meteo fallback retains local date, units, and distinct precipitation with missing days', async t => {
  const send = t.mock.fn(async url => {
    if (url.hostname === 'wttr.in') return new Response('unavailable', { status: 503 });
    if (url.hostname === 'geocoding-api.open-meteo.com') return Response.json({ results: [newYork] });
    assert.equal(url.searchParams.get('timezone'), 'auto');
    assert.equal(url.searchParams.get('temperature_unit'), 'celsius');
    assert.equal(url.searchParams.get('wind_speed_unit'), 'kmh');
    return Response.json({
      timezone: 'America/New_York',
      current: { time: '2026-12-01T23:00', temperature_2m: 4, relative_humidity_2m: 71, wind_speed_10m: 6, weather_code: 3 },
      daily: {
        time: ['2026-12-01', '2026-12-02'],
        temperature_2m_min: [2, 3], temperature_2m_max: [8], precipitation_probability_max: [0, null],
      },
    });
  });
  const result = await lookupWeather('New York', send);
  assert.equal(send.mock.callCount(), 3);
  assert.equal(result.status, 'partial');
  assert.equal(result.data.localDate, '2026-12-01');
  assert.equal(result.data.current.localTime, '2026-12-01T23:00');
  assert.equal(result.data.timezone, 'America/New_York');
  assert.equal(result.data.source.title, 'Open-Meteo');
  assert.equal(result.data.location, 'New York, Hoa Kỳ');
  assert.deepEqual(result.data.units, { temperature: '°C', humidity: '%', windSpeed: 'km/h', probability: '%' });
  assert.deepEqual(result.data.days, [
    { date: '2026-12-01', lowC: 2, highC: 8, maxPrecipitationProbabilityPct: 0 },
    { date: '2026-12-02', lowC: 3, highC: null, maxPrecipitationProbabilityPct: null },
  ]);
});

test('weather asks for clarification even when wttr.in returned one of two matching places', async t => {
  const send = t.mock.method(globalThis, 'fetch', async url => {
    if (url.hostname === 'wttr.in') return Response.json({
      nearest_area: [{ areaName: [{ value: 'Springfield' }], region: [{ value: 'Illinois' }], country: [{ value: 'Hoa Kỳ' }] }],
      current_condition: [{ localObsDateTime: '2026-12-01 11:00 PM', temp_C: '7', humidity: '71', windspeedKmph: '6', weatherDesc: [{ value: 'Cloudy' }] }],
      weather: [{ date: '2026-12-01', mintempC: '4', maxtempC: '10', hourly: [{ chanceofrain: '15' }] }],
    });
    assert.equal(url.hostname, 'geocoding-api.open-meteo.com');
    return Response.json({ results: [
      { name: 'Springfield', country: 'Hoa Kỳ', admin1: 'Illinois', latitude: 39.78, longitude: -89.65 },
      { name: 'Springfield', country: 'Hoa Kỳ', admin1: 'Massachusetts', latitude: 42.10, longitude: -72.59 },
    ] });
  });
  const { run, research } = setup(t, async () => assert.fail('9router should not be called'));
  const result = await run('weather_forecast', { location: 'Springfield' });
  assert.deepEqual(result, { status: 'ok', data: { asked: true } });
  assert.match(research.question(), /địa điểm nào\?\n1\. Springfield, Illinois, Hoa Kỳ\n2\. Springfield, Massachusetts, Hoa Kỳ/);
  assert.equal(research.renderAnswer(research.question()), research.question());
  assert.equal(send.mock.callCount(), 2);
});

test('weather does not start a fallback after the turn is cancelled', async t => {
  const controller = new AbortController();
  const send = t.mock.fn(async (_url, { signal }) => {
    controller.abort();
    assert.equal(signal.aborted, true);
    return new Response('not available', { status: 503 });
  });
  assert.equal((await lookupWeather('New York', send, turn.isAllowed, controller.signal)).code, 'cancelled');
  assert.equal(send.mock.callCount(), 1);
});
