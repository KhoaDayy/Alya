import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { ButtonStyle, ChannelType, ComponentType, DiscordAPIError, Events, MessageFlags, MessageType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute } from '../dist/budget/pricing.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { createDiscordActionStore } from '../dist/db/discord-actions.js';
import { createHeartbeatManager } from '../dist/heartbeat/manage.js';
import { createHeartbeatStore } from '../dist/heartbeat/store.js';
import { openDatabase } from '../dist/db/database.js';
import { registerChat } from '../dist/discord/chat.js';
import { componentReplyText } from '../dist/discord/reply-presentation.js';
import { createUiInteractions, sendUiCard } from '../dist/discord/ui-interactions.js';
import { createGuard } from '../dist/llm/guard.js';
import { createRouterClient } from '../dist/providers/9router/client.js';
import { defineClarifyTool } from '../dist/tools/clarify.js';
import { parseUiCustomId, renderChosen, renderUiReply, renderUiText, uiCustomId } from '../dist/ui/render.js';
import { clarifyUi, validateUi } from '../dist/ui/schema.js';
import { createUiStateStore } from '../dist/ui/state.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';

const card = (text, options) => ({ kind: 'clarify', blocks: [{ kind: 'text', text }, { kind: 'choices', options }] });
const binding = { guildId: 'server', channelId: 'channel', userId: 'linh' };
const click = (overrides = {}) => ({ ...binding, messageId: 'card', ...overrides });
const json = component => component.toJSON();

test('the validator accepts minimal cards and rejects anything Discord or the layout cannot show', () => {
  assert.deepEqual(validateUi(card(' Chọn nhé ', [' A ', 'B'])), card('Chọn nhé', ['A', 'B']));
  for (const input of [
    card('Q', ['only one']),
    card('Q', ['A', 'B', 'C', 'D', 'E']),
    card('Q', ['A', 'a']),
    card('Q', ['A', 'x'.repeat(81)]),
    card('Q', ['A', 'two\nlines']),
    card('', ['A', 'B']),
    card('x'.repeat(4_001), ['A', 'B']),
    { kind: 'clarify', blocks: [{ kind: 'choices', options: ['A', 'B'] }] },
    { kind: 'clarify', blocks: [{ kind: 'text', text: 'Q', custom_id: 'alya:pin:confirm:x' }] },
    { kind: 'clarify', blocks: [{ kind: 'raw', components: [] }] },
    { kind: 'clarify', blocks: [], flags: 32768 },
    { kind: 'dashboard', blocks: [{ kind: 'text', text: 'Q' }] },
    { blocks: [{ kind: 'text', text: 'Q' }] },
  ]) assert.equal(validateUi(input), undefined, JSON.stringify(input).slice(0, 80));
});

test('a clarify reply becomes a card only when its text still lists exactly the given options', async () => {
  let saved;
  const tool = defineClarifyTool((...args) => { saved = args; });
  await tool.execute('{"question":"Cậu muốn tìm ở thành phố nào?","options":["Hà Nội","Đà Nẵng"]}');
  const [text, options] = saved;
  assert.equal(text, 'Cậu muốn tìm ở thành phố nào?\n1. Hà Nội\n2. Đà Nẵng');
  assert.deepEqual(clarifyUi(text, options), card('Cậu muốn tìm ở thành phố nào?', ['Hà Nội', 'Đà Nẵng']));
  assert.deepEqual(clarifyUi(`${text}\n\nTớ chưa ghi được điều này vào bộ nhớ.`, options),
    card('Cậu muốn tìm ở thành phố nào?\n\nTớ chưa ghi được điều này vào bộ nhớ.', ['Hà Nội', 'Đà Nẵng']));
  assert.equal(clarifyUi('Một câu trả lời khác.', options), undefined);
  assert.equal(clarifyUi(text, undefined), undefined);

  await tool.execute('{"question":"Cậu muốn tìm gì?"}');
  assert.deepEqual(saved, ['Cậu muốn tìm gì?', undefined]);
});

test('the renderer builds a minimal Components V2 card and a text fallback with the old numbered list', () => {
  const ui = card('Cậu chọn đi?', ['Hôm nay', 'Hôm qua']);
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const reply = renderUiReply(ui, id);
  assert.equal(reply.flags, MessageFlags.IsComponentsV2);
  assert.equal(reply.content, undefined);
  const [text, row] = reply.components.map(json);
  assert.deepEqual(text, { type: ComponentType.TextDisplay, content: 'Cậu chọn đi?' });
  assert.equal(row.type, ComponentType.ActionRow);
  assert.deepEqual(row.components.map(({ label, style, custom_id }) => ({ label, style, custom_id })), [
    { label: 'Hôm nay', style: ButtonStyle.Secondary, custom_id: `alya:ui:${id}:0` },
    { label: 'Hôm qua', style: ButtonStyle.Secondary, custom_id: `alya:ui:${id}:1` },
  ]);
  assert.equal(renderUiText(ui), 'Cậu chọn đi?\n\n1. Hôm nay\n2. Hôm qua');
  assert.equal(componentReplyText(reply.components.map(json)), 'Cậu chọn đi?\n\nLựa chọn: Hôm nay | Hôm qua');

  const chosen = renderChosen(reply.components.map(component => ({ ...json(component), toJSON: () => json(component) })), '*Hôm qua*');
  assert.deepEqual(chosen.components, [
    { type: ComponentType.TextDisplay, content: 'Cậu chọn đi?' },
    { type: ComponentType.TextDisplay, content: '-# Đã chọn: \\*Hôm qua\\*' },
  ]);
});

