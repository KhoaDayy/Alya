import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ButtonStyle, ChannelType, ComponentType, DiscordAPIError, MessageFlags, MessageFlagsBitField, PermissionsBitField } from 'discord.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createDiscordActionStore } from '../dist/db/discord-actions.js';
import { approvalCard, approvalOutcome } from '../dist/discord/approval-card.js';
import { createHeartbeatManager } from '../dist/heartbeat/manage.js';
import { createHeartbeatStore } from '../dist/heartbeat/store.js';

test('the approval card says what will happen, who asked and when it expires', () => {
  const card = approvalCard({ title: 'Tạo lịch', body: '```text\nNội dung: @everyone **x**\n```', requesterId: '42',
    expiresAt: 1_800_000_000_000, buttons: { prefix: 'alya:heartbeat:', id: 'abc' } });
  assert.equal(card.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(card.allowedMentions, { parse: [] }, 'naming the requester never pings');
  const [what, meta, row] = card.components;
  assert.match(what.content, /^### Tạo lịch\n```text\nNội dung: @everyone/, 'untrusted text stays inside its code fence');
  assert.equal(meta.content, '-# Yêu cầu bởi <@42> · hết hạn <t:1800000000:R>');
  assert.equal(row.type, ComponentType.ActionRow);
  assert.deepEqual(row.components.map(({ label, style, custom_id }) => [label, style, custom_id]), [
    ['Xác nhận', ButtonStyle.Primary, 'alya:heartbeat:confirm:abc'], ['Hủy', ButtonStyle.Secondary, 'alya:heartbeat:cancel:abc'],
  ], 'the custom_ids match the existing handlers');
  assert.equal(approvalCard({ title: 'X', requesterId: '42' }).components.length, 2, 'no buttons until the proposal exists');
  assert.deepEqual(approvalOutcome('Đã hủy.').components, [{ type: ComponentType.TextDisplay, content: 'Đã hủy.' }]);
});

function heartbeatSetup(t, { rejectStub = false, rejectFinalStub = false } = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const channels = createChannelWhitelist(db);
  channels.add('server', 'channel');
  const store = createHeartbeatStore(db);
  const heartbeat = createHeartbeatManager(store, channels, new Set(['linh', 'minh']), createDiscordActionStore(db));
  const all = new PermissionsBitField(PermissionsBitField.All);
  const channel = { id: 'channel', guildId: 'server', type: ChannelType.GuildText, isThread: () => false, isSendable: () => true,
    permissionsFor: () => all };
  const guild = { id: 'server', members: { me: { id: 'alya' }, fetch: async options => ({ id: typeof options === 'string' ? options : options.user }) },
    channels: { fetch: async () => channel, cache: new Map() } };
  const sent = [];
  const refused = () => new DiscordAPIError({ message: 'Invalid Form Body', code: 50035 }, 50035, 400, 'POST', '/messages', {});
  const message = { id: '30', guildId: 'server', channelId: 'channel', guild, channel, author: { id: 'linh' }, member: { id: 'linh' },
    async reply(options) {
      if (rejectStub && options.flags === MessageFlags.IsComponentsV2) throw refused();
      const card = { id: '40', reference: { messageId: '30' }, sent: options, edits: [],
        flags: new MessageFlagsBitField(options.flags ?? 0),
        edit: async edit => {
          // Discord accepted the stub but refuses the edit that adds its button.
          if (rejectFinalStub && edit.flags === MessageFlags.IsComponentsV2) throw refused();
          card.edits.push(edit);
        } };
      sent.push(card);
      return card;
    } };
  return { heartbeat, store, message, sent, guild };
}

async function propose(heartbeat, message, action = { action: 'create', interval_minutes: 60, instruction: 'Nhắc uống nước.' }) {
  const tool = heartbeat.tool(message, () => true);
  return tool.prepare(JSON.stringify(action)).run();
}

const rowOf = payload => (payload.components ?? []).find(item => item.type === ComponentType.ActionRow);
const textOf = payload => payload.content ?? (payload.components ?? []).filter(item => item.type === ComponentType.TextDisplay)
  .map(item => item.content).join('\n');

function clicker(heartbeat, card, guild) {
  const replies = [];
  const edits = [];
  const privateCard = { id: 'private', flags: new MessageFlagsBitField(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral),
    interactionMetadata: { interactedMessageId: card.id } };
  const press = (actor, customId, message) => heartbeat.handleButton({
    id: `click-${actor}-${replies.length}-${edits.length}`, customId, guildId: 'server', channelId: 'channel', guild, user: { id: actor },
    message, channel: { messages: { fetch: async id => id === card.id ? card : null } }, inCachedGuild: () => true,
    deferUpdate: async () => {}, editReply: async value => { edits.push(value); },
    reply: async value => { replies.push(value); }, followUp: async value => { replies.push(value); },
  }, new AbortController().signal);
  return { replies, edits, privateCard, press };
}

test('a reminder replies publicly with a stub; only the requester opens the private card, and the result is public', async t => {
  const { heartbeat, store, message, sent, guild } = heartbeatSetup(t);
  assert.deepEqual(await propose(heartbeat, message), { confirmation_required: true });
  const [card] = sent;
  const stub = card.edits.at(-1);
  assert.match(textOf(stub), /Đề xuất đổi lịch[\s\S]*Chỉ <@linh> xem và xác nhận được · hết hạn <t:\d+:R>/);
  assert.doesNotMatch(textOf(stub), /Nhắc uống nước|Tạo lịch/, 'the public stub has no details');
  const [view] = rowOf(stub).components;
  assert.equal(view.label, 'Xem đề xuất');

  const { replies, edits, privateCard, press } = clicker(heartbeat, card, guild);
  await press('minh', view.custom_id, card);
  assert.match(replies.at(-1).content, /không còn khả dụng/, 'another admin cannot open it');
  await press('linh', view.custom_id, card);
  const opened = replies.at(-1);
  assert.equal(opened.flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral, 'the details are shown only to the requester');
  assert.match(textOf(opened), /### Tạo lịch[\s\S]*Nhắc uống nước/);
  const [confirm] = rowOf(opened).components;

  await press('minh', confirm.custom_id, privateCard);
  assert.equal(store.list('server').length, 0, 'another admin cannot confirm');
  await press('linh', confirm.custom_id, privateCard);
  assert.equal(store.list('server').length, 1);
  assert.deepEqual(edits.at(-1).components, [{ type: ComponentType.TextDisplay, content: 'Đã thực hiện thay đổi lịch.' }]);
  assert.match(textOf(card.edits.at(-1)), /Tạo lịch\*\*: đã thực hiện theo xác nhận của <@linh>/, 'the result is posted publicly');
  assert.equal(rowOf(card.edits.at(-1)), undefined);

  await press('linh', confirm.custom_id, privateCard);
  assert.match(replies.at(-1).content, /không còn khả dụng/, 'a replayed confirmation is refused');
  assert.equal(store.list('server').length, 1);
});

test('cancel and expiry only neutralize the public stub', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cancelled = heartbeatSetup(t);
  await propose(cancelled.heartbeat, cancelled.message);
  const [card] = cancelled.sent;
  const { replies, privateCard, press } = clicker(cancelled.heartbeat, card, cancelled.guild);
  await press('linh', rowOf(card.edits.at(-1)).components[0].custom_id, card);
  const [, cancel] = rowOf(replies.at(-1)).components;
  await press('linh', cancel.custom_id, privateCard);
  assert.match(textOf(card.edits.at(-1)), /đã được hủy/);
  assert.equal(cancelled.store.list('server').length, 0);

  const expiring = heartbeatSetup(t);
  await propose(expiring.heartbeat, expiring.message);
  const [stale] = expiring.sent;
  t.mock.timers.tick(24 * 60 * 60_000);
  assert.match(textOf(stale.edits.at(-1)), /đã hết hạn/);
  assert.equal(rowOf(stale.edits.at(-1)), undefined);
});

test('a refused stub falls back to text, and a refused button edit keeps the stub usable in the same message', async t => {
  const text = heartbeatSetup(t, { rejectStub: true });
  await propose(text.heartbeat, text.message);
  assert.match(text.sent[0].sent.content, /Đề xuất đổi lịch/);
  assert.equal(rowOf(text.sent[0].edits.at(-1)).components[0].label, 'Xem đề xuất');

  const kept = heartbeatSetup(t, { rejectFinalStub: true });
  assert.deepEqual(await propose(kept.heartbeat, kept.message), { confirmation_required: true });
  const final = kept.sent[0].edits.at(-1);
  assert.equal(final.flags, undefined, 'the V2 message keeps its flag');
  assert.match(final.components[0].content, /Chỉ <@linh> xem và xác nhận được/);
  assert.equal(rowOf(final).components[0].label, 'Xem đề xuất');
});

test('a confirmation card made before stubs still confirms on the public message', async t => {
  const { heartbeat, store, message, sent, guild } = heartbeatSetup(t);
  await propose(heartbeat, message);
  const [card] = sent;
  const id = rowOf(card.edits.at(-1)).components[0].custom_id.split(':').at(-1);
  const { edits, press } = clicker(heartbeat, card, guild);
  // Old cards carried Xác nhận on the public message itself.
  await press('linh', `alya:heartbeat:confirm:${id}`, { id: card.id, reference: card.reference, flags: new MessageFlagsBitField(0) });
  assert.equal(store.list('server').length, 1);
  assert.deepEqual(edits.at(-1), { content: 'Đã thực hiện thay đổi lịch.', allowedMentions: { parse: [], repliedUser: false }, components: [] });
});
