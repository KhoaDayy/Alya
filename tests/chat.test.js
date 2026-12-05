import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ComponentType, Events, MessageFlags, MessageType } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute, picosPerUsd, rateForRoute, reserveAtRate } from '../dist/budget/pricing.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createToolTrace } from '../dist/db/tool-trace.js';
import { registerChat } from '../dist/discord/chat.js';
import { splitDiscordReply } from '../dist/discord/reply-presentation.js';
import { userReplyRequestTokens } from '../dist/llm/completion.js';
import { createGuard } from '../dist/llm/guard.js';
import { createRouterClient } from '../dist/providers/9router/client.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';

const userReplyReservation = reserveAtRate(rateForRoute(deepInfraChatRoute), userReplyRequestTokens);
const monthlyLimitPicos = 5 * picosPerUsd;

async function setup(t, status = 200, modelMessage = () => ({ content: 'Tớ nhớ rồi, cậu hỏi đúng người đấy.' }), visionEnabled = true, useGuard = false, routerTools, budgetLimit = null) {
  const requests = [];
  let activeRequests = 0;
  let peakRequests = 0;
  const server = createServer(async (request, response) => {
    activeRequests++;
    peakRequests = Math.max(peakRequests, activeRequests);
    response.once('finish', () => activeRequests--);
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push({ path: request.url, headers: request.headers, body: parsed });
    if (Array.isArray(parsed.messages[1]?.content)) await delay(15);
    const { finishReason = 'stop', statusCode = status, usage = { prompt_tokens: 100, completion_tokens: 20 }, ...message } =
      modelMessage(requests.length, parsed);
    response.writeHead(statusCode, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      model: parsed.model === geminiVisionRoute ? 'gemini-2.5-flash' : 'tencent/Hy4-flash',
      usage,
      choices: [{ message, finish_reason: finishReason }],
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const db = openDatabase(':memory:');
  const ledger = createUsageLedger(db, undefined, budgetLimit);
  const trace = createToolTrace(db);
  const channels = createChannelWhitelist(db);
  channels.add('server', 'channel');
  const client = new EventEmitter();
  client.user = { id: 'alya' };
  const router = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key',
    chatModel: deepInfraChatRoute, visionModel: geminiVisionRoute, visionEnabled };
  const blocked = [];
  const stop = registerChat(client, {
    allowedGuildIds: new Set(['server']), channels, ledger, captionCache: createCaptionCache(db),
    router,
    soul: 'Cậu là Alya. Xưng “tớ”.',
    guard: useGuard ? createGuard(createRouterClient(router), ledger, deepInfraChatRoute) : undefined,
    onBlocked: event => blocked.push(event),
    routerTools,
    trace,
  });
  t.after(async () => {
    await stop();
    db.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const replies = new EventEmitter();
  const followups = [];
  const history = new Map();
  const fetches = [];
  const channel = {
    async send(data) {
      followups.push(data);
      return { createdTimestamp: Date.now() };
    },
    messages: {
      fetch: async (options) => {
        fetches.push(options);
        if (options.limit === 100) {
          return new Map([...history.entries()].filter(([id]) => BigInt(id) < BigInt(options.before)));
        }
        return options.message ? history.get(options.message) : new Map([
          ['25', history.get('25')],
          ['20', history.get('20')],
        ].filter(([, message]) => message));
      },
    },
  };

  function makeMessage(id, senderId, displayName, content, options = {}) {
    const { parent, mentioned, bot = false } = options;
    const message = {
      id, channel, guildId: 'server', channelId: 'channel', attachments: options.attachments ?? new Map(),
      components: options.components ?? [],
      createdTimestamp: Date.parse('2026-11-30T17:05:00Z'),
      author: { id: senderId, bot },
      member: { displayName },
      content,
      inGuild: () => true,
      type: parent ? MessageType.Reply : MessageType.Default,
      reference: parent ? { channelId: 'channel', guildId: 'server', messageId: parent.id } : null,
      mentions: { users: new Set(mentioned ? ['alya'] : []), repliedUser: parent?.author ?? null },
      reply: async (data) => replies.emit('reply', data),
    };
    history.set(id, message);
    return message;
  }

  const handle = client.listeners(Events.MessageCreate)[0];
  async function expectReply(message) {
    const next = once(replies, 'reply', { signal: AbortSignal.timeout(3_000) });
    await handle(message);
    return (await next)[0];
  }
  return { requests, fetches, makeMessage, handle, expectReply, followups, db, ledger, trace, stop, blocked, peakRequests: () => peakRequests };
}

test('M4 refuses blocked input before generation and checks the reply before Discord delivery', async t => {
  const { makeMessage, expectReply, requests, blocked } = await setup(t, 200, (_index, request) => {
    if (!request.response_format) return { content: 'Mẫu trả lời bị phân loại là 18+.' };
    const { state } = JSON.parse(request.messages[1].content);
    if (state.source === 'reply') return { content: '{"nsfw":0.9}' };
    return { content: JSON.stringify({
      nsfw: state.message.includes('yêu cầu bị cấm') ? 0.6 : 0.01,
      needs_search: 0, wants_image: 0, needs_history: 0,
    }) };
  }, true, true);
  const first = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Yêu cầu bị cấm'.toLowerCase(), { mentioned: true }));
  assert.match(first.content, /18\+/);
  assert.equal(requests.length, 1);
  assert.deepEqual(blocked[0], { guildId: 'server', channelId: 'channel', messageId: '30', stage: 'input' });

  const second = await expectReply(makeMessage('31', 'minh', 'Minh', '<@alya> Cậu thích mèo không?', { mentioned: true }));
  assert.equal(second.content, first.content);
  assert.equal(requests.length, 4);
  assert.equal(blocked[1].stage, 'reply');
  assert.deepEqual(requests[2].body.tools.map(tool => tool.function.name), ['get_calendar_date']);
});

test('M4 retains history for uncertain Vietnamese and uses low reasoning for web intent', async t => {
  const { makeMessage, expectReply, requests } = await setup(t, 200, (_index, request) => {
    if (!request.response_format) return { content: 'Tớ chưa xác minh được thông tin này.' };
    const { state } = JSON.parse(request.messages[1].content);
    return { content: state.source === 'reply' ? '{"nsfw":0.01}' : '{"nsfw":0.01,"needs_search":0.9,"wants_image":0.1,"needs_history":0.4}' };
  }, true, true);
  await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tìm giúp tớ thông tin mới với.', { mentioned: true }));
  const generated = requests[1].body;
  assert.equal(generated.reasoning_effort, 'low');
  assert.ok(generated.tools.some(tool => tool.function.name === 'search_recent_messages'));
  assert.ok(generated.tools.every(tool => tool.function.name !== 'web_search'));
});

test('chat refuses heartbeat changes from regular members before any model call', async t => {
  const { makeMessage, expectReply, requests } = await setup(t);
  const reply = await expectReply(makeMessage('30', 'member', 'Minh', '<@alya> Mỗi 2 phút tóm tắt kênh giúp tớ.', { mentioned: true }));
  assert.match(reply.content, /chỉ admin/);
  assert.deepEqual(requests, []);
});

test('chat attaches a screened generated image to the Discord reply', async t => {
  const buffer = Buffer.from('image-fixture');
  const caption = 'Một chú mèo màu cam.';
  let captionScore = 0.01;
  const routerTools = {
    canSearch: false, canFetch: false, canGenerate: true,
    generate: t.mock.fn(async () => ({ status: 'ok', value: { buffer, mime: 'image/png', name: 'alya.png' } })),
  };
  const { makeMessage, expectReply, blocked } = await setup(t, 200, (_index, request) => {
    if (request.response_format) {
      const { state, questions } = JSON.parse(request.messages[1].content);
      const scores = { ...Object.fromEntries(Object.keys(questions).map(key => [key, key === 'wants_image' ? 0.95 : 0.01])),
        nsfw: state.text === caption ? captionScore : 0.01 };
      return { content: JSON.stringify(scores) };
    }
    if (request.model === geminiVisionRoute) return { content: JSON.stringify({ nsfw: false, caption }) };
    if (request.messages.some(message => message.role === 'tool')) return { content: 'Ảnh mèo của cậu đây.' };
    return { tool_calls: [{ id: 'call-image', type: 'function', function: { name: 'image_generate', arguments: '{"prompt":"một chú mèo màu cam"}' } }] };
  }, true, true, routerTools);
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Vẽ cho tớ ảnh mèo', { mentioned: true }));
  assert.equal(routerTools.generate.mock.callCount(), 1);
  assert.deepEqual(reply.files, [{ attachment: buffer, name: 'alya.png' }]);
  assert.equal(reply.flags, MessageFlags.IsComponentsV2);
  assert.equal(reply.content, undefined);
  const [text, gallery] = reply.components.map(component => component.toJSON());
  assert.equal(text.type, ComponentType.TextDisplay);
  assert.equal(gallery.type, ComponentType.MediaGallery);
  assert.equal(gallery.items[0].media.url, 'attachment://alya.png');
  assert.match(gallery.items[0].description, /chú mèo/);

  captionScore = 0.45;
  const refused = await expectReply(makeMessage('31', 'minh', 'Minh', '<@alya> Vẽ cho tớ ảnh mèo', { mentioned: true }));
  assert.equal(routerTools.generate.mock.callCount(), 2);
  assert.equal(refused.files, undefined);
  assert.equal(refused.components, undefined);
  assert.deepEqual(blocked, [{ guildId: 'server', channelId: 'channel', messageId: '31', stage: 'tool' }]);
});

test('chat gates calls, follows an older reply chain, and includes display names without extra pings', { timeout: 8_000 }, async (t) => {
  const { makeMessage, handle, expectReply, requests, fetches, ledger } = await setup(t, undefined, undefined, true, false, undefined, monthlyLimitPicos);
  const first = makeMessage('10', 'linh', 'Linh', 'Linh mở đầu.');
  const recent = makeMessage('20', 'minh', 'Minh', 'Minh góp ý.');
  const bot = makeMessage('25', 'alya', 'Alya', 'Tớ nghe đây.', { parent: first, bot: true });
  await handle(bot);
  await handle(recent);
  await handle(makeMessage('27', 'nam', 'Nam', 'Reply cho Linh', { parent: first }));
  const mention = makeMessage('30', 'nam', 'Nam', '<@alya> Cậu nghĩ sao?', { mentioned: true, parent: first });
  await handle({ ...mention, guildId: 'outside' });
  await handle({ ...mention, channelId: 'outside' });
  await handle({ ...mention, inGuild: () => false });
  assert.deepEqual(fetches, []);

  const reply = await expectReply(mention);
  assert.deepEqual(reply.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(reply.failIfNotExists, true);
  assert.match(reply.content, /Tớ nhớ rồi/);
  assert.equal(requests.length, 1);
  const [{ body, headers, path }] = requests;
  assert.equal(path, '/v1/chat/completions');
  assert.equal(headers.authorization, 'Bearer test-key');
  assert.equal(headers['x-9router-token-saver'], 'off');
  assert.equal(body.model, 'deepinfra/tencent/Hy4-flash');
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(body.max_tokens, 4_096);
  assert.match(body.messages[0].content, /Cậu là Alya/);
  assert.match(body.messages[0].content, /"date":"2026-12-01","weekday":"Thứ Ba".*"time":"00:05:00"/);
  const transcript = JSON.parse(body.messages[1].content);
  assert.deepEqual(transcript.history.map(({ name }) => name), ['Linh', 'Minh', 'Alya']);
  assert.equal(transcript.history[0].content, first.content);
  assert.equal(transcript.history[2].isAlya, true);
  assert.equal(transcript.message.name, 'Nam');
  assert.equal(transcript.message.content, '@Alya (cậu) Cậu nghĩ sao?');
  assert.equal(transcript.message.replyTo, first.id);
  assert.deepEqual(transcript.replyChain, [first.id]);
  assert.deepEqual(fetches, [
    { before: '30', limit: 20, cache: false },
    { message: '10', cache: false },
  ]);

  await expectReply(makeMessage('31', 'minh', 'Minh', 'Còn cậu?', { parent: bot }));
  assert.equal(requests.length, 2);
  assert.equal(ledger.summary().spent, 2 * 12_620_000);
  assert.equal(ledger.summary().reserved, 0);

  const slots = Math.floor(monthlyLimitPicos / userReplyReservation);
  for (let slot = 0; slot < slots; slot++) {
    ledger.reserveChat('server', 'extra', deepInfraChatRoute, userReplyRequestTokens);
  }
  const overBudget = await expectReply(makeMessage('32', 'linh', 'Linh', '<@alya> ơi', { mentioned: true }));
  assert.equal(overBudget.content, 'Tớ chưa trả lời được lúc này.');
  assert.equal(requests.length, 2);
});

test('chat continues a length-limited reply at the exact break and settles both calls', async t => {
  const { requests, makeMessage, expectReply, ledger } = await setup(t, 200, index => index === 1
    ? { content: 'Tin hiện tại: cậu', finishReason: 'length' }
    : { content: ' có thể đọc bản đầy đủ.' });
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tin hiện tại là gì?', { mentioned: true }));
  assert.equal(reply.content, 'Tin hiện tại: cậu có thể đọc bản đầy đủ.');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.max_tokens, requests[0].body.max_tokens);
  assert.equal(requests[1].body.tools, undefined);
  assert.deepEqual(requests[1].body.messages.at(-2), { role: 'assistant', content: 'Tin hiện tại: cậu' });
  assert.equal(ledger.summary().spent, 2 * 12_620_000);
  assert.equal(ledger.summary().reserved, 0);
});

test('chat keeps the completed reply prefix when the router rejects a continuation', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const { requests, makeMessage, expectReply, ledger } = await setup(t, 200, index => index === 1
    ? { content: 'Bản tin đã cập nhật. Câu này chưa', finishReason: 'length' }
    : { statusCode: 503 });
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tin hiện tại là gì?', { mentioned: true }));
  assert.equal(reply.content, 'Bản tin đã cập nhật.\n\n(còn tiếp, hỏi thêm nếu cần)');
  assert.equal(requests.length, 2);
  assert.equal(ledger.summary().spent, 12_620_000 + userReplyReservation);
  assert.equal(ledger.summary().reserved, 0);
  assert.equal(warning.mock.callCount(), 1);
  assert.match(warning.mock.calls[0].arguments.join(' '), /HTTP 503/);
});

test('chat keeps a closed code block when the router rejects a continuation', async t => {
  t.mock.method(console, 'warn', () => {});
  const block = 'Đây là script:\n```js\nconsole.log(1);\n```';
  const { requests, makeMessage, expectReply } = await setup(t, 200, index => index === 1
    ? { content: `${block}\n\nGiải thích: hàm này`, finishReason: 'length' }
    : { statusCode: 503 });
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Viết script.', { mentioned: true }));
  assert.equal(requests.length, 2);
  assert.equal(reply.content, `${block}\n\n(còn tiếp, hỏi thêm nếu cần)`);
});

test('chat closes an interrupted code block when the router rejects a continuation', async t => {
  t.mock.method(console, 'warn', () => {});
  const code = 'Đây là script:\n````py\nif True:\n    print(1)\n';
  const { requests, makeMessage, expectReply } = await setup(t, 200, index => index === 1
    ? { content: `${code}p`, finishReason: 'length' }
    : { statusCode: 503 });
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Viết script.', { mentioned: true }));
  assert.equal(requests.length, 2);
  assert.equal(reply.content, code + '````\n\n(còn tiếp, hỏi thêm nếu cần)');
});

test('chat sends complete sentences and a notice when the continuation cannot reserve budget', async t => {
  const { db, ledger, requests, makeMessage, expectReply } = await setup(t, 200, (_index, request) => {
    if (!request.response_format) return { content: 'Bản tin đã cập nhật.\n\n1. Đường đã thông\n2. Tin hiện tại: cậu', finishReason: 'length' };
    const { questions } = JSON.parse(request.messages[1].content);
    return { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, 0]))) };
  }, true, true, undefined, monthlyLimitPicos);
  db.prepare("INSERT INTO usage_ledger (month, created_at, status, cost_picos) VALUES (?, 0, 'settled', ?)")
    .run(ledger.summary().month, monthlyLimitPicos - userReplyReservation - 12_620_000);
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tin hiện tại là gì?', { mentioned: true }));
  assert.equal(reply.content, 'Bản tin đã cập nhật.\n\n1. Đường đã thông\n\n(còn tiếp, hỏi thêm nếu cần)');
  assert.equal(requests.filter(({ body }) => !body.response_format).length, 1);
  assert.equal(JSON.parse(requests.at(-1).body.messages[1].content).state.text, 'Bản tin đã cập nhật.\n\n1. Đường đã thông');
  assert.equal(ledger.summary().spent, monthlyLimitPicos - userReplyReservation + 2 * 12_620_000);
  assert.equal(ledger.summary().reserved, 0);
});

