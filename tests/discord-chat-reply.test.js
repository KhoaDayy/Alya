import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  ChannelType, Client, ComponentType, DiscordAPIError, Events, Message, MessageFlags, MessageType,
  RESTJSONErrorCodes, Routes, TextChannel,
} from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute } from '../dist/budget/pricing.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { registerChat } from '../dist/discord/chat.js';

function setup(t) {
  let serial = 1450000000000000000n;
  const id = () => String(++serial);
  const guildId = id();
  const channelId = id();
  const bot = { id: id(), username: 'Alya', bot: true };
  const member = { id: id(), username: 'Linh' };
  const client = new Client({ intents: [] });
  client.user = bot;
  const channel = new TextChannel(undefined, { id: channelId, guild_id: guildId, type: ChannelType.GuildText }, client);
  client.channels.cache.set(channelId, channel);

  function payload(author, content, fields = {}) {
    return {
      id: id(), channel_id: channelId, guild_id: guildId, author, content, type: MessageType.Default,
      mentions: [], mention_roles: [], mention_everyone: false, attachments: [], ...fields,
    };
  }

  const messageRoute = Routes.channelMessages(channelId);
  const stored = new Map();
  const replies = [];
  const parentReads = [];
  t.mock.method(client.rest, 'get', async (route, { query } = {}) => {
    if (route === messageRoute) return [...stored.values()].filter(entry => entry.id < query.get('before'));
    const messageId = route.slice(messageRoute.length + 1);
    assert.equal(route, Routes.channelMessage(channelId, messageId));
    parentReads.push(messageId);
    const entry = stored.get(messageId);
    if (entry) return entry;
    throw new DiscordAPIError({ code: RESTJSONErrorCodes.UnknownMessage, message: 'Unknown Message' },
      RESTJSONErrorCodes.UnknownMessage, 404, 'GET', route, {});
  });
  t.mock.method(client.rest, 'post', async (route, { body }) => {
    assert.equal(route, messageRoute);
    replies.push(body);
    const sent = payload(bot, body.content, {
      type: MessageType.Reply,
      message_reference: { ...body.message_reference, channel_id: channelId, guild_id: guildId },
    });
    stored.set(sent.id, sent);
    return sent;
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(new URL(input).host, 'router.invalid');
    const request = JSON.parse(options.body);
    requests.push(JSON.parse(request.messages.at(-1).content));
    return Response.json({
      model: deepInfraChatRoute, usage: { prompt_tokens: 500, completion_tokens: 20 },
      choices: [{ message: { content: 'Tớ chọn màu tím.' } }],
    });
  });

  const db = openDatabase(':memory:');
  const channels = createChannelWhitelist(db);
  channels.add(guildId, channelId);
  const stop = registerChat(client, {
    allowedGuildIds: new Set([guildId]), channels, ledger: createUsageLedger(db), captionCache: {}, soul: 'Alya',
    router: { baseURL: 'https://router.invalid/v1', apiKey: 'test-key', chatModel: deepInfraChatRoute, visionEnabled: false },
  });
  t.after(async () => {
    await stop();
    db.close();
  });
  const onMessage = client.listeners(Events.MessageCreate)[0];
  const replyPayload = (parent, fields = {}) => payload(member, 'Vậy lấy màu đó nhé?', {
    type: MessageType.Reply,
    message_reference: { message_id: parent.id, channel_id: channelId, guild_id: guildId },
    ...fields,
  });
  async function receive(raw) {
    stored.set(raw.id, raw);
    const message = new Message(client, raw);
    await onMessage(message);
    await setImmediate();
    return message;
  }
  return { bot, member, payload, replyPayload, receive, client, channel, channels, stored, replies, parentReads, requests };
}