test('custom_id parsing accepts only ids the renderer makes', () => {
  const id = '123e4567-e89b-42d3-a456-426614174000';
  assert.deepEqual(parseUiCustomId(uiCustomId(id, 3)), { stateId: id, index: 3 });
  assert.deepEqual(parseUiCustomId(uiCustomId(id, 24)), { stateId: id, index: 24 });
  for (const forged of [`alya:ui:${id}:25`, `alya:ui:${id}:03`, `alya:ui:${id}:-1`, `alya:ui:${id}:0:x`, `alya:ui:${id.toUpperCase()}:0`,
    'alya:ui:not-a-uuid:0', `alya:pin:confirm:${id}`, `xalya:ui:${id}:0`, '']) {
    assert.equal(parseUiCustomId(forged), undefined, forged);
  }
});

test('state is bound to one user, channel and card, used once, and expires', () => {
  let time = 0;
  const store = createUiStateStore({ now: () => time, ttlMs: 1_000 });
  const actions = [{ kind: 'reply', text: 'A' }, { kind: 'reply', text: 'B' }];
  const id = store.create(binding, actions, 'untrusted');
  assert.equal(store.claim(id, 0, click()).status, 'unknown', 'unusable until the card is sent');
  store.bind(id, 'card');
  store.bind(id, 'other-card');
  assert.equal(store.claim('123e4567-e89b-42d3-a456-426614174000', 0, click()).status, 'unknown');
  assert.equal(store.claim(id, 2, click()).status, 'unknown');
  assert.equal(store.claim(id, 0, click({ messageId: 'other-card' })).status, 'wrong_place');
  assert.equal(store.claim(id, 0, click({ channelId: 'elsewhere' })).status, 'wrong_place');
  assert.equal(store.claim(id, 0, click({ guildId: 'other' })).status, 'wrong_place');
  assert.equal(store.claim(id, 0, click({ userId: 'minh' })).status, 'foreign_user');
  assert.deepEqual(store.claim(id, 1, click()), { status: 'ok', action: actions[1], trust: 'untrusted', cardMessageId: 'card' });
  assert.equal(store.claim(id, 0, click()).status, 'used', 'a replay or double click is refused');
  store.release(id);
  assert.equal(store.claim(id, 0, click()).status, 'ok', 'a released pick can be made again');

  const late = store.create(binding, [{ kind: 'reply', text: 'A' }], 'user');
  store.bind(late, 'card');
  time = 1_000;
  assert.equal(store.claim(late, 0, click()).status, 'expired');
  assert.equal(store.claim(late, 0, click()).status, 'unknown');
});

test('the store evicts the oldest cards when full', () => {
  const store = createUiStateStore({ capacity: 2 });
  const first = store.create(binding, [{ kind: 'reply', text: 'A' }], 'user');
  store.bind(first, 'card');
  store.create(binding, [{ kind: 'reply', text: 'A' }], 'user');
  store.create(binding, [{ kind: 'reply', text: 'A' }], 'user');
  assert.equal(store.size, 2);
  assert.equal(store.claim(first, 0, click()).status, 'unknown');
});

test('a card Discord rejects is sent again as text, and other send errors propagate', async () => {
  const store = createUiStateStore();
  const ui = card('Chọn nhé?', ['A', 'B']);
  const rejected = new DiscordAPIError({ message: 'Invalid Form Body', code: 50035 }, 50035, 400, 'POST', '/messages', {});
  const sent = [];
  const reply = await sendUiCard(store, ui, binding, 'user', 'Chọn nhé?\n1. A\n2. B', async body => {
    sent.push(body);
    if (body.flags === MessageFlags.IsComponentsV2) throw rejected;
    return { id: 'text' };
  });
  assert.equal(reply.id, 'text');
  assert.deepEqual(sent[1], { content: 'Chọn nhé?\n1. A\n2. B' });
  assert.equal(store.size, 0);

  const missing = new DiscordAPIError({ message: 'Unknown Message', code: 10008 }, 10008, 404, 'POST', '/messages', {});
  await assert.rejects(sendUiCard(store, ui, binding, 'user', 'x', async () => { throw missing; }), missing);
  assert.equal(store.size, 0);
});