test('chat drops the unfinished sentence when a continuation makes no progress', async t => {
  const { requests, makeMessage, expectReply } = await setup(t, 200, index =>
    ({ content: index === 1 ? 'Bản tin đã cập nhật. Tin hiện tại: cậu' : null, finishReason: 'length' }));
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tin hiện tại là gì?', { mentioned: true }));
  assert.equal(requests.length, 2);
  assert.equal(reply.content, 'Bản tin đã cập nhật.\n\n(còn tiếp, hỏi thêm nếu cần)');
});

test('chat sends the limit reply when budget prevents screening an incomplete reply', async t => {
  const { db, ledger, requests, makeMessage, expectReply, followups } = await setup(t, 200, (_index, request) => {
    if (!request.response_format) {
      return {
        content: 'Bản tin đã cập nhật. Câu này chưa', finishReason: 'length',
        usage: { prompt_tokens: 1_048_576, completion_tokens: 4_096 },
      };
    }
    const { questions } = JSON.parse(request.messages[1].content);
    return { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, 0]))) };
  }, true, true, undefined, monthlyLimitPicos);
  db.prepare("INSERT INTO usage_ledger (month, created_at, status, cost_picos) VALUES (?, 0, 'settled', ?)")
    .run(ledger.summary().month, monthlyLimitPicos - userReplyReservation - 12_620_000);
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tin hiện tại là gì?', { mentioned: true }));
  assert.equal(reply.content, 'Tớ chưa trả lời được lúc này.');
  assert.deepEqual(followups, []);
  assert.equal(requests.length, 2);
  assert.equal(ledger.summary().spent, monthlyLimitPicos);
});

