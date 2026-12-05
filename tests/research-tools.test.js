import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageFlags } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { picosPerUsd } from '../dist/budget/pricing.js';
import { imageModel } from '../dist/budget/tool-pricing.js';
import { readToolConfig } from '../dist/config.js';
import { openDatabase } from '../dist/db/database.js';
import { createToolRegistry } from '../dist/tools/registry.js';
import { defineHistoryTool } from '../dist/tools/search-history.js';
import { createResearchTools } from '../dist/discord/research-tools.js';
import { buildDiscordReply } from '../dist/discord/reply-presentation.js';
import { presentSources } from '../dist/discord/research-evidence.js';
import { lookupWeather } from '../dist/providers/weather.js';
import { createRouterTools, publicWebUrl } from '../dist/providers/9router/tools.js';

const scope = { guildId: 'guild', userId: 'author', isAllowed: () => true };
const config = { baseURL: 'http://127.0.0.1:20128/v1', apiKey: 'test-key', searchModel: 'brave', fetchModel: 'exa', imageModel };
const route = { needsWeb: true, wantsImage: true, uncertain: false, canSearchHistory: false };
const safeGuard = { screen: async () => 'safe', screenImagePrompt: async () => 'safe' };
const vision = { enabled: true, prepare: async () => ({ images: [{ caption: 'Một ô màu.' }] }) };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLRwAAAAASUVORK5CYII=';
const lookup = (research, name) => createToolRegistry('discord', research.candidates).get(name);

test('web tools use provider IDs, restrict extract to user/search URLs, and attach source citations', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const requests = [];
  const api = createRouterTools(config, ledger, async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push([url.pathname, body]);
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    if (url.pathname === '/v1/search') return Response.json({
      provider: 'brave-search', usage: { queries_used: 1, search_cost_usd: 0.005 },
      results: [{ url: 'https://example.org/a#fragment', title: 'Kết quả', snippet: 'Chi tiết.' }],
    });
    return Response.json({ provider: 'exa', usage: { fetch_cost_usd: 0.001 },
      url: body.url, title: 'Trang nguồn', content: { format: 'markdown', text: 'Nội dung công khai.', length: 20 } });
  });
  const research = createResearchTools(api, safeGuard, vision, scope, 'Đọc https://example.com/ rồi tìm thêm nguồn', route, () => {});
  const extract = lookup(research, 'web_extract');
  assert.match(await extract.execute('{"urls":["https://example.org/a","https://127.0.0.1/"]}'), /URL chưa xuất hiện/);
  assert.equal(requests.length, 0);
  assert.match(await lookup(research, 'web_search').execute('{"query":"tin hôm nay","time_range":"day"}'), /Kết quả/);
  assert.match(await extract.execute('{"urls":["https://example.org/a","https://example.com/"]}'), /Nội dung công khai/);
  assert.deepEqual(requests.map(([path, body]) => [path, body.model]), [
    ['/v1/search', 'brave'], ['/v1/web/fetch', 'exa'], ['/v1/web/fetch', 'exa'],
  ]);
  assert.equal(requests[0][1].time_range, 'day');
  const cited = research.renderAnswer('Theo bài đọc [S1]. [S999] [URL lạ](https://unverified.example.org/)');
  assert.match(cited, /\[Trang nguồn\]\(https:\/\/example.org\/a\)/);
  assert.doesNotMatch(cited, /S999|https:\/\/unverified/);
  assert.equal(ledger.summary().spent, 0.007 * picosPerUsd);
  assert.equal(ledger.summary().reserved, 0);
});

test('web tools strip endpoint suffixes from route IDs before dispatch and pricing', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const toolConfig = readToolConfig({ AI_WEB_SEARCH_MODEL: 'brave/search', AI_WEB_FETCH_MODEL: 'team/fetch-combo/fetch' });
  const requests = [];
  const api = createRouterTools({ ...config, ...toolConfig }, ledger, async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push([url.pathname, body.model, ledger.summary().reserved]);
    return url.pathname === '/v1/search'
      ? Response.json({ provider: 'brave-search', results: [] })
      : Response.json({ url: body.url, content: 'Page' });
  });
  assert.equal((await api.search('news', scope)).status, 'ok');
  assert.equal((await api.fetch('https://example.org/', scope)).status, 'ok');
  assert.deepEqual(requests, [
    ['/v1/search', 'brave', 0.005 * picosPerUsd],
    ['/v1/web/fetch', 'team/fetch-combo', 0],
  ]);
});