async function setupChat(t, chat, { scores = {}, routerTools, visionEnabled = false } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    let message;
    if (parsed.response_format) {
      const { questions } = JSON.parse(parsed.messages[1].content);
      message = { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, key in scores ? scores[key] : key === 'needs_search' ? 0.95 : 0.01]))) };
    } else {
      message = chat(JSON.parse(parsed.messages[1].content), parsed);
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ model: 'tencent/Hy4-flash', usage: { prompt_tokens: 10, completion_tokens: 5 },
      choices: [{ message, finish_reason: 'stop' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const db = openDatabase(':memory:');
  const ledger = createUsageLedger(db, undefined, null);
  const channels = createChannelWhitelist(db);
  channels.add('server', 'channel');
  const client = new EventEmitter();
  client.user = { id: 'alya' };
  const router = { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'test-key',
    chatModel: deepInfraChatRoute, visionModel: geminiVisionRoute, visionEnabled };
  const stop = registerChat(client, {
    allowedGuildIds: new Set(['server']), channels, ledger, captionCache: createCaptionCache(db), router,
    soul: 'Cậu là Alya.', guard: createGuard(createRouterClient(router), ledger, deepInfraChatRoute),
    routerTools: routerTools ?? { canSearch: true, canFetch: false, canGenerate: false, search: async () => ({ status: 'unavailable' }) },
  });
  t.after(async () => {
    await stop();
    db.close();
    await new Promise(resolve => server.close(resolve));
  });

  const replies = new EventEmitter();
  const history = new Map();
  const access = { canPost: true };
  const guild = { members: { fetch: async options => {
    const id = typeof options === 'string' ? options : options.user;
    return { id, displayName: id === 'linh' ? 'Linh' : 'Minh' };
  } } };
  const channel = {
    isThread: () => false,
    permissionsFor: () => new PermissionsBitField(access.canPost ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] : []),
    messages: { fetch: async ({ message, before }) => message ? history.get(message)
      : new Map([...history].filter(([id]) => BigInt(id) < BigInt(before))) },
  };
  function makeMessage(id, author, content, { parent, components = [] } = {}) {
    const message = {
      id, channel, guild, guildId: 'server', channelId: 'channel', attachments: new Map(), components, content,
      createdTimestamp: Date.parse('2026-12-04T10:00:00Z'), author: { id: author, bot: author === 'alya' },
      member: { displayName: author }, inGuild: () => true,
      type: parent ? MessageType.Reply : MessageType.Default,
      reference: parent ? { channelId: 'channel', guildId: 'server', messageId: parent.id } : null,
      mentions: { users: new Set(parent ? [] : ['alya']), repliedUser: parent?.author ?? null },
      async reply(data) {
        const sent = makeMessage(String(Number(this.id) + 10), 'alya', data.content ?? '', {
          parent: this,
          components: (data.components ?? []).map(component => {
            const raw = component.toJSON();
            return { ...raw, toJSON: () => raw };
          }),
        });
        replies.emit('reply', { data, sent, to: this });
        return sent;
      },
    };
    history.set(id, message);
    return message;
  }
  async function nextReply(run) {
    const next = once(replies, 'reply', { signal: AbortSignal.timeout(3_000) });
    await run();
    return (await next)[0];
  }
  const press = (cardMessage, customId, userId, allowed = true, at = Date.parse('2026-12-04T10:05:00Z')) => {
    const calls = { update: [], reply: [], followUp: [] };
    const interaction = {
      id: '44', createdTimestamp: at, customId, guildId: 'server', channelId: 'channel', user: { id: userId }, message: cardMessage,
      memberPermissions: { has: () => allowed }, isButton: () => true, inGuild: () => true, isAutocomplete: () => false, isChatInputCommand: () => false,
      update: async data => { calls.update.push(data); },
      reply: async data => { calls.reply.push(data); },
      followUp: async data => { calls.followUp.push(data); },
    };
    return { calls, run: () => client.listeners(Events.InteractionCreate)[0](interaction) };
  };
  const post = message => client.listeners(Events.MessageCreate)[0](message);
  return { requests, makeMessage, nextReply, press, post, access };
}

test('a clarify card continues the conversation when the asker taps an option, and refuses others and replays', async t => {
  const turns = [];
  const { makeMessage, nextReply, press, post, requests } = await setupChat(t, transcript => {
    turns.push(transcript);
    if (turns.length === 1) {
      return { tool_calls: [{ id: 'ask', type: 'function', function: { name: 'clarify',
        arguments: JSON.stringify({ question: 'Cậu muốn tìm sự kiện ở đâu?', options: ['Hà Nội', 'Đà Nẵng'] }) } }] };
    }
    return { content: 'Ở Đà Nẵng tối nay có pháo hoa.' };
  });
  const question = makeMessage('30', 'linh', '<@alya> Tìm sự kiện hôm nay giúp tớ.');
  const asked = await nextReply(() => post(question));
  assert.equal(asked.to, question);
  assert.equal(asked.data.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(asked.data.allowedMentions, { parse: [], repliedUser: false });
  const cardMessage = asked.sent;
  const [, row] = cardMessage.components;
  const [hanoi, danang] = row.components.map(button => button.custom_id);
  assert.match(danang, /^alya:ui:[0-9a-f-]{36}:1$/);
  assert.equal(componentReplyText(cardMessage.components), 'Cậu muốn tìm sự kiện ở đâu?\n\nLựa chọn: Hà Nội | Đà Nẵng');

  const forged = press(cardMessage, danang.replace(/:1$/, ':3'), 'linh');
  await forged.run();
  assert.equal(forged.calls.reply[0].flags, MessageFlags.Ephemeral);
  assert.equal(forged.calls.update.length, 0);

  const stranger = press(cardMessage, hanoi, 'minh');
  await stranger.run();
  assert.match(stranger.calls.reply[0].content, /Chỉ người vừa hỏi/);
  assert.equal(stranger.calls.update.length, 0);

  const locked = press(cardMessage, danang, 'linh', false);
  await locked.run();
  assert.equal(locked.calls.reply[0].flags, MessageFlags.Ephemeral, 'permissions are re-checked at click time');
  assert.equal(locked.calls.update.length, 0);

  makeMessage('42', 'minh', 'Tối nay Đà Nẵng có pháo hoa đó.', { parent: question });
  const pick = press(cardMessage, danang, 'linh', true, Date.parse('2026-12-05T02:00:00Z'));
  const answered = await nextReply(pick.run);
  assert.deepEqual(pick.calls.update[0].components.at(-1), { type: ComponentType.TextDisplay, content: '-# Đã chọn: Đà Nẵng' });
  assert.equal(pick.calls.update[0].components.some(component => component.type === ComponentType.ActionRow), false);
  assert.equal(answered.to.id, cardMessage.id, 'the answer threads under the card');
  assert.equal(answered.data.content, 'Ở Đà Nẵng tối nay có pháo hoa.');
  const followUp = turns[1];
  assert.equal(followUp.message.senderId, 'linh');
  assert.equal(followUp.message.content, 'Đà Nẵng');
  assert.deepEqual(followUp.replyChain, [cardMessage.id, '30']);
  assert.equal(followUp.message.messageId, '44', 'the pick is a message at click time');
  assert.ok(followUp.history.some(entry => entry.messageId === '42'), 'history includes messages posted after the card');
  const pickedRequest = requests.find(body => !body.response_format && JSON.parse(body.messages[1].content).message.messageId === '44');
  assert.match(pickedRequest.messages[0].content, /"date":"2026-12-05"/, 'the current time is the click time');
  assert.match(followUp.history.find(entry => entry.messageId === cardMessage.id).content, /ở đâu\?[\s\S]*Hà Nội \| Đà Nẵng/);

  const replay = press(cardMessage, danang, 'linh');
  await replay.run();
  assert.equal(replay.calls.reply[0].flags, MessageFlags.Ephemeral);
  assert.equal(replay.calls.update.length, 0);
  assert.equal(turns.length, 2, 'refused clicks never reach the model');
});

test('a clarify question without options stays a plain text reply', async t => {
  const { makeMessage, nextReply, post } = await setupChat(t, () => ({ tool_calls: [{ id: 'ask', type: 'function',
    function: { name: 'clarify', arguments: JSON.stringify({ question: 'Cậu muốn tìm ở đâu?' }) } }] }));
  const asked = await nextReply(() => post(makeMessage('30', 'linh', '<@alya> Tìm sự kiện giúp tớ.')));
  assert.deepEqual(asked.data, { content: 'Cậu muốn tìm ở đâu?', allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: true });
});

test('a pick keeps its card trust, is marked as picked, and an unaccepted pick can be retried', async () => {
  const store = createUiStateStore();
  const requests = [];
  const tasks = [];
  let accept = false;
  const interactions = createUiInteractions({
    store, isAllowed: () => true,
    respond: async (trigger, _alyaId, parent, _allowed, request) => { requests.push({ content: trigger.content, author: trigger.author.id, parent: parent.id, request }); },
    submit: (_turn, task) => { if (accept) tasks.push(task()); return accept; },
  });
  const message = { id: 'card', author: { id: 'alya' }, components: [], inGuild: () => true, reply: async () => {},
    channel: { isThread: () => false, permissionsFor: () => new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]) },
    guild: { members: { fetch: async ({ user }) => ({ id: user, displayName: 'Linh' }) } } };
  const press = async (stateId, calls = { update: [], reply: [] }) => {
    await interactions.handle({ customId: uiCustomId(stateId, 0), guildId: 'server', channelId: 'channel', user: { id: 'linh' },
      id: '44', createdTimestamp: 0, message, memberPermissions: { has: () => true }, inGuild: () => true,
      update: async data => { calls.update.push(data); }, reply: async data => { calls.reply.push(data); } }, 'alya');
    await Promise.all(tasks.splice(0));
    return calls;
  };
  for (const trust of ['untrusted', 'user']) {
    const id = store.create(binding, [{ kind: 'reply', text: 'Nhớ giúp tớ điều này' }], trust);
    store.bind(id, 'card');
    accept = false;
    const busy = await press(id);
    assert.match(busy.reply[0].content, /bận/);
    assert.equal(busy.update.length, 0);
    accept = true;
    await press(id);
  }
  assert.deepEqual(requests, [
    { content: 'Nhớ giúp tớ điều này', author: 'linh', parent: 'card', request: { picked: { untrusted: true } } },
    { content: 'Nhớ giúp tớ điều này', author: 'linh', parent: 'card', request: { picked: { untrusted: false } } },
  ]);
});