test('chat continues until all seven Vietnamese summary bullets are complete', async t => {
  const bullets = ['Mưa đã ngớt.', 'Đường đã thông.', 'Chợ đã mở.', 'Điện đã có lại.',
    'Trường sẽ mở cửa vào thứ Hai.', 'Xe buýt đã chạy trở lại.', 'Bản tin tiếp theo sẽ lên vào buổi tối.'];
  const summary = bullets.map(line => `- ${line}`).join('\n');
  const pieces = summary.match(/[\s\S]{1,31}/g);
  const { requests, makeMessage, expectReply } = await setup(t, 200, index =>
    ({ content: pieces[index - 1], finishReason: index < pieces.length ? 'length' : 'stop' }));
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tóm tắt 7 gạch đầu dòng.', { mentioned: true }));
  assert.equal(reply.content, summary);
  assert.ok(pieces.length > 4);
  assert.equal(requests.length, pieces.length);
});

test('chat settles the estimated cost when the router fails', { timeout: 8_000 }, async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const { makeMessage, handle, requests, ledger, stop } = await setup(t, 503);
  const message = makeMessage('30', 'nam', 'Nam', '<@alya> ơi', { mentioned: true });
  message.reply = t.mock.fn();
  await handle(message);
  await stop();
  assert.equal(requests.length, 1);
  assert.equal(message.reply.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(ledger.summary().spent, userReplyReservation);
  assert.equal(ledger.summary().reserved, 0);
});