for (const { kind, response, override, reserved = 0, spent, unpriced = 0 } of [
  { kind: 'search', response: { provider: 'brave-search', usage: { queries_used: 1, search_cost_usd: 0.001 } },
    spent: 0.001 },
  { kind: 'search', response: { provider: 'brave-search', usage: { queries_used: 2, search_cost_usd: 0.012 } },
    spent: 0.012 },
  { kind: 'search', response: { provider: 'exa' }, spent: 0.007 },
  { kind: 'search', response: { provider: 'tavily', usage: { search_cost_usd: 0 } }, spent: 0, unpriced: 1 },
  { kind: 'search', response: { usage: { search_cost_usd: 0 } }, spent: 0, unpriced: 1 },
  { kind: 'search', response: { provider: 'search-combo' }, override: '0.02', reserved: 0.02, spent: 0.02 },
  { kind: 'fetch', response: { provider: 'exa', usage: { fetch_cost_usd: null } },
    override: '0.003', reserved: 0.003, spent: 0.001 },
  { kind: 'fetch', response: { provider: 'jina-reader', usage: { fetch_cost_usd: 0 } },
    spent: 0, unpriced: 1 },
  { kind: 'fetch', response: { usage: { fetch_cost_usd: 0.008 } }, spent: 0.008 },
  { kind: 'fetch', response: {}, override: '0.003', reserved: 0.003, spent: 0.003 },
]) {
  test(`${kind} combo reserves ${reserved} and settles ${spent} for provider ${response.provider ?? 'missing'}`, async t => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const ledger = createUsageLedger(db);
    const model = `${kind}-combo`;
    const envPrefix = `AI_WEB_${kind.toUpperCase()}`;
    const toolConfig = readToolConfig({ [`${envPrefix}_MODEL`]: model, [`${envPrefix}_PRICE_USD`]: override });
    const isSearch = kind === 'search';
    const publicUrl = 'https://example.org/';
    const payload = isSearch ? { results: [{ url: publicUrl }] } : { url: publicUrl, content: { text: 'Page' } };
    const api = createRouterTools({ ...config, ...toolConfig }, ledger, async (url, options) => {
      assert.equal(url.pathname, isSearch ? '/v1/search' : '/v1/web/fetch');
      assert.equal(JSON.parse(options.body).model, model);
      assert.equal(ledger.summary().reserved, reserved * picosPerUsd);
      assert.equal(ledger.summary().spent, 0);
      return Response.json({ ...payload, ...response });
    });
    const result = isSearch ? await api.search('news', scope) : await api.fetch(publicUrl, scope);
    assert.equal(result.status, 'ok');
    assert.equal(ledger.summary().spent, spent * picosPerUsd);
    assert.equal(ledger.summary().reserved, 0);
    assert.equal(ledger.summary().unpriced, unpriced);
  });
}

test('a failed combo retains its reservation and settlement above the hold reduces the remaining budget', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db, undefined, 5 * picosPerUsd);
  const failed = createRouterTools({ ...config, searchModel: 'search-combo', searchPricePicos: 0.007 * picosPerUsd }, ledger,
    async () => new Response(null, { status: 429 }));
  assert.equal((await failed.search('news', scope)).status, 'unavailable');
  assert.equal(ledger.summary().spent, 0);
  assert.equal(ledger.summary().reserved, 0.007 * picosPerUsd);

  const toolConfig = readToolConfig({ AI_WEB_SEARCH_MODEL: 'search-combo', AI_WEB_SEARCH_PRICE_USD: '0.004' });
  const underfunded = createRouterTools({ ...config, ...toolConfig }, ledger,
    async () => Response.json({ provider: 'brave-search', results: [] }));
  assert.equal((await underfunded.search('news', scope)).status, 'ok');
  assert.equal(ledger.summary().spent, 0.005 * picosPerUsd);
  assert.equal(ledger.summary().reserved, 0.007 * picosPerUsd);
  assert.equal(ledger.summary().unpriced, 0);
  assert.equal(ledger.reserveTool('guild', 'author', 'search', 'search-combo', 4_988_500_000_000).status, 'limit');
});

