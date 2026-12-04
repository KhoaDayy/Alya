import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { ButtonStyle, ComponentType, DiscordAPIError, Events, MessageFlags, MessageType } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute } from '../dist/budget/pricing.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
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

async function setupChat(t, chat) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    let message;
    if (parsed.response_format) {
      const { questions } = JSON.parse(parsed.messages[1].content);
      message = { content: JSON.stringify(Object.fromEntries(Object.keys(questions).map(key => [key, key === 'needs_search' ? 0.95 : 0.01]))) };
    } else {
      message = chat(JSON.parse(parsed.messages[1].content));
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
    chatModel: deepInfraChatRoute, visionModel: geminiVisionRoute, visionEnabled: false };
  const stop = registerChat(client, {
    allowedGuildIds: new Set(['server']), channels, ledger, captionCache: createCaptionCache(db), router,
    soul: 'Cậu là Alya.', guard: createGuard(createRouterClient(router), ledger, deepInfraChatRoute),
    routerTools: { canSearch: true, canFetch: false, canGenerate: false, search: async () => ({ status: 'unavailable' }) },
  });
  t.after(async () => {
    await stop();
    db.close();
    await new Promise(resolve => server.close(resolve));
  });

  const replies = new EventEmitter();
  const history = new Map();
  const guild = { members: { fetch: async id => ({ id, displayName: id === 'linh' ? 'Linh' : 'Minh' }) } };
  const channel = { messages: { fetch: async ({ message }) => message ? history.get(message) : new Map() } };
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
  const press = (cardMessage, customId, userId, allowed = true) => {
    const calls = { update: [], reply: [], followUp: [] };
    const interaction = {
      customId, guildId: 'server', channelId: 'channel', user: { id: userId }, message: cardMessage,
      memberPermissions: { has: () => allowed }, isButton: () => true, inGuild: () => true, isAutocomplete: () => false, isChatInputCommand: () => false,
      update: async data => { calls.update.push(data); },
      reply: async data => { calls.reply.push(data); },
      followUp: async data => { calls.followUp.push(data); },
    };
    return { calls, run: () => client.listeners(Events.InteractionCreate)[0](interaction) };
  };
  const post = message => client.listeners(Events.MessageCreate)[0](message);
  return { requests, makeMessage, nextReply, press, post };
}

test('a clarify card continues the conversation when the asker taps an option, and refuses others and replays', async t => {
  const turns = [];
  const { makeMessage, nextReply, press, post } = await setupChat(t, transcript => {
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

  const pick = press(cardMessage, danang, 'linh');
  const answered = await nextReply(pick.run);
  assert.deepEqual(pick.calls.update[0].components.at(-1), { type: ComponentType.TextDisplay, content: '-# Đã chọn: Đà Nẵng' });
  assert.equal(pick.calls.update[0].components.some(component => component.type === ComponentType.ActionRow), false);
  assert.equal(answered.to.id, cardMessage.id, 'the answer threads under the card');
  assert.equal(answered.data.content, 'Ở Đà Nẵng tối nay có pháo hoa.');
  const followUp = turns[1];
  assert.equal(followUp.message.senderId, 'linh');
  assert.equal(followUp.message.content, 'Đà Nẵng');
  assert.deepEqual(followUp.replyChain, [cardMessage.id, '30']);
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
  const message = { id: 'card', author: { id: 'alya' }, components: [], inGuild: () => true,
    guild: { members: { fetch: async id => ({ id, displayName: 'Linh' }) } } };
  const press = async (stateId, calls = { update: [], reply: [] }) => {
    await interactions.handle({ customId: uiCustomId(stateId, 0), guildId: 'server', channelId: 'channel', user: { id: 'linh' },
      message, memberPermissions: { has: () => true }, inGuild: () => true,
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