test('Alya phrases the weekday using current Discord clock data across local midnight', { timeout: 8_000 }, async (t) => {
  const { makeMessage, expectReply, requests, ledger } = await setup(t, 200, (_round, body) => {
    const result = body.messages.find(message => message.role === 'tool');
    if (!result) return { tool_calls: [{ id: 'clock', type: 'function', function: { name: 'get_local_time', arguments: '{}' } }] };
    const facts = JSON.parse(result.content);
    assert.deepEqual(facts, { status: 'ok', data: { date: '2026-12-01', weekday: 'Thứ Ba', timeZone: 'Asia/Ho_Chi_Minh', time: '00:05:00' } });
    return { content: 'Qua nửa đêm rồi, thứ Ba nha cậu!' };
  });
  makeMessage('20', 'alya', 'Alya', 'Hôm nay là thứ Sáu, 19/9/2025.', { bot: true });
  const call = makeMessage('30', 'nam', 'Nam', '<@alya> nay là thứ mấy', { mentioned: true });
  assert.equal((await expectReply(call)).content, 'Qua nửa đêm rồi, thứ Ba nha cậu!');
  assert.equal(requests.length, 2);
  assert.equal(ledger.summary().reserved, 0);
});

test('chat runs only registered tools with valid args and charges every completion', { timeout: 8_000 }, async (t) => {
  function callTool(id, name, args) {
    return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
  }
  const tools = [
    callTool('calendar', 'get_calendar_date', { day_offset: 1 }),
    callTool('search', 'search_recent_messages', { query: 'Ga Mây' }),
    callTool('wrong-scope', 'search_recent_messages', { query: 'Ga Mây', channel_id: 'outside' }),
    callTool('unknown', 'another_tool', {}),
  ];
  const { makeMessage, expectReply, requests, fetches, ledger, trace } = await setup(t, 200, (round) =>
    round === 1 ? { content: null, tool_calls: tools } : { content: 'Ga Mây, ngày thứ tư.' });

  makeMessage('10', 'linh', 'Linh', 'Chỗ hẹn là Ga Mây.');
  const trigger = makeMessage('30', 'nam', 'Nam', '<@alya> hẹn ở đâu và mai là thứ mấy?', { mentioned: true });
  assert.equal((await expectReply(trigger)).content, 'Ga Mây, ngày thứ tư.');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body.tools.map(tool => tool.function.name), ['get_calendar_date', 'get_local_time', 'search_recent_messages']);
  assert.deepEqual(requests[1].body.tools, requests[0].body.tools);
  const toolMessages = requests[1].body.messages.filter(({ role }) => role === 'tool');
  assert.deepEqual(toolMessages.map(message => message.tool_call_id), ['calendar', 'search', 'wrong-scope', 'unknown']);
  assert.deepEqual(JSON.parse(toolMessages[0].content), {
    status: 'ok', data: { date: '2026-12-02', weekday: 'Thứ Tư', timeZone: 'Asia/Ho_Chi_Minh' },
  });
  assert.match(JSON.parse(toolMessages[1].content).data.matches[0].content, /Ga Mây/);
  assert.equal(JSON.parse(toolMessages[2].content).code, 'invalid_args');
  assert.equal(JSON.parse(toolMessages[3].content).code, 'denied');
  assert.deepEqual(fetches.filter(options => options.limit === 100), [
    { before: '30', limit: 100, cache: false },
  ]);
  assert.equal(ledger.summary().spent, 2 * 12_620_000);
  assert.equal(ledger.summary().reserved, 0);
  const rows = trace.recent({ guildId: 'server', channelId: 'channel' });
  assert.deepEqual(rows.map(({ tool, outcome }) => [tool, outcome]), [
    ['unregistered', 'denied'], ['search_recent_messages', 'error'], ['search_recent_messages', 'ok'], ['get_calendar_date', 'ok'],
  ]);
  assert.ok(rows.every(row => Number.isSafeInteger(row.durationMs) && !JSON.stringify(row).includes('Ga Mây')));
});