test('explicit combo pricing overrides provider-name collisions for search and fetch', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const toolConfig = readToolConfig({
    AI_WEB_SEARCH_MODEL: 'brave',
    AI_WEB_SEARCH_ROUTE_KIND: 'combo',
    AI_WEB_FETCH_MODEL: 'exa',
    AI_WEB_FETCH_ROUTE_KIND: 'combo',
    AI_WEB_FETCH_PRICE_USD: '0.003',
  });
  const requests = [];
  const api = createRouterTools({ ...config, ...toolConfig }, ledger, async (url, options) => {
    requests.push([JSON.parse(options.body).model, ledger.summary().reserved]);
    return url.pathname === '/v1/search'
      ? Response.json({ provider: 'brave-search', usage: { search_cost_usd: 0 }, results: [] })
      : new Response(null, { status: 429 });
  });
  assert.equal((await api.search('news', scope)).status, 'ok');
  assert.equal((await api.fetch('https://example.org/', scope)).status, 'unavailable');
  assert.deepEqual(requests, [
    ['brave', 0],
    ['exa', 0.003 * picosPerUsd],
  ]);
  assert.equal(ledger.summary().spent, 0.005 * picosPerUsd);
  assert.equal(ledger.summary().reserved, 0.003 * picosPerUsd);
});

test('daily tool quota is shared across guilds and rolls over at midnight in Vietnam', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = new Date('2026-12-01T16:59:59Z');
  const ledger = createUsageLedger(db, () => now);
  for (let n = 0; n < 20; n++) {
    const hold = n % 2 ? ledger.reserveTool('two', 'member', 'search', 'brave') : ledger.reserveTool('one', 'member', 'fetch', 'exa');
    assert.equal(hold.status, 'reserved');
    assert.equal(ledger.settleTool(hold.id, 0), 'settled');
  }
  assert.equal(ledger.reserveTool('two', 'member', 'search', 'brave').status, 'limit');
  for (let n = 0; n < 5; n++) {
    const hold = ledger.reserveTool('two', 'member', 'image', imageModel);
    assert.equal(hold.status, 'reserved');
    ledger.settleTool(hold.id, 0);
  }
  assert.equal(ledger.reserveTool('one', 'member', 'image', imageModel).status, 'limit');
  now = new Date('2026-12-01T17:00:00Z');
  assert.equal(ledger.reserveTool('two', 'member', 'search', 'brave').status, 'reserved');
  assert.equal(publicWebUrl('https://host.local/path'), undefined);
  assert.equal(publicWebUrl('https://example.org/path#anchor'), 'https://example.org/path');
  assert.equal(publicWebUrl('https://name:secret@example.org/'), undefined);
});

test('image tool checks actual prompt before dispatch, checks returned pixels, and exposes one safe attachment', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const send = t.mock.fn(async (url, options) => {
    assert.equal(url.pathname, '/v1/images/generations');
    const { prompt, ...request } = JSON.parse(options.body);
    assert.match(prompt, /mèo/);
    assert.equal(request.n, 1);
    assert.equal(request.response_format, 'b64_json');
    return Response.json({ data: [{ b64_json: png }] });
  });
  const api = createRouterTools(config, ledger, send);
  const blocked = t.mock.fn();
  const denied = createResearchTools(api, { ...safeGuard, screenImagePrompt: async () => 'blocked' }, vision, scope, 'Vẽ mèo', route, blocked);
  await lookup(denied, 'image_generate').execute('{"prompt":"một con mèo"}');
  assert.equal(send.mock.callCount(), 0);
  const veto = createResearchTools(api, safeGuard, { ...vision, prepare: async () => ({ blocked: true, images: [] }) }, scope, 'Vẽ mèo', route, blocked);
  await lookup(veto, 'image_generate').execute('{"prompt":"một con mèo"}');
  assert.equal(veto.image(), undefined);
  assert.equal(blocked.mock.callCount(), 2);
  const safe = createResearchTools(api, safeGuard, vision, scope, 'Vẽ mèo', route, blocked);
  const generate = lookup(safe, 'image_generate');
  assert.deepEqual(JSON.parse(await generate.execute('{"prompt":"một con mèo"}')), { generated: true, filename: 'alya.png' });
  assert.deepEqual(safe.image().buffer, Buffer.from(png, 'base64'));
  await generate.execute('{"prompt":"vẽ một con mèo khác"}');
  assert.equal(send.mock.callCount(), 2);
  assert.equal(ledger.summary().reserved, 0);
});