function pickHarness({ thread = false, clickBits, turnBits }) {
  const store = createUiStateStore();
  const responded = [];
  const tasks = [];
  const interactions = createUiInteractions({
    store, isAllowed: () => true,
    respond: async trigger => { responded.push(trigger.content); },
    submit: (_turn, task) => { tasks.push(task()); return true; },
  });
  const permissions = { current: new PermissionsBitField(turnBits ?? clickBits) };
  const message = { id: 'card', author: { id: 'alya' }, components: [], inGuild: () => true, reply: async () => {},
    channel: { isThread: () => thread, permissionsFor: () => permissions.current },
    guild: { members: { fetch: async ({ user, force }) => { assert.equal(force, true); return { id: user }; } } } };
  const id = store.create(binding, [{ kind: 'reply', text: 'A' }], 'user');
  store.bind(id, 'card');
  const calls = { update: [], reply: [] };
  const run = async () => {
    await interactions.handle({ id: '44', createdTimestamp: 0, customId: uiCustomId(id, 0), guildId: 'server', channelId: 'channel',
      user: { id: 'linh' }, message, memberPermissions: new PermissionsBitField(clickBits), inGuild: () => true,
      update: async data => { calls.update.push(data); }, reply: async data => { calls.reply.push(data); } }, 'alya');
    await Promise.all(tasks.splice(0));
  };
  return { run, calls, responded };
}