test('interleaved replies identify the correct clarification and a standalone question starts a new request', async t => {
  const { makeMessage, expectReply, requests } = await setup(t);
  const first = makeMessage('10', 'linh', 'Linh', 'Tìm quán ở Hà Nội.');
  const question = makeMessage('11', 'alya', 'Alya', '', { parent: first, bot: true,
    components: [{ type: ComponentType.Container, components: [{ type: ComponentType.TextDisplay, content: 'Chọn khu nào?\n1. Tây Hồ\n2. Cầu Giấy' }] }] });
  const second = makeMessage('20', 'minh', 'Minh', 'Chọn chỗ ăn tối.');
  const other = makeMessage('25', 'alya', 'Alya', '1. Phở\n2. Bún', { parent: second, bot: true });
  await expectReply(makeMessage('30', 'linh', 'Linh', '2', { parent: question }));
  await expectReply(makeMessage('31', 'minh', 'Minh', '2', { parent: other }));
  await expectReply(makeMessage('32', 'nam', 'Nam', '<@alya> 47 ngày nữa là thứ mấy?', { mentioned: true }));
  const transcripts = requests.map(({ body }) => JSON.parse(body.messages[1].content));
  assert.deepEqual(transcripts.map(item => item.replyChain), [['11', '10'], ['25', '20'], []]);
  assert.deepEqual(transcripts.map(item => item.message.senderId), ['linh', 'minh', 'nam']);
  assert.match(transcripts[0].history.find(item => item.messageId === '11').content, /Cầu Giấy/);
  assert.match(requests[2].body.messages[0].content, /trả lời câu mới/);
});

test('chat replies to the triggering message with clarify and skips later tools in the batch', async t => {
  const search = t.mock.fn();
  const routerTools = { canSearch: true, canFetch: false, canGenerate: false, search };
  const question = 'Cậu muốn tìm sự kiện ở thành phố nào?';
  const { makeMessage, expectReply, requests } = await setup(t, 200, (_round, body) => {
    if (body.response_format) {
      const { questions } = JSON.parse(body.messages[1].content);
      const scores = Object.fromEntries(Object.keys(questions).map(key => [key, key === 'needs_search' ? 0.95 : 0.01]));
      return { content: JSON.stringify(scores) };
    }
    return { tool_calls: [
      { id: 'clarify', type: 'function', function: { name: 'clarify', arguments: JSON.stringify({ question }) } },
      { id: 'later', type: 'function', function: { name: 'web_search', arguments: '{"query":"sự kiện"}' } },
    ] };
  }, true, true, routerTools);
  const trigger = makeMessage('30', 'linh', 'Linh', '<@alya> Tìm sự kiện hôm nay giúp tớ.', { mentioned: true });
  const reply = await expectReply(trigger);
  assert.equal(reply.content, question);
  assert.equal(reply.failIfNotExists, true);
  assert.equal(search.mock.callCount(), 0);
  assert.equal(requests.filter(({ body }) => !body.response_format).length, 1);
});

for (const [mode, routerTools] of [
  ['without research tools', undefined],
  ['with web search disabled', { canSearch: false, canFetch: false, canGenerate: false }],
]) {
  test(`chat drops citations from replies ${mode}`, async t => {
    const { makeMessage, expectReply, requests } = await setup(t, 200, (_index, body) => {
      if (body.response_format) {
        const { questions } = JSON.parse(body.messages[1].content);
        return { content: JSON.stringify(Object.fromEntries(Object.keys(questions)
          .map(key => [key, key === 'needs_search' ? 0.95 : 0.01]))) };
      }
      return { content: 'Tớ chưa xác minh được tin mới nhất về thị trường AI [S1]. Nếu cậu dán link, tớ sẽ đọc giúp.' };
    }, true, true, routerTools);
    const trigger = makeMessage('30', 'linh', 'Linh', '<@alya> bạn hãy search giúp tôi thông tin về thị trường ai gần đây đi', { mentioned: true });
    const reply = await expectReply(trigger);
    assert.equal(reply.content, 'Tớ chưa xác minh được tin mới nhất về thị trường AI. Nếu cậu dán link, tớ sẽ đọc giúp.');
    const model = requests.filter(({ body }) => !body.response_format);
    assert.equal(model.length, 1);
    assert.ok(!model[0].body.tools.some(tool => tool.function.name === 'web_search'));
  });
}