test('Hermes-style clarify captures one question and history search passes local day bounds', async () => {
  const research = createResearchTools({ canSearch: false, canFetch: false, canGenerate: false }, safeGuard, vision, scope,
    'Tìm lại tin', { ...route, canSearchHistory: true }, () => {});
  await lookup(research, 'clarify').execute('{"question":"Cậu muốn tìm tin nào?","options":["Hôm nay","Hôm qua"]}');
  assert.equal(research.question(), 'Cậu muốn tìm tin nào?\n1. Hôm nay\n2. Hôm qua');
  const history = defineHistoryTool((query, range) => ({ query, range }));
  const result = JSON.parse(await history.execute('{"query":"sen đá","after":"2026-12-01","before":"2026-12-01"}'));
  assert.equal(result.query, 'sen đá');
  assert.equal(result.range.since, Date.parse('2026-11-30T17:00:00Z'));
  assert.equal(result.range.until, Date.parse('2026-12-01T17:00:00Z'));
});

test('weather uses wttr.in and falls back to a localized three-day Open-Meteo forecast', async () => {
  const requests = [];
  const send = async url => {
    requests.push(url);
    if (url.hostname === 'wttr.in') return new Response('unavailable', { status: 503 });
    if (url.hostname === 'geocoding-api.open-meteo.com') {
      return Response.json({ results: [{ name: 'Hà Nội', country: 'Việt Nam', latitude: 21, longitude: 105 }] });
    }
    return Response.json({
      current: { time: '2026-12-02T09:00', temperature_2m: 24, relative_humidity_2m: 71, wind_speed_10m: 6, weather_code: 3 },
      daily: {
        time: ['2026-12-02', '2026-12-03', '2026-12-04'], temperature_2m_min: [22, 23, 22],
        temperature_2m_max: [28, 27, 27], precipitation_probability_max: [60, 30, null],
      },
    });
  };
  const { data: forecast } = await lookupWeather('Hà Nội', send);
  assert.deepEqual(requests.map(url => url.hostname), ['wttr.in', 'geocoding-api.open-meteo.com', 'api.open-meteo.com']);
  assert.equal(requests[0].searchParams.get('format'), 'j1');
  assert.equal(requests[1].searchParams.get('name'), 'Hà Nội');
  assert.equal(requests[2].searchParams.get('timezone'), 'auto');
  assert.equal(forecast.source.title, 'Open-Meteo');
  assert.equal(forecast.location, 'Hà Nội, Việt Nam');
  assert.deepEqual(forecast.days[1], { date: '2026-12-03', lowC: 23, highC: 27, maxPrecipitationProbabilityPct: 30 });

  const { data: primary } = await lookupWeather('Hà Nội', async url => {
    if (url.hostname === 'geocoding-api.open-meteo.com') {
      return Response.json({ results: [{ name: 'Hà Nội', country: 'Việt Nam', latitude: 21, longitude: 105 }] });
    }
    assert.equal(url.hostname, 'wttr.in');
    return Response.json({
      nearest_area: [{ areaName: [{ value: 'Hanoi' }], region: [{ value: 'Hanoi' }], country: [{ value: 'Vietnam' }] }],
      current_condition: [{ localObsDateTime: '2026-12-02 09:00 AM', temp_C: '24', humidity: '71', windspeedKmph: '6', weatherDesc: [{ value: 'Cloudy' }] }],
      weather: [{ date: '2026-12-02', mintempC: '22', maxtempC: '28', hourly: [{ chanceofrain: '15' }, { chanceofrain: '70' }] }],
    });
  });
  assert.equal(primary.source.title, 'wttr.in');
  assert.equal(primary.days[0].maxRainProbabilityPct, 70);
});