test('a pick in a thread needs the thread send permission, not the channel one', async () => {
  const { View, InThreads, Send } = { View: PermissionFlagsBits.ViewChannel, InThreads: PermissionFlagsBits.SendMessagesInThreads,
    Send: PermissionFlagsBits.SendMessages };
  const inThread = pickHarness({ thread: true, clickBits: [View, InThreads] });
  await inThread.run();
  assert.deepEqual(inThread.responded, ['A']);
  const inChannel = pickHarness({ thread: false, clickBits: [View, InThreads] });
  await inChannel.run();
  assert.equal(inChannel.calls.reply[0].flags, MessageFlags.Ephemeral);
  assert.deepEqual(inChannel.responded, []);
  const threadWithoutThreadSend = pickHarness({ thread: true, clickBits: [View, Send] });
  await threadWithoutThreadSend.run();
  assert.deepEqual(threadWithoutThreadSend.responded, []);
});

test('a queued pick does not run after the user loses access', async () => {
  const revoked = pickHarness({ clickBits: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages], turnBits: [PermissionFlagsBits.ViewChannel] });
  await revoked.run();
  assert.equal(revoked.calls.update.length, 1, 'the click was accepted');
  assert.deepEqual(revoked.responded, [], 'but the turn re-checked access and stopped');
});

test('a label picked on an untrusted card cannot unlock URL reading or image generation that typing it would', async t => {
  const label = 'Vẽ ảnh Sân Mây từ https://example.com/san-may';
  const fetch = t.mock.fn(async () => ({ status: 'unavailable' }));
  const routerTools = { canSearch: true, canFetch: true, canGenerate: true, search: async () => ({ status: 'unavailable' }), fetch };
  const offered = [];
  let step = 0;
  const { makeMessage, nextReply, press, post } = await setupChat(t, (transcript, body) => {
    step++;
    if (step === 1) {
      return { tool_calls: [{ id: 'ask', type: 'function', function: { name: 'clarify',
        arguments: JSON.stringify({ question: 'Cậu muốn làm gì?', options: ['Mái Thiếc', label] }) } }] };
    }
    if (!body.messages.some(message => message.role === 'tool')) {
      offered.push({ content: transcript.message.content, tools: body.tools.map(tool => tool.function.name) });
      return { tool_calls: [{ id: 'read', type: 'function', function: { name: 'web_extract',
        arguments: JSON.stringify({ urls: ['https://example.com/san-may'] }) } }] };
    }
    return { content: 'Xong.' };
  }, { scores: { wants_image: 0.95 }, routerTools, visionEnabled: true });
  const question = makeMessage('30', 'linh', '<@alya> Giúp tớ với.');
  const asked = await nextReply(() => post(question));
  const [, row] = asked.sent.components;
  const answered = await nextReply(press(asked.sent, row.components[1].custom_id, 'linh').run);
  assert.equal(offered[0].content, label);
  assert.equal(offered[0].tools.includes('image_generate'), false, 'a picked label asks for no image');
  assert.equal(fetch.mock.callCount(), 0, 'a URL in a picked label is not allowed to be read');

  // Control: the same words typed by the user in the same conversation are the user's request.
  await nextReply(() => post(makeMessage('60', 'linh', label, { parent: answered.sent })));
  assert.equal(offered[1].content, label);
  assert.equal(offered[1].tools.includes('image_generate'), true);
  assert.equal(fetch.mock.callCount(), 1);
});