test('the model looks up an unfamiliar term without a web intent flag and cites verified search evidence', async t => {
  const routerTools = {
    canSearch: true, canFetch: true, canGenerate: false,
    search: t.mock.fn(async () => ({ status: 'ok', value: [
      { title: 'Tài liệu mẫu', url: 'https://example.com/tin', snippet: 'Lumivector là công cụ dựng biểu đồ.' },
    ] })),
    fetch: async () => ({ status: 'unavailable' }),
  };
  const call = (name, args) => ({ tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const { makeMessage, expectReply, trace, requests } = await setup(t, 200, (_index, request) => {
    if (request.response_format) {
      const { questions } = JSON.parse(request.messages[1].content);
      return { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, 0.01]))) };
    }
    const results = request.messages.filter(message => message.role === 'tool');
    if (!results.length) {
      assert.match(request.messages[0].content, /tự gọi web_search khi chưa chắc/);
      assert.match(request.messages[0].content, /Web:\n- web_search: .+\n- web_extract: /);
      assert.match(JSON.parse(request.messages[1].content).message.content, /Lumivector là gì/);
      assert.ok(request.tools.some(tool => tool.function.name === 'web_search'));
      return call('web_search', { query: 'Lumivector' });
    }
    if (results.length === 1) return call('web_extract', { urls: ['https://example.com/tin'] });
    assert.equal(JSON.parse(results[1].content).status, 'error');
    return { content: 'Lumivector là công cụ dựng biểu đồ [S1]. Tớ chưa có thông tin khác [S3]. [S99]' };
  }, true, true, routerTools);
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Lumivector là gì?', { mentioned: true }));
  assert.match(reply.content, /dựng biểu đồ\. Tớ chưa có thông tin khác\.\n\n-# Nguồn: \[Tài liệu mẫu\]\(https:\/\/example.com\/tin\)$/);
  assert.doesNotMatch(reply.content, /S99/);
  assert.equal(reply.content, 'Lumivector là công cụ dựng biểu đồ. Tớ chưa có thông tin khác.\n\n-# Nguồn: [Tài liệu mẫu](https://example.com/tin)');
  assert.equal(routerTools.search.mock.callCount(), 1);
  const toolNames = requests.find(item => item.body.tools).body.tools.map(tool => tool.function.name);
  assert.ok(toolNames.includes('web_search'));
  assert.ok(!toolNames.includes('skill_view'));
  assert.deepEqual(trace.recent({ guildId: 'server', channelId: 'channel' }).map(row => [row.tool, row.outcome]),
    [['web_extract', 'error'], ['web_search', 'ok']]);
});

test('chat stops an uncited research continuation and sends the verified source list', async t => {
  const routerTools = {
    canSearch: true, canFetch: false, canGenerate: false,
    search: async () => ({ status: 'ok', value: [{ title: 'Tài liệu mẫu', url: 'https://example.com/tin' }] }),
  };
  const { makeMessage, expectReply, requests } = await setup(t, 200, (_index, body) => {
    if (body.response_format) {
      const { questions } = JSON.parse(body.messages[1].content);
      return { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, 0.01]))) };
    }
    if (body.messages.at(-1).role === 'tool') return { content: 'Đoạn chưa dẫn nguồn', finishReason: 'length' };
    if (body.messages.at(-2)?.role === 'assistant') return { content: ' không cần yêu cầu tiếp.' };
    return { tool_calls: [{ id: 'search', type: 'function', function: { name: 'web_search', arguments: '{"query":"tin hôm nay"}' } }] };
  }, true, true, routerTools);
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Tìm tin hôm nay.', { mentioned: true }));
  assert.equal(requests.filter(({ body }) => !body.response_format).length, 2);
  assert.equal(reply.content, 'Tớ tìm được các nguồn sau để cậu đối chiếu.\n- [Tài liệu mẫu](https://example.com/tin)');
});

test('a greeting uses zero tools when both web providers are ready', async t => {
  const routerTools = { canSearch: true, canFetch: true, search: t.mock.fn(), fetch: t.mock.fn() };
  const { makeMessage, expectReply, requests, trace } = await setup(t, 200, (_index, request) => {
    if (request.response_format) {
      const { questions } = JSON.parse(request.messages[1].content);
      return { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, 0.01]))) };
    }
    assert.match(request.messages[0].content, /Lời chào và chat xã giao không cần tra cứu/);
    assert.ok(request.tools.some(tool => tool.function.name === 'web_search'));
    assert.ok(request.tools.some(tool => tool.function.name === 'web_extract'));
    assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
    return { content: 'Chào cậu!' };
  }, true, true, routerTools);
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Chào Alya!', { mentioned: true }));
  assert.equal(reply.content, 'Chào cậu!');
  assert.equal(requests.filter(({ body }) => !body.response_format).length, 1);
  assert.deepEqual(trace.recent({ guildId: 'server', channelId: 'channel' }), []);
  assert.equal(routerTools.search.mock.callCount(), 0);
  assert.equal(routerTools.fetch.mock.callCount(), 0);
});

function imageFiles(count, signature = 'old') {
  return new Map(Array.from({ length: count }, (_, index) => {
    const id = String(100 + index);
    return [id, {
      name: `photo-${index + 1}.png`,
      contentType: 'image/png',
      url: `https://cdn.discordapp.com/attachments/501/${id}/photo-${index + 1}.png?ex=${signature}`,
    }];
  }));
}

test('chat sends one direct image and describes every secondary image once', { timeout: 8_000 }, async (t) => {
  const { makeMessage, expectReply, requests, ledger, peakRequests } = await setup(t, 200, (_round, body) => {
    const parts = body.messages[1].content;
    if (parts[0].text === 'Mô tả ảnh đính kèm.') {
      const file = new URL(parts[1].image_url.url).pathname.split('/').at(-1);
      return { content: JSON.stringify({ caption: `Đã đọc ${file}` }) };
    }
    return { content: 'Tớ đã xem ảnh.' };
  });

  const one = makeMessage('30', 'nam', 'Nam', '<@alya> xem ảnh này', { mentioned: true, attachments: imageFiles(1) });
  await expectReply(one);
  assert.equal(requests.length, 1);
  const alone = requests[0].body.messages[1].content;
  assert.deepEqual(alone.map(({ type }) => type), ['text', 'image_url']);
  assert.equal(JSON.parse(alone[0].text).images.items[0].status, 'primary');

  const four = makeMessage('31', 'linh', 'Linh', '<@alya> cả bốn ảnh thì sao?', { mentioned: true, attachments: imageFiles(4) });
  await expectReply(four);
  assert.equal(requests.length, 5);
  for (const request of requests) {
    assert.equal(request.body.model, geminiVisionRoute);
    assert.equal(request.body.max_tokens, request.body.messages[1].content[0].text === 'Mô tả ảnh đính kèm.' ? 512 : 4_096);
    assert.equal(request.body.messages[1].content.filter(({ type }) => type === 'image_url').length, 1);
  }
  const multi = requests.at(-1).body.messages[1].content;
  assert.match(multi[1].image_url.url, /photo-1\.png/);
  assert.deepEqual(JSON.parse(multi[0].text).images.items, [
    { number: 1, name: 'photo-1.png', status: 'primary' },
    { number: 2, name: 'photo-2.png', status: 'described', caption: 'Đã đọc photo-2.png' },
    { number: 3, name: 'photo-3.png', status: 'described', caption: 'Đã đọc photo-3.png' },
    { number: 4, name: 'photo-4.png', status: 'described', caption: 'Đã đọc photo-4.png' },
  ]);
  // The three secondary captions run together within the process-wide AI request limit (AI_MAX_CONCURRENT_REQUESTS, default 4).
  assert.equal(peakRequests(), 3);

  const renewed = makeMessage('32', 'minh', 'Minh', '<@alya> so lại ảnh đi', { mentioned: true, attachments: imageFiles(4, 'new') });
  await expectReply(renewed);
  assert.equal(requests.length, 6);
  assert.match(requests.at(-1).body.messages[1].content[1].image_url.url, /ex=new$/);
  assert.equal(ledger.summary().spent, 6 * 80_000_000);
});