test('ordinary replies and recaps stay plain, while web citations are compact and suppress link previews', () => {
  const first = { url: 'https://example.org/first', title: 'Nguồn đầu' };
  const second = { url: 'https://example.org/second', title: 'Nguồn tiếp' };
  const single = 'Một ý [Nguồn đầu](https://example.org/first).';
  assert.deepEqual(buildDiscordReply(presentSources(single, [first])), {
    content: 'Một ý.\n\n-# Nguồn: [Nguồn đầu](https://example.org/first)', flags: MessageFlags.SuppressEmbeds,
  });
  const detail = presentSources(`${single} Ý khác [Nguồn tiếp](https://example.org/second).`, [first, second]);
  assert.deepEqual(buildDiscordReply(detail), {
    content: 'Một ý (1). Ý khác (2).\n\n-# Nguồn: (1) [example.org](https://example.org/first) · (2) [example.org](https://example.org/second)',
    flags: MessageFlags.SuppressEmbeds,
  });
  assert.deepEqual(buildDiscordReply('Vườn sen mở cuối tuần.'), { content: 'Vườn sen mở cuối tuần.' });
  assert.deepEqual(buildDiscordReply('Chào cậu.'), { content: 'Chào cậu.' });
});

test('sources are shown once at the end, and replies without sources are untouched', async () => {
  const { sourceLink, sourceListIntro } = await import('../dist/discord/reply-presentation.js');
  const source = n => ({ url: `https://s${n}.example/a`, title: `Bài ${n}` });
  const one = source(1);
  const plain = 'Chào cậu, Key points: không phải nhãn.';
  assert.equal(presentSources(plain, []), plain);
  const list = `${sourceListIntro}\n- ${sourceLink(one)}`;
  assert.equal(presentSources(list, [one]), list, 'the research source list stays as rendered');
  const english = `TL;DR: Ý chính ${sourceLink(one)}\n\n## Sources\n1. ${sourceLink(one)}`;
  assert.equal(presentSources(english, [one], 'tóm tắt giúp tớ'), `Tóm tắt: Ý chính\n\n-# Nguồn: ${sourceLink(one)}`);
  assert.equal(presentSources(english, [one], 'summarize this'), `TL;DR: Ý chính\n\n-# Nguồn: ${sourceLink(one)}`,
    'labels follow the question language');
  assert.equal(presentSources(`Ý [S1](${one.url}). Ý khác ${sourceLink(one)}`, [one]), `Ý. Ý khác

-# Nguồn: ${sourceLink(one)}`,
    'a kept [S1](url) link to the source is deduplicated too');
  const many = [1, 2, 3, 4, 5, 6].map(source);
  const shown = presentSources(many.map(item => `Ý ${sourceLink(item)}.`).join(' '), many);
  assert.equal(shown.split('\n')[0], 'Ý (1). Ý (2). Ý (3). Ý (4). Ý (5). Ý (6).');
  assert.equal(shown.match(/\[s\d\.example\]/g).length, 6, 'every cited source is listed once');
  // A link written as literal text, in code or quotes, keeps its URL and numbering.
  const literal = [`Lệnh: \`curl ${sourceLink(one)}\``, `Trích: "xem ${sourceLink(one)}"`, '```', sourceLink(one), '```',
    `Ý chính ${sourceLink(one)}.`].join('\n');
  assert.equal(presentSources(literal, [one]), [`Lệnh: \`curl ${sourceLink(one)}\``, `Trích: "xem ${sourceLink(one)}"`, '```',
    sourceLink(one), '```', 'Ý chính.', '', `-# Nguồn: ${sourceLink(one)}`].join('\n'));
});

test('a long sourced reply keeps its source footer within the message cap', async t => {
  const { presentSourceParts } = await import('../dist/discord/research-evidence.js');
  const { sourceLink } = await import('../dist/discord/reply-presentation.js');
  const one = { url: 'https://s1.example/a', title: 'Bài 1' };
  const long = Array.from({ length: 40 }, (_, index) => `Đoạn ${index + 1}: ${'chi tiết '.repeat(80)}${sourceLink(one)}.`).join('\n\n');
  const { body, footer } = presentSourceParts(long, [one]);
  assert.equal(footer, `-# Nguồn: ${sourceLink(one)}`);
  assert.doesNotMatch(body, /s1\.example/, 'inline links are gone, so the footer is the only place the source appears');
});
