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

function heartbeatSetup(t, { rejectCard = false, rejectFinalCard = false } = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const channels = createChannelWhitelist(db);
  channels.add('server', 'channel');
  const store = createHeartbeatStore(db);
  const heartbeat = createHeartbeatManager(store, channels, new Set(['linh']), createDiscordActionStore(db));
  const all = new PermissionsBitField(PermissionsBitField.All);
  const channel = { id: 'channel', guildId: 'server', type: ChannelType.GuildText, isThread: () => false, isSendable: () => true,
    permissionsFor: () => all };
  const guild = { id: 'server', members: { me: { id: 'alya' }, fetch: async options => ({ id: typeof options === 'string' ? options : options.user }) },
    channels: { fetch: async () => channel, cache: new Map() } };
  const sent = [];
  let attempts = 0;
  const message = { id: '30', guildId: 'server', channelId: 'channel', guild, channel, author: { id: 'linh' }, member: { id: 'linh' },
    async reply(options) {
      attempts++;
      if (rejectCard && options.flags === MessageFlags.IsComponentsV2) {
        throw new DiscordAPIError({ message: 'Invalid Form Body', code: 50035 }, 50035, 400, 'POST', '/messages', {});
      }
      const card = { id: '40', reference: { messageId: '30' }, sent: options, edits: [], edit: async edit => {
        // Discord accepted the preview but refuses the full card when the buttons are added.
        if (rejectFinalCard && edit.flags === MessageFlags.IsComponentsV2) {
          throw new DiscordAPIError({ message: 'Invalid Form Body', code: 50035 }, 50035, 400, 'PATCH', '/messages', {});
        }
        card.edits.push(edit);
      } };
      sent.push(card);
      return card;
    } };
  return { heartbeat, store, message, sent, guild, attempts: () => attempts };
}

async function propose(heartbeat, message) {
  const tool = heartbeat.tool(message, () => true);
  const command = tool.prepare(JSON.stringify({ action: 'create', interval_minutes: 60, instruction: 'Nhắc uống nước.' }));
  return command.run();
}

function confirmEvent(card, guild, flags, actor = 'linh') {
  const edits = [];
  const denied = [];
  // Both the shared card and the text card carry the buttons in an action row.
  const row = card.edits.at(-1).components.find(item => item.type === ComponentType.ActionRow);
  const event = { id: `click-${actor}`, customId: row.components[0].custom_id, guildId: 'server', channelId: 'channel', guild, user: { id: actor },
  message: { id: card.id, reference: card.reference, flags: new MessageFlagsBitField(flags) }, inCachedGuild: () => true,
  deferUpdate: async () => {}, editReply: async value => { edits.push(value); },
  reply: async value => { denied.push(value); }, followUp: async value => { denied.push(value); } };
  return { event, edits, denied };
}

test('a reminder confirmation uses the shared card and gives a card outcome', async t => {
  const { heartbeat, store, message, sent, guild } = heartbeatSetup(t);
  await propose(heartbeat, message);
  const [card] = sent;
  assert.equal(card.sent.flags, MessageFlags.IsComponentsV2);
  assert.match(card.edits.at(-1).components[0].content, /### Tạo lịch[\s\S]*Nhắc uống nước/);
  assert.match(card.edits.at(-1).components[1].content, /Yêu cầu bởi <@linh> · hết hạn <t:\d+:R>/);

  const stranger = confirmEvent(card, guild, MessageFlags.IsComponentsV2, 'minh');
  await heartbeat.handleButton(stranger.event, new AbortController().signal);
  assert.equal(stranger.denied[0].flags, MessageFlags.Ephemeral, 'another user cannot confirm');
  assert.equal(store.list('server').length, 0);

  const owner = confirmEvent(card, guild, MessageFlags.IsComponentsV2);
  await heartbeat.handleButton(owner.event, new AbortController().signal);
  assert.equal(store.list('server').length, 1);
  assert.deepEqual(owner.edits[0].components, [{ type: ComponentType.TextDisplay, content: 'Đã thực hiện thay đổi lịch.' }]);
  assert.equal(owner.edits[0].content, undefined, 'a V2 card keeps its flag and shows the outcome as a text display');
});

test('a rejected card falls back to the text card, and text cards keep the text outcome', async t => {
  const { heartbeat, store, message, sent, guild, attempts } = heartbeatSetup(t, { rejectCard: true });
  await propose(heartbeat, message);
  assert.equal(attempts(), 2);
  const [card] = sent;
  assert.match(card.sent.content, /\*\*Tạo lịch\*\*/);
  assert.match(card.edits.at(-1).content, /Xác nhận trước <t:\d+:t>/);

  const owner = confirmEvent(card, guild, 0);
  await heartbeat.handleButton(owner.event, new AbortController().signal);
  assert.equal(store.list('server').length, 1);
  assert.deepEqual(owner.edits[0], { content: 'Đã thực hiện thay đổi lịch.', allowedMentions: { parse: [], repliedUser: false }, components: [] });
});

test('a card refused when its buttons are added falls back to the text card in the same message', async t => {
  const { heartbeat, store, message, sent, guild } = heartbeatSetup(t, { rejectFinalCard: true });
  const result = await propose(heartbeat, message);
  assert.deepEqual(result, { confirmation_required: true });
  const [card] = sent;
  assert.equal(card.sent.flags, MessageFlags.IsComponentsV2, 'the preview was a V2 card');
  const final = card.edits.at(-1);
  assert.equal(final.flags, undefined, 'the message keeps its V2 flag; the edit does not try to change it');
  assert.equal(final.components[0].type, ComponentType.TextDisplay);
  assert.match(final.components[0].content, /\*\*Tạo lịch\*\*[\s\S]*Xác nhận trước <t:\d+:t>/);
  assert.equal(final.components[1].type, ComponentType.ActionRow, 'the text card keeps working buttons');

  const owner = confirmEvent(card, guild, MessageFlags.IsComponentsV2);
  await heartbeat.handleButton(owner.event, new AbortController().signal);
  assert.equal(store.list('server').length, 1, 'the same message and binding still confirm');
  assert.deepEqual(owner.edits[0].components, [{ type: ComponentType.TextDisplay, content: 'Đã thực hiện thay đổi lịch.' }]);
});