test('a recent image is sent to the model only when it requests that image', { timeout: 8_000 }, async (t) => {
  const { makeMessage, expectReply, requests } = await setup(t, 200, (round) => {
    if (round === 1) return { content: null, tool_calls: [{
      id: 'old-image', type: 'function', function: {
        name: 'inspect_message_images', arguments: '{"message_id":"20"}',
      },
    }] };
    if (round === 2) return { content: '{"caption":"Một chiếc ô màu đỏ."}' };
    return { content: 'Ảnh của Linh có một chiếc ô đỏ.' };
  });

  makeMessage('20', 'linh', 'Linh', 'Ảnh của tớ đây.', { attachments: imageFiles(1) });
  const trigger = makeMessage('30', 'nam', 'Nam', '<@alya> ảnh Linh gửi lúc nãy có gì?', { mentioned: true });
  assert.equal((await expectReply(trigger)).content, 'Ảnh của Linh có một chiếc ô đỏ.');
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(request => request.body.model), [deepInfraChatRoute, geminiVisionRoute, deepInfraChatRoute]);
  assert.equal(typeof requests[0].body.messages[1].content, 'string');
  assert.match(requests[1].body.messages[1].content[1].image_url.url, /photo-1\.png/);
  const result = requests[2].body.messages.find(({ role }) => role === 'tool');
  assert.deepEqual(JSON.parse(result.content), { status: 'ok', data: { messageId: '20', images: [
    { number: 1, name: 'photo-1.png', status: 'described', caption: 'Một chiếc ô màu đỏ.' },
  ] } });
});

test('an unverified vision route receives only text and marks the image unavailable', { timeout: 8_000 }, async (t) => {
  const { makeMessage, expectReply, requests } = await setup(t, 200, undefined, false);
  const trigger = makeMessage('30', 'nam', 'Nam', '<@alya> xem ảnh', { mentioned: true, attachments: imageFiles(1) });
  await expectReply(trigger);
  assert.equal(requests.length, 1);
  const content = requests[0].body.messages[1].content;
  assert.equal(typeof content, 'string');
  assert.deepEqual(JSON.parse(content).images.items, [{ number: 1, name: 'photo-1.png', status: 'unavailable' }]);
  assert.equal(requests[0].body.tools.some(tool => tool.function.name === 'inspect_message_images'), false);
});

test('reply splitting respects the Discord limit and preserves Unicode characters', () => {
  const content = 'a'.repeat(1_999) + '🌸' + 'b'.repeat(2_010);
  const chunks = splitDiscordReply(content);
  assert.ok(chunks.every((chunk) => chunk.length <= 2_000));
  assert.equal(chunks[0].length, 1_999);
  assert.ok(chunks[1].startsWith('🌸'));
  assert.equal(chunks.join(''), content);
});

test('chat sends only the first chunk as a reply and preserves links without showing previews', async t => {
  const first = 'Bản tin đã cập nhật. '.repeat(90).trimEnd() + '\n\n';
  const link = '[Nguồn tham khảo](' + 'https://example.org/' + 'a'.repeat(230) + ')';
  const second = `- ${link}\n- Đọc thêm tại https://example.org/ban-tin.`;
  const { expectReply, makeMessage, followups } = await setup(t, 200, () => ({ content: first + second }));
  const reply = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Cho tớ bản tin.', { mentioned: true }));
  assert.equal(reply.content, first);
  assert.equal(reply.failIfNotExists, true);
  assert.equal(reply.flags, undefined);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].content, second);
  assert.equal(followups[0].failIfNotExists, undefined);
  assert.equal(followups[0].flags, MessageFlags.SuppressEmbeds);
  assert.ok([reply, ...followups].every(message => message.content.length <= 2_000));
});

test('reply splitting closes and reopens long fenced code blocks', () => {
  const code = 'console.log("Xin chào");\n'.repeat(155);
  const content = '```js\n' + code + '```';
  const chunks = splitDiscordReply(content);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 2_000 && chunk.startsWith('```js\n') && chunk.endsWith('\n```')));
  assert.equal(chunks.map(chunk => chunk.slice(6, -3)).join(''), code);
});

test('reply splitting avoids empty code blocks at opening and closing fence boundaries', () => {
  const prose = 'a'.repeat(1989) + '\n';
  const shortBlock = '```js\n' + 'x'.repeat(20) + '\n```';
  assert.deepEqual(splitDiscordReply(prose + shortBlock), [prose, shortBlock]);

  const longCode = 'x'.repeat(1990);
  const chunks = splitDiscordReply('```js\n' + longCode + '\n````');
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.includes('x') && chunk.length <= 2_000));
  assert.equal(chunks.join('').match(/x/g)?.length, longCode.length);
});