test('a reminder proposed in a picked turn can be confirmed by the picker, and only by the picker', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const channels = createChannelWhitelist(db);
  channels.add('server', 'channel');
  const store = createHeartbeatStore(db);
  const actions = createDiscordActionStore(db);
  const heartbeat = createHeartbeatManager(store, channels, new Set(['linh', 'minh']), actions);
  const all = new PermissionsBitField(PermissionsBitField.All);
  const channel = { id: 'channel', guildId: 'server', type: ChannelType.GuildText, isThread: () => false, isSendable: () => true,
    permissionsFor: () => all };
  const guild = { id: 'server', members: { me: { id: 'alya' }, fetch: async options => {
    const id = typeof options === 'string' ? options : options.user;
    return { id, displayName: id };
  } }, channels: { fetch: async () => channel, cache: new Map() } };
  const proposals = [];
  const card = { id: '40', guildId: 'server', channelId: 'channel', guild, channel, author: { id: 'alya' }, components: [],
    inGuild: () => true,
    async reply(options) {
      // Discord's reply references the message it was sent to: here, the clarify card.
      const proposal = { id: String(70 + proposals.length), reference: { messageId: '40' }, ...options,
        edit: async edit => { proposal.edited = edit; } };
      proposals.push(proposal);
      return proposal;
    } };
  const ui = createUiStateStore();
  const results = [];
  const tasks = [];
  const interactions = createUiInteractions({
    store: ui, isAllowed: () => true,
    respond: async (trigger, _alyaId, _parent, _allowed, request) => {
      const tool = heartbeat.tool(trigger, () => request.picked.untrusted);
      const command = tool.prepare(JSON.stringify({ action: 'create', interval_minutes: 60, instruction: 'Nhắc đọc sách.' }));
      results.push(command.status === 'ok' ? await command.run() : command);
    },
    submit: (_turn, task) => { tasks.push(task()); return true; },
  });
  const id = ui.create(binding, [{ kind: 'reply', text: 'Nhắc tớ mỗi giờ' }], 'untrusted');
  ui.bind(id, '40');
  await interactions.handle({ id: '44', createdTimestamp: Date.now(), customId: uiCustomId(id, 0), guildId: 'server',
    channelId: 'channel', user: { id: 'linh' }, message: card, memberPermissions: all, inGuild: () => true,
    update: async () => {}, reply: async () => assert.fail('pick refused') }, 'alya');
  await Promise.all(tasks);
  assert.equal(proposals.length, 1, 'the untrusted pick needs confirmation');
  assert.equal(store.list('server').length, 0);
  const confirmId = proposals[0].edited.components[0].components[0].custom_id;

  const edits = [];
  const denied = [];
  const press = (actor, customId = confirmId) => heartbeat.handleButton({
    id: `click-${actor}`, customId, guildId: 'server', channelId: 'channel', guild, user: { id: actor },
    message: { id: proposals[0].id, reference: proposals[0].reference }, inCachedGuild: () => true,
    deferUpdate: async () => {}, editReply: async value => { edits.push(value); },
    reply: async value => { denied.push(value); }, followUp: async value => { denied.push(value); },
  }, new AbortController().signal);
  await press('minh');
  await press('linh', confirmId.replace(/[0-9a-f]{8}-/, '00000000-'));
  assert.equal(denied.length, 2, 'a foreign or forged confirmation is refused');
  assert.equal(store.list('server').length, 0);
  await press('linh');
  assert.equal(store.list('server').length, 1, 'the picker confirms the reminder');
  assert.match(edits.at(-1).content, /Đã thực hiện/);
});

