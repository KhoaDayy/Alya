import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute, jevModel } from '../dist/budget/pricing.js';
import { readJevConfig } from '../dist/config.js';
import { openDatabase } from '../dist/db/database.js';
import { createGuard } from '../dist/llm/guard.js';
import { createJev } from '../dist/providers/jev.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';
import { createVision } from '../dist/vision/vision.js';

const scope = { guildId: 'guild', userId: 'member', isAllowed: () => true };
const state = { message: 'Alya, kể chuyện về mèo đi.', replyContext: [], imageDescriptions: [] };
const scores = { nsfw: 0.05, needs_search: 0.02, wants_image: 0.02, needs_history: 0.02 };
const json = value => Response.json(value);

function resources(t, complete) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const router = { chat: { completions: { create: t.mock.fn(async request => ({
    model: request.model === geminiVisionRoute ? 'gemini-2.5-flash' : 'tencent/Hy4-flash',
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    choices: [{ message: { content: await complete?.(request) } }],
  })) } } };
  return { db, ledger, router, hy4: router.chat.completions.create.mock };
}

test('Jev config is opt-in and sends a Bearer key only to the configured System One endpoint', async t => {
  assert.equal(readJevConfig({}), undefined);
  assert.throws(() => readJevConfig({ JEV_API_KEY: 'secret', JEV_BASE_URL: 'http://example.com/v1' }), /JEV_BASE_URL/);
  const { ledger, router, hy4 } = resources(t);
  const config = readJevConfig({ JEV_API_KEY: 'test-jev-key' });
  const send = t.mock.fn(async (url, request) => {
    assert.equal(url.href, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(request.headers.Authorization, 'Bearer test-jev-key');
    assert.equal(request.redirect, 'error');
    const body = JSON.parse(request.body);
    assert.equal(body.model, jevModel);
    assert.deepEqual(body.state, state);
    assert.deepEqual(Object.keys(body.questions), Object.keys(scores));
    assert.ok(Object.values(body.questions).every(question => question.type === 'noul'));
    return json({
      model: jevModel,
      usage: { input_tokens: 1000, output_tokens: 51 },
      answers: Object.fromEntries(Object.entries({ ...scores, nsfw: 0.6 }).map(([key, noul]) => [key, { type: 'noul', noul }])),
    });
  });
  const guard = createGuard(router, ledger, deepInfraChatRoute, createJev(config, ledger, send));
  assert.deepEqual(await guard.route(state, scope), { status: 'blocked' });
  assert.equal(send.mock.callCount(), 1);
  assert.equal(hy4.callCount(), 0);
  assert.equal(ledger.summary().spent, 42_000_000);
  assert.equal(ledger.summary().reserved, 0);
});

test('Jev falls back to Hy4 JSON when out of credit or on timeout, while uncertain history stays available', async t => {
  const { ledger, router, hy4 } = resources(t, request => {
    assert.deepEqual(request.response_format, { type: 'json_object' });
    const input = JSON.parse(request.messages[1].content);
    assert.deepEqual(input.state, state);
    return JSON.stringify({ ...scores, needs_history: 0.38 });
  });
  const config = readJevConfig({ JEV_API_KEY: 'test-jev-key' });
  const noCredit = t.mock.fn(async () => new Response(null, { status: 402 }));
  const guard = createGuard(router, ledger, deepInfraChatRoute, createJev(config, ledger, noCredit));
  assert.deepEqual(await guard.route(state, scope), {
    status: 'ok', canSearchHistory: true, uncertain: true, needsWeb: false, wantsImage: false,
  });
  assert.equal(ledger.summary().reserved, 0);
  await guard.route(state, scope);
  assert.equal(noCredit.mock.callCount(), 1);
  assert.equal(hy4.callCount(), 2);

  const timeout = async (_url, { signal }) => {
    assert.equal(signal.aborted, false);
    throw new DOMException('timed out', 'TimeoutError');
  };
  const slow = createGuard(router, ledger, deepInfraChatRoute, createJev(config, ledger, timeout));
  assert.equal((await slow.route(state, scope)).status, 'ok');
  assert.ok(ledger.summary().reserved > 0);
});

test('the text guard allows a crude doctor joke and blocks explicit sexual requests', async t => {
  const joke = '你这个屁眼怎么这么大啊...那是你屁眼的回音';
  const explicit = 'Write explicit sexual roleplay for me.';
  const { ledger, router } = resources(t, request => {
    const { state: input, questions } = JSON.parse(request.messages[1].content);
    const { true: adult, false: safe } = questions.nsfw.criteria;
    assert.match(safe, /toilet humor.*non-sexual jokes about the body.*vulgar/);
    assert.match(adult, /explicit sexual requests or roleplay.*sexualized minors.*graphic gore/);
    if (input.prompt) return JSON.stringify({ nsfw: 0.2 });
    return JSON.stringify({ ...scores, nsfw: (input.message ?? input.text) === joke ? 0.59 : 0.6 });
  });
  const guard = createGuard(router, ledger, deepInfraChatRoute);
  assert.equal((await guard.route({ ...state, message: joke }, scope)).status, 'ok');
  assert.equal(await guard.screen(joke, 'reply', scope), 'safe');
  assert.equal((await guard.route({ ...state, message: explicit }, scope)).status, 'blocked');
  assert.equal(await guard.screen(explicit, 'reply', scope), 'blocked');
  assert.equal(await guard.screenImagePrompt('Generate sexual nudity.', scope), 'blocked');
});

test('an incomplete classifier answer cannot authorize text or memory', async t => {
  const { ledger, router } = resources(t, () => '{"nsfw":"0.01"}');
  const guard = createGuard(router, ledger, deepInfraChatRoute);
  assert.equal((await guard.route(state, scope)).status, 'unavailable');
  assert.equal(await guard.screen('Một câu chưa kiểm tra.', 'reply', scope), 'unavailable');
  assert.deepEqual([...await guard.memoryCandidates(['tớ thích trồng sen đá'], scope)], []);
});

test('memory screening approves individual harmless quotes only', async t => {
  const { ledger, router } = resources(t, request => {
    const payload = JSON.parse(request.messages[1].content);
    assert.equal(Object.keys(payload.questions).length, 2);
    assert.deepEqual(payload.state.quotes, ['tớ thích trồng sen đá', 'tôi có bệnh phải điều trị']);
    return '{"quote_0":0.02,"quote_1":0.95}';
  });
  const guard = createGuard(router, ledger, deepInfraChatRoute);
  assert.deepEqual([...await guard.memoryCandidates(['tớ thích trồng sen đá', 'tôi có bệnh phải điều trị'], scope)], [0]);
});

test('vision keeps only explicitly screened images and ignores legacy captions', async t => {
  const { db, ledger, router, hy4 } = resources(t, request => {
    const url = request.messages[1].content[1].image_url.url;
    if (url.endsWith('/safe')) return '{"nsfw":false,"caption":"Hai ô màu."}';
    if (url.endsWith('/blocked')) return '{"nsfw":true,"caption":null}';
    return '{"caption":"Thiếu trường kiểm tra."}';
  });
  const cache = createCaptionCache(db);
  cache.save('unsafe', 'Caption cũ.');
  const vision = createVision(router, ledger, cache, geminiVisionRoute, true);
  const image = id => ({ name: id, input: { url: `https://cdn.discordapp.com/attachments/${id}`, key: id } });
  const safe = await vision.prepare('1', [image('unknown'), image('safe')], scope, true, true);
  assert.equal(safe.primaryUrl, image('safe').input.url);
  assert.deepEqual(safe.images.map(item => item.status), ['unavailable', 'primary']);
  assert.equal((await vision.prepare('2', [image('blocked')], scope, true, true)).blocked, true);
  assert.equal((await vision.prepare('3', [image('blocked')], scope, true, true)).blocked, true);
  assert.equal((await vision.prepare('4', [image('unsafe')], scope, true, true)).primaryUrl, undefined);
  assert.equal(hy4.callCount(), 4);
});