test('chat stops continuing once ten messages are full and ends delivery after a complete bullet', async t => {
  const firstNine = Array.from({ length: 9 }, (_, index) => `Mục ${index + 1}. ${'a'.repeat(1900)}.\n\n`);
  const lastBullet = `- ${'a'.repeat(1945)}`;
  const tenth = `${lastBullet}\n- ${'b'.repeat(45)}`;
  const pieces = [firstNine.join(''), tenth + '\n\nMục này chưa được gửi.'];
  const { expectReply, makeMessage, followups, requests, stop } = await setup(t, 200, index =>
    index <= pieces.length ? { content: pieces[index - 1], finishReason: 'length' } : { content: 'Không cần gọi nữa.' });
  const first = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Viết bản tin dài.', { mentioned: true }));
  await stop();
  const sent = [first, ...followups].map(message => message.content);
  assert.deepEqual(requests.map(({ body }) => body.max_tokens), [4_096, 4_096]);
  assert.equal(sent.length, 10);
  assert.ok(sent.every(chunk => chunk.length <= 2_000));
  assert.deepEqual(sent.slice(0, 9), firstNine);
  assert.equal(sent[9], `${lastBullet}\n\n(còn tiếp, hỏi thêm nếu cần)`);
});

test('chat keeps a closed code block when delivery reaches ten messages', async t => {
  const firstNine = `Mục ${'a'.repeat(1900)}.\n\n`.repeat(9);
  const block = 'Đây là script:\n```js\n' + 'x'.repeat(1920) + '\n```';
  const content = `${firstNine}${block}\n\nGiải thích: ${'b '.repeat(1000)}`;
  const { expectReply, makeMessage, followups, stop } = await setup(t, 200, () => ({ content }));
  const first = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Viết script.', { mentioned: true }));
  await stop();
  const sent = [first, ...followups].map(message => message.content);
  assert.equal(sent.length, 10);
  assert.ok(sent.every(chunk => chunk.length <= 2_000));
  assert.equal(sent[9], `${block}\n\n(còn tiếp, hỏi thêm nếu cần)`);
});

test('chat closes an interrupted code block when delivery reaches ten messages', async t => {
  const firstNine = `Mục ${'a'.repeat(1900)}.\n\n`.repeat(9);
  const code = 'Đây là script:\n````py\n' + 'x'.repeat(1920) + '\n';
  const content = `${firstNine}${code}${'y'.repeat(45)}\n${'z '.repeat(1000)}`;
  const { expectReply, makeMessage, followups, stop } = await setup(t, 200, () => ({ content }));
  const first = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Viết script.', { mentioned: true }));
  await stop();
  const sent = [first, ...followups].map(message => message.content);
  assert.equal(sent.length, 10);
  assert.ok(sent.every(chunk => chunk.length <= 2_000));
  assert.equal(sent[9], code + '````\n\n(còn tiếp, hỏi thêm nếu cần)');
});

test('reply splitting keeps a short leading line with the start of a long next line', () => {
  const first = 'Ghi chú\n';
  const content = first + 'Bản tin đã được cập nhật. '.repeat(100);
  const chunks = splitDiscordReply(content);
  assert.ok(chunks[0].startsWith(first) && chunks[0].length > first.length);
  assert.equal(chunks.join(''), content);
});

test('reply splitting keeps a bullet and its source together when they fit in the next message', () => {
  const first = '- Bản tin ngắn đã cập nhật.\n';
  const second = '- ' + 'word '.repeat(392) + '[Nguồn](https://example.org/ban-tin)';
  assert.ok(first.length + second.length > 2_000 && second.length <= 2_000);
  assert.deepEqual(splitDiscordReply(first + second), [first, second]);
});

test('reply splitting stays within the Discord limit around a padded closing fence', () => {
  const ticks = '`'.repeat(600);
  const code = 'x'.repeat(1500);
  const chunks = splitDiscordReply(`${ticks}\n${code}\n${ticks}${' '.repeat(1100)}\nSau đoạn mã.`);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 2_000));
  assert.equal(chunks.join('').match(/x/g)?.length, code.length);
  assert.ok(chunks.at(-1).endsWith('Sau đoạn mã.'));
});

test('a long sourced reply keeps the source footer in its last message within the cap', async t => {
  const NL = String.fromCharCode(10);
  const routerTools = {
    canSearch: true, canFetch: false, canGenerate: false,
    search: async () => ({ status: 'ok', value: [{ title: 'Tài liệu mẫu', url: 'https://example.com/tin', snippet: 'Lumivector dựng biểu đồ.' }] }),
  };
  const long = Array.from({ length: 30 }, (_, index) => `Đoạn ${index + 1}: ${'chi tiết '.repeat(90)}[S1].`).join(NL + NL);
  const { makeMessage, expectReply, followups, stop } = await setup(t, 200, (_index, request) => {
    if (request.response_format) {
      const { questions } = JSON.parse(request.messages[1].content);
      return { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, key === 'needs_search' ? 0.95 : 0.01]))) };
    }
    if (!request.messages.some(message => message.role === 'tool')) {
      return { tool_calls: [{ id: 'search', type: 'function', function: { name: 'web_search', arguments: '{"query":"Lumivector"}' } }] };
    }
    return { content: long };
  }, true, true, routerTools);
  const first = await expectReply(makeMessage('30', 'linh', 'Linh', '<@alya> Lumivector là gì, giải thích thật chi tiết?', { mentioned: true }));
  await stop();
  const messages = [first, ...followups].map(message => message.content);
  assert.equal(messages.length, 10, 'the reply is capped at ten messages');
  assert.ok(messages.at(-1).includes('-# Nguồn: [Tài liệu mẫu](https://example.com/tin)'), 'the last message keeps the sources');
  assert.ok(messages.at(-2).includes('(còn tiếp'), 'the body is marked as cut');
  assert.equal(messages.join(NL).split('https://example.com/tin').length - 1, 1, 'the source appears once');
});