test('only one exact directive on the final unfenced line is interpreted; every other marker is stripped', async () => {
  const { takeReplyDirective } = await import('../dist/ui/reply-directive.js');
  const long = 'x'.repeat(41);
  const cases = [
    ['happy path', 'Đáp án.\n[[ui kind=comparison next=Tìm thêm|So sánh chi tiết]]', 'Đáp án.',
      { kind: 'comparison', next: ['Tìm thêm', 'So sánh chi tiết'] }],
    ['kind only', 'Đáp án.\n[[ui kind=summary]]', 'Đáp án.', { kind: 'summary', next: [] }],
    ['plain chat is untouched', 'Chào cậu.  ', 'Chào cậu.  ', undefined],
    ['marker in the middle of prose', 'Dùng [[ui kind=summary]] ở cuối nhé.', 'Dùng ở cuối nhé.', undefined],
    ['marker starting a prose line', 'Mở đầu.\n[[ui kind=summary]] Đây là phần tóm tắt.\nHết.', 'Mở đầu.\nĐây là phần tóm tắt.\nHết.', undefined],
    ['marker ending a prose line', 'Kết thúc ở đây. [[ui next=A]]\nDòng sau.', 'Kết thúc ở đây.\nDòng sau.', undefined],
    ['marker ending the reply after prose', 'Đáp án. [[ui next=A]]', 'Đáp án.', undefined],
    ['fenced marker with syntax', 'Ví dụ:\n```md\n[[ui next=A|B]]\n```', 'Ví dụ:\n```md\n```', undefined],
    ['quoted directive in an open fence', 'Ví dụ:\n```\n[[ui next=Bấm tôi]]', 'Ví dụ:\n```', undefined],
    ['truncated marker', 'Câu trả lời\n[[ui kind=summ', 'Câu trả lời', undefined],
    ['unknown kind', 'A\n[[ui kind=table next=A|B]]', 'A', undefined],
    ['kind with a suffix', 'A\n[[ui kind=summary-typo]]', 'A', undefined],
    ['empty directive', 'A\n[[ui]]', 'A', undefined],
    ['too many labels', 'A\n[[ui next=Một|Hai|Ba|Bốn]]', 'A', undefined],
    ['label too long', `A\n[[ui next=Một|${long}]]`, 'A', undefined],
    ['duplicate labels', 'A\n[[ui next=Tìm thêm|tìm thêm]]', 'A', undefined],
    ['empty label', 'A\n[[ui next=Một||Hai]]', 'A', undefined],
    ['bracket in a label', 'A\n[[ui next=Xem [S1]|Hai]]', 'A', undefined],
    ['not on the final line', '[[ui next=A]]\nTiếp tục.', 'Tiếp tục.', undefined],
    ['spaced or upper-case marker', 'A\n[[ UI next=A]]', 'A', undefined],
    ['two markers on the last line', 'A\n[[ui next=A]] [[ui next=B]]', 'A', undefined],
  ];
  for (const [name, input, content, directive] of cases) {
    const taken = takeReplyDirective(input);
    assert.equal(taken.content, content, name);
    assert.deepEqual(taken.directive, directive, name);
    assert.doesNotMatch(taken.content, /\[\[\s*ui/iu, name);
  }
});

test('markers in clarify text and options are stripped before anything is shown', async t => {
  const { makeMessage, nextReply, post } = await setupChat(t, () => ({ tool_calls: [{ id: 'ask', type: 'function',
    function: { name: 'clarify', arguments: JSON.stringify({
      question: 'Cậu chọn cái nào? [[ui kind=summary next=Bấm tôi]]', options: ['Hà Nội [[ui next=X]]', 'Đà Nẵng'],
    }) } }] }));
  const asked = await nextReply(() => post(makeMessage('30', 'linh', '<@alya> Tìm sự kiện giúp tớ.')));
  const shown = JSON.stringify(asked.data.components?.map(json) ?? asked.data.content);
  assert.doesNotMatch(shown, /\[\[\s*ui|Bấm tôi/iu);
  assert.match(shown, /Cậu chọn cái nào\?/);
});

test('reply kinds get a fixed layout only when the text has their structure', async () => {
  const { replyUi } = await import('../dist/ui/reply-directive.js');
  const next = ['So sánh giá'];
  const comparison = 'Hai lựa chọn:\n### Go\nNhanh, gọn.\n### Rust\nAn toàn bộ nhớ [Rust](https://www.rust-lang.org).';
  assert.deepEqual(replyUi([comparison], { kind: 'comparison', next }), { kind: 'comparison', blocks: [
    { kind: 'text', text: 'Hai lựa chọn:' }, { kind: 'divider' }, { kind: 'text', text: '### Go\nNhanh, gọn.' }, { kind: 'divider' },
    { kind: 'text', text: '### Rust\nAn toàn bộ nhớ [Rust](https://www.rust-lang.org).' }, { kind: 'choices', options: next },
  ] }, 'links stay intact inside sections');
  assert.deepEqual(replyUi(['- [ ] Mua vé\n- [x] Đặt phòng'], { kind: 'checklist', next: [] }),
    { kind: 'checklist', blocks: [{ kind: 'text', text: '☐ Mua vé\n☑ Đặt phòng' }] });
  assert.deepEqual(replyUi(['Ý chính.\n\nChi tiết.'], { kind: 'summary', next: [] }),
    { kind: 'summary', blocks: [{ kind: 'text', text: 'Ý chính.' }, { kind: 'divider' }, { kind: 'text', text: 'Chi tiết.' }] });
  // Without the structure, or with code, the kind is ignored; follow-ups still apply to the last message.
  assert.deepEqual(replyUi(['Chỉ một đoạn.'], { kind: 'summary', next }),
    { kind: 'followups', blocks: [{ kind: 'text', text: 'Chỉ một đoạn.' }, { kind: 'choices', options: next }] });
  assert.equal(replyUi(['```js\n# a\n```\n### b'], { kind: 'comparison', next: [] }), undefined);
  assert.deepEqual(replyUi(['Phần 1', '### A\nx\n### B\ny'], { kind: 'comparison', next }),
    { kind: 'followups', blocks: [{ kind: 'text', text: '### A\nx\n### B\ny' }, { kind: 'choices', options: next }] },
    'a reply split over several messages keeps plain text and puts follow-ups on the last one');
  assert.equal(replyUi(['Chào.'], { kind: undefined, next: [] }), undefined);
});

test('a kind card without buttons renders dividers and needs no interaction state', () => {
  const reply = renderUiReply({ kind: 'summary', blocks: [{ kind: 'text', text: 'A' }, { kind: 'divider' }, { kind: 'text', text: 'B' }] });
  assert.deepEqual(reply.components.map(json).map(component => component.type),
    [ComponentType.TextDisplay, ComponentType.Separator, ComponentType.TextDisplay]);
  assert.equal(json(reply.components[1]).divider, true);
});

test('summary cards link citations from their own turn and drop unmatched markers', async t => {
  const routerTools = {
    canSearch: true, canFetch: false, canGenerate: false,
    search: t.mock.fn(async () => ({ status: 'ok', value: [{ title: 'Nguồn mẫu', url: 'https://example.com/tin/[S2]' }] })),
  };
  const { makeMessage, nextReply, post } = await setupChat(t, ({ message }, request) => {
    if (message.content.includes('Hỏi tiếp')) {
      return { content: 'Tớ chưa có nguồn mới [S1].\n\nCậu có thể gửi link.\n[[ui kind=summary]]' };
    }
    if (request.messages.at(-1).role === 'tool') {
      return { content: 'Thị trường có báo cáo mới [S1]. [S3]\n\nChưa có số liệu khác.\n[[ui kind=summary]]' };
    }
    return { tool_calls: [
      { id: 'search', type: 'function', function: { name: 'web_search', arguments: '{"query":"thị trường AI"}' } },
    ] };
  }, { routerTools });

  const sourced = await nextReply(() => post(makeMessage('30', 'linh', '<@alya> Tìm tin thị trường AI.')));
  assert.equal(sourced.data.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(sourced.sent.components.map(({ type, content }) => [type, content]), [
    [ComponentType.TextDisplay, 'Thị trường có báo cáo mới.'],
    [ComponentType.Separator, undefined],
    [ComponentType.TextDisplay, 'Chưa có số liệu khác.\n\n-# Nguồn: [Nguồn mẫu](https://example.com/tin/[S2])'],
  ]);

  const followup = await nextReply(() => post(makeMessage('41', 'linh', 'Hỏi tiếp', { parent: sourced.sent })));
  assert.equal(followup.data.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(followup.sent.components.map(({ type, content }) => [type, content]), [
    [ComponentType.TextDisplay, 'Tớ chưa có nguồn mới.'],
    [ComponentType.Separator, undefined],
    [ComponentType.TextDisplay, 'Cậu có thể gửi link.'],
  ]);
  assert.equal(routerTools.search.mock.callCount(), 1);
});

test('follow-up cards: labels are screened, the directive never shows, and ordinary chat is unchanged', async t => {
  let step = 0;
  const { makeMessage, nextReply, press, post, requests } = await setupChat(t, () => {
    step++;
    if (step === 1) return { content: 'Chào cậu!' };
    if (step === 2) return { content: 'Go gọn, Rust an toàn.\n\nTuỳ dự án nhé.\n[[ui kind=summary next=So sánh hiệu năng|Ví dụ code]]' };
    return { content: 'Rust thường nhanh hơn một chút.' };
  });
  const plain = await nextReply(() => post(makeMessage('30', 'linh', '<@alya> chào')));
  assert.deepEqual(plain.data, { content: 'Chào cậu!', allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: true });
  const transcriptPrompt = requests.find(body => !body.response_format).messages[0].content;
  assert.match(transcriptPrompt, /\[\[ui kind=K next=A\|B\]\]/, 'cards are on, so the model may use the directive');

  const asked = await nextReply(() => post(makeMessage('31', 'minh', '<@alya> Go hay Rust?')));
  assert.equal(asked.data.flags, MessageFlags.IsComponentsV2);
  assert.doesNotMatch(JSON.stringify(asked.data.components.map(json)), /\[\[ui/);
  const [lead, divider, body, row] = asked.sent.components;
  assert.deepEqual([lead.content, divider.type, body.content], ['Go gọn, Rust an toàn.', ComponentType.Separator, 'Tuỳ dự án nhé.']);
  assert.deepEqual(row.components.map(button => button.label), ['So sánh hiệu năng', 'Ví dụ code']);
  const screens = requests.filter(body => body.response_format).map(body => body.messages[1].content);
  assert.ok(screens.some(state => state.includes('So sánh hiệu năng') && state.includes('Go gọn')), 'labels are screened with the reply');

  const answered = await nextReply(press(asked.sent, row.components[0].custom_id, 'minh').run);
  assert.equal(answered.to.id, asked.sent.id);
  const picked = requests.filter(body => !body.response_format).at(-1);
  assert.equal(JSON.parse(picked.messages[1].content).message.content, 'So sánh hiệu năng');
});
