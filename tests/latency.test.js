import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute } from '../dist/budget/pricing.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createTurnTimings } from '../dist/db/turn-timings.js';
import { registerChat } from '../dist/discord/chat.js';
import { createGuard } from '../dist/llm/guard.js';
import { runInBackground, withAiSlot } from '../dist/llm/request-slots.js';
import { createRouterClient } from '../dist/providers/9router/client.js';
import { defineTool } from '../dist/tools/definition.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';

const alyaId = '100000000000000001';
const userId = '200000000000000001';
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test('chat requests go ahead of background AI work, which takes at most one slot', async t => {
  const previous = process.env.AI_MAX_CONCURRENT_REQUESTS;
  process.env.AI_MAX_CONCURRENT_REQUESTS = '2';
  t.after(() => { if (previous === undefined) delete process.env.AI_MAX_CONCURRENT_REQUESTS; else process.env.AI_MAX_CONCURRENT_REQUESTS = previous; });
  const started = [];
  const gates = Object.fromEntries(['bgA', 'bgB', 'chatC', 'chatD'].map(name => [name, deferred()]));
  const job = name => async () => { started.push(name); await gates[name].promise; };
  const all = [
    runInBackground(() => withAiSlot(job('bgA'))),
    runInBackground(() => withAiSlot(job('bgB'))),
    withAiSlot(job('chatC')),
    withAiSlot(job('chatD')),
  ];
  await delay(5);
  assert.deepEqual(started, ['bgA', 'chatC']);
  gates.bgA.resolve();
  await delay(5);
  assert.deepEqual(started, ['bgA', 'chatC', 'chatD'], 'a waiting chat request takes the freed slot first');
  gates.chatC.resolve();
  await delay(5);
  assert.deepEqual(started, ['bgA', 'chatC', 'chatD', 'bgB']);
  gates.chatD.resolve();
  gates.bgB.resolve();
  await Promise.all(all);
});

/** A fake router: route and reply-screen checks answer with the given scores, chat calls follow `model`. */
async function harness(t, { routeMs = 0, routeScores = {}, model, modelStatus = 200 }) {
  const requests = [];
  const searches = [];
  const events = [];
  let routeAnsweredAt;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    const guardCall = Boolean(parsed.response_format);
    const screen = guardCall && body.includes('source');
    const kind = screen ? 'screen' : guardCall ? 'route' : 'model';
    const entry = { kind, at: performance.now(), body: parsed };
    requests.push(entry);
    if (kind === 'route') await delay(routeMs);
    if (kind === 'route') routeAnsweredAt = performance.now();
    const message = kind === 'model' ? await model(requests.filter(item => item.kind === 'model').length, parsed)
      : { content: JSON.stringify(screen ? { nsfw: 0 } : { nsfw: 0, needs_search: 0, wants_image: 0, needs_history: 0, ...routeScores }) };
    if (response.destroyed) return;
    if (kind === 'model' && modelStatus !== 200) {
      response.writeHead(modelStatus, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Provider unavailable' } }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ model: 'tencent/Hy4-flash', usage: { prompt_tokens: 10, completion_tokens: 2 }, choices: [{ message }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const db = openDatabase(':memory:');
  const ledger = createUsageLedger(db);
  const channels = createChannelWhitelist(db);
  channels.add('server', 'channel');
  const turnTimings = createTurnTimings(db);
  const client = new EventEmitter();
  client.user = { id: alyaId };
  const router = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'k', chatModel: deepInfraChatRoute,
    visionModel: geminiVisionRoute, visionEnabled: false };
  const stop = registerChat(client, {
    allowedGuildIds: new Set(['server']), channels, ledger, captionCache: createCaptionCache(db), router, soul: 'Alya',
    guard: createGuard(createRouterClient(router), ledger, deepInfraChatRoute), turnTimings,
    onError() { events.push({ kind: 'error', at: performance.now() }); },
    routerTools: { canSearch: true, async search(query) { searches.push({ query, at: performance.now() }); return { status: 'ok', value: [] }; } },
  });
  t.after(async () => {
    await stop();
    db.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const channel = {
    id: 'channel', isThread: () => false, permissionsFor: () => ({ has: () => true }),
    async sendTyping() { events.push({ kind: 'typing', at: performance.now() }); },
    messages: { fetch: async () => new Map() },
  };
  return {
    requests, searches, events, turnTimings, routeAnsweredAt: () => routeAnsweredAt,
    async send(text) {
      const author = { id: userId, username: 'An', bot: false };
      const sentAt = performance.now();
      client.emit('messageCreate', {
        id: '300000000000000001', guildId: 'server', channelId: 'channel', author, member: { id: userId, displayName: 'An' },
        channel, content: `<@${alyaId}> ${text}`, attachments: new Map(), createdTimestamp: Date.now(), type: 0,
        system: false, webhookId: null, mentions: { users: new Set([alyaId]), repliedUser: null }, inGuild: () => true,
        async reply(reply) { events.push({ kind: 'reply', at: performance.now(), content: reply.content }); return { createdTimestamp: Date.now() }; },
      });
      for (let waited = 0; !events.some(event => event.kind === 'reply' || event.kind === 'error') && waited < 5_000; waited += 5) await delay(5);
      await delay(20);
      return { sentAt, reply: events.find(event => event.kind === 'reply')?.content };
    },
  };
}

const searchCall = { tool_calls: [{ id: 'search', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'Sơn Tùng' }) } }] };