for (const cached of [false, true]) {
  test(`a no-ping reply loads a ${cached ? 'partially cached' : 'cold'} Discord reference`, async t => {
    const f = setup(t);
    const parent = f.payload(f.bot, '', {
      flags: MessageFlags.IsComponentsV2,
      components: [{ type: ComponentType.TextDisplay, id: 1, content: 'Tớ chọn màu tím.' }],
    });
    f.stored.set(parent.id, parent);
    if (cached) {
      const partial = new Message(f.client, { id: parent.id, channel_id: parent.channel_id });
      assert.equal(partial.partial, true);
      f.channel.messages.cache.set(parent.id, partial);
    }

    const trigger = await f.receive(f.replyPayload(parent));

    assert.equal(trigger.mentions.repliedUser, null);
    assert.equal(trigger.mentions.users.size, 0);
    assert.deepEqual(f.parentReads, [parent.id]);
    assert.deepEqual(f.requests[0].replyChain, [parent.id]);
    assert.equal(f.requests[0].history.find(entry => entry.messageId === parent.id).content, 'Tớ chọn màu tím.');
    assert.deepEqual(f.replies[0].message_reference, { message_id: trigger.id, fail_if_not_exists: true });
    assert.equal(f.replies[0].allowed_mentions.replied_user, false);
  });
}

test('a user can reply without ping to the latest Alya answer within five seconds', async t => {
  const f = setup(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const first = await f.receive(f.payload(f.member, `<@${f.bot.id}> Chọn giúp tớ một màu.`, { mentions: [f.bot] }));
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].message_reference.message_id, first.id);
  const parent = [...f.stored.values()].at(-1);
  assert.equal(parent.author.id, f.bot.id);
  assert.equal(f.channel.messages.cache.delete(parent.id), true);
  now = 1_000;

  const trigger = await f.receive(f.replyPayload(parent));

  assert.equal(trigger.mentions.repliedUser, null);
  assert.deepEqual(f.parentReads, [parent.id]);
  assert.equal(f.replies.length, 2);
  assert.equal(f.replies[1].message_reference.message_id, trigger.id);
  assert.deepEqual(f.requests[1].replyChain, [parent.id, first.id]);

  await f.receive(f.replyPayload(parent));
  await f.receive(f.payload(f.member, `<@${f.bot.id}> Còn màu khác không?`, { mentions: [f.bot] }));
  assert.equal(f.requests.length, 2);
  assert.equal(f.replies.length, 2);
});

test('a pinged reply can continue from an Alya message sent as a separate chunk', async t => {
  const f = setup(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  await f.receive(f.payload(f.member, `<@${f.bot.id}> Chọn giúp tớ một màu.`, { mentions: [f.bot] }));
  assert.equal(f.replies.length, 1);
  const chunk = f.payload(f.bot, 'Màu tím hợp với giấy này.');
  f.stored.set(chunk.id, chunk);
  now = 1_000;

  const trigger = await f.receive(f.replyPayload(chunk, { mentions: [f.bot], referenced_message: chunk }));

  assert.equal(trigger.mentions.repliedUser.id, f.bot.id);
  assert.deepEqual(f.parentReads, []);
  assert.deepEqual(f.requests[1].replyChain, [chunk.id]);
  assert.equal(f.replies[1].message_reference.message_id, trigger.id);
});

test('a missing reference, another bot and a disabled channel do not activate chat', async t => {
  const f = setup(t);
  const otherBot = { id: '1450000000000000010', username: 'Other', bot: true };
  const deleted = f.payload(f.bot, 'Đã xóa.');
  const other = f.payload(otherBot, 'Tin của bot khác.');
  const alya = f.payload(f.bot, 'Tin của Alya.');
  f.stored.set(other.id, other);
  f.stored.set(alya.id, alya);

  await f.receive(f.replyPayload(deleted, { referenced_message: null }));
  await f.receive(f.replyPayload(other));
  await f.receive(f.replyPayload(alya, { author: otherBot, mentions: [f.bot] }));
  f.channels.remove(f.channel.guildId, f.channel.id);
  await f.receive(f.replyPayload(alya));

  assert.deepEqual(f.parentReads, [deleted.id, other.id]);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.replies, []);
});