test('typing starts on receipt and every stage of the turn is recorded', async t => {
  const session = await harness(t, { model: () => ({ content: 'Chào cậu!' }) });
  const { sentAt, reply } = await session.send('chào Alya');
  assert.equal(reply, 'Chào cậu!');
  const typing = session.events.find(event => event.kind === 'typing');
  assert.ok(typing && typing.at - sentAt < 50, 'typing is sent before any model work');
  assert.ok(typing.at <= session.requests[0].at);
  const [timing] = session.turnTimings.recent();
  assert.equal(timing.outcome, 'replied');
  const stages = timing.stages.map(stage => stage.stage);
  for (const stage of ['queue_wait', 'reply_context', 'guard_route', 'model', 'reply_guard', 'send']) assert.ok(stages.includes(stage), stage);
  assert.ok(Number.isInteger(timing.firstModelMs) && Number.isInteger(timing.replyMs) && timing.replyMs >= timing.firstModelMs);
  const transcript = JSON.parse(session.requests.find(request => request.kind === 'model').body.messages[1].content);
  assert.equal('isAlya' in transcript.message, false, 'isAlya is sent only for Alya\'s own messages');
});

test('a slow input check runs alongside the first model call, and tools wait for the verdict', async t => {
  const session = await harness(t, { routeMs: 1200, model: count => count === 1 ? searchCall : { content: 'Sơn Tùng vẫn nổi [S1].' } });
  await session.send('Sơn Tùng dạo này thế nào?');
  const [route] = session.requests.filter(request => request.kind === 'route');
  const [firstModel] = session.requests.filter(request => request.kind === 'model');
  assert.ok(firstModel.at < session.routeAnsweredAt(), 'the first model call starts before the verdict');
  assert.ok(firstModel.at - route.at < 1000);
  assert.equal(session.searches.length, 1);
  assert.ok(session.searches[0].at >= session.routeAnsweredAt(), 'no tool runs before the verdict');
  assert.equal(session.requests.filter(request => request.kind === 'model').length, 2, 'the speculative call is reused');
  assert.ok(session.turnTimings.recent()[0].stages.some(stage => stage.stage === 'speculative_model'));
});

test('a speculative provider failure before the verdict reaches the turn error handler', async t => {
  const session = await harness(t, { routeMs: 1500, model: () => ({}), modelStatus: 503 });
  const { reply } = await session.send('chào Alya');
  const [model] = session.requests.filter(request => request.kind === 'model');
  const [error] = session.events.filter(event => event.kind === 'error');
  assert.ok(model.at < session.routeAnsweredAt());
  assert.ok(error.at >= session.routeAnsweredAt());
  assert.equal(session.turnTimings.recent()[0].outcome, 'error');
  assert.equal(reply, undefined);
});

test('a blocking verdict discards the speculative call before any tool runs', async t => {
  const session = await harness(t, { routeMs: 1200, routeScores: { nsfw: 0.95 }, model: () => searchCall });
  const { reply } = await session.send('nội dung bị chặn');
  assert.equal(reply, 'Mấy nội dung 18+ thì tớ xin kiếu nhé.');
  await delay(100);
  assert.deepEqual(session.searches, []);
  assert.ok(session.requests.filter(request => request.kind === 'model').length <= 1);
});

test('a different verdict aborts the speculative call and answers with the routed tools', async t => {
  const session = await harness(t, {
    routeMs: 1200, routeScores: { needs_search: 0.95 },
    model: async (count, body) => {
      if (count === 1) {
        await delay(600);
        return { content: 'Câu trả lời đoán trước.' };
      }
      assert.ok(body.tools.some(tool => tool.function.name === 'weather_forecast'), 'the routed call offers the web route tools');
      return { content: 'Câu trả lời theo route.' };
    },
  });
  const { reply } = await session.send('thời tiết Hà Nội mai thế nào?');
  assert.equal(reply, 'Câu trả lời theo route.');
  const models = session.requests.filter(request => request.kind === 'model');
  assert.equal(models.length, 2);
  assert.ok(models[1].at >= session.routeAnsweredAt());
});

test('model-facing schemas omit long regex patterns while validation still applies', async () => {
  const tool = defineTool('fixture', 'Fixture.', z.strictObject({ date: z.string().regex(/^(?:\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/) }),
    { turns: ['discord'], permissions: [], effects: ['read'], resultLimitBytes: 1024 }, ({ date }) => ({ date }));
  assert.equal(tool.definition.function.parameters.properties.date.pattern, undefined);
  assert.equal(tool.prepare(JSON.stringify({ date: 'not a date' })).status, 'error');
  assert.equal(tool.prepare(JSON.stringify({ date: '2026-12-04' })).status, 'ok');
});
