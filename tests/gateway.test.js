import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Collection, Events, MessageFlags, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createToolTrace } from '../dist/db/tool-trace.js';
import { pinPilotCommand } from '../dist/discord/action-interactions.js';
import { registerGateway } from '../dist/discord/gateway.js';

function wireGateway(t, actionRules, actionInteractions) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const channels = createChannelWhitelist(db);
  const trace = createToolTrace(db);
  const handlers = new Map();
  const client = {
    on: (event, handler) => handlers.set(event, handler),
    once: (event, handler) => handlers.set(event, handler),
  };
  registerGateway(client, new Set(['server-test']), channels, createUsageLedger(db), undefined, trace, actionRules, actionInteractions);
  return { channels, handlers, trace };
}

test('trace is ephemeral and limited to the authorized current channel', async t => {
  const { handlers, channels, trace } = wireGateway(t);
  const guildId = 'server-test';
  const channelId = '123456789012345678';
  channels.add(guildId, channelId);
  function record(channelId, toolName, durationMs) {
    const turnId = randomUUID();
    trace.record({ guildId, channelId }, {
      turnId, turnKind: 'discord', callId: `${turnId}:1`, callIndex: 1, toolName,
      status: 'ok', attempts: 1, durationMs, truncated: false,
    });
  }
  record(channelId, 'web_search', 143);
  record('elsewhere', 'private_tool', 95);
  const replies = [];
  const interaction = {
    commandName: 'alya', guildId, channelId, inGuild: () => true, isChatInputCommand: () => true,
    options: { getSubcommand: () => 'trace', getSubcommandGroup: () => null },
    reply: async reply => { replies.push(reply); },
  };
  const handle = handlers.get(Events.InteractionCreate);
  await handle({ ...interaction, memberPermissions: new PermissionsBitField(PermissionFlagsBits.ViewChannel) });
  assert.match(replies.at(-1).content, /Quản lý máy chủ/);
  const permissions = new PermissionsBitField([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ViewChannel]);
  await handle({ ...interaction, memberPermissions: permissions });
  assert.match(replies.at(-1).content, /web_search.*143 ms/);
  assert.doesNotMatch(replies.at(-1).content, /private_tool|quota|USD/);
  assert.ok(replies.every(reply => reply.flags === MessageFlags.Ephemeral));
});

test('startup and joins register commands in allowed guilds and leave other guilds', async (t) => {
  t.mock.method(console, 'info', () => {});
  const { handlers } = wireGateway(t);
  const registered = [];
  const left = [];
  function guild(id) {
    return {
      id,
      available: true,
      commands: { create: async (command) => registered.push([id, command.name]) },
      leave: async () => left.push(id),
    };
  }
  const guilds = ['server-test', 'outside-at-start'].map(guild);
  for (const entry of guilds) {
    await handlers.get(Events.GuildAvailable)(entry);
  }
  assert.deepEqual(registered, []);
  assert.deepEqual(left, []);

  await handlers.get(Events.ClientReady)({
    user: { id: 'bot' },
    guilds: { cache: new Collection(guilds.map((entry) => [entry.id, entry])) },
  });
  await handlers.get(Events.GuildCreate)(guild('joined-outside'));
  assert.deepEqual(registered, [['server-test', 'alya'], ['server-test', 'memory'], ['server-test', 'skill']]);
  assert.deepEqual(left, ['outside-at-start', 'joined-outside']);
});

test('the pin context menu is registered only for a configured pilot guild with a model', async t => {
  t.mock.method(console, 'info', () => {});
  for (const [guildId, enabled, expected] of [
    ['server-test', true, true], ['server-test', false, false], ['different-guild', true, false],
  ]) {
    const { handlers } = wireGateway(t, [{ guildId, channelId: 'test-channel', action: 'discord_pin_message' }], { enabled });
    const registered = [];
    const guild = { id: 'server-test', available: true, commands: { create: async command => { registered.push(command); } } };
    await handlers.get(Events.ClientReady)({ user: { id: 'bot' }, guilds: { cache: new Collection([[guild.id, guild]]) } });
    assert.equal(registered.includes(pinPilotCommand), expected);
  }
});

test('only managers in an allowed guild can change the whitelist', async (t) => {
  const { channels, handlers } = wireGateway(t);
  const interact = handlers.get(Events.InteractionCreate);
  const replies = [];
  const channelId = '987654321012345678';
  const command = {
    commandName: 'alya',
    guildId: 'server-test',
    isChatInputCommand: () => true,
    inGuild: () => true,
    memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
    options: {
      getSubcommandGroup: () => 'channel',
      getSubcommand: () => 'add',
      getChannel: () => ({ id: channelId }),
      getString: () => null,
    },
    reply: async (response) => replies.push(response),
  };

  await interact({ ...command, guildId: 'outside' });
  await interact({ ...command, inGuild: () => false });
  assert.deepEqual(replies, []);
  assert.equal(channels.has('outside', channelId), false);

  await interact({ ...command, memberPermissions: new PermissionsBitField() });
  assert.match(replies.at(-1).content, /Quản lý máy chủ/);
  assert.equal(channels.has(command.guildId, channelId), false);

  await interact(command);
  assert.equal(channels.has(command.guildId, channelId), true);
  await interact({
    ...command,
    options: { ...command.options, getSubcommand: () => 'list' },
  });
  assert.equal(replies.at(-1).content, `<#${channelId}>`);
  assert.ok(replies.every((reply) => reply.flags === MessageFlags.Ephemeral));

  await interact({
    ...command,
    options: { ...command.options, getSubcommand: () => 'remove' },
  });
  assert.equal(channels.has(command.guildId, channelId), false);

  await interact(command);
  await interact({
    ...command,
    options: {
      ...command.options,
      getSubcommand: () => 'remove',
      getChannel: () => null,
      getString: () => channelId,
    },
  });
  assert.equal(channels.has(command.guildId, channelId), false);

  await interact(command);
  handlers.get(Events.ThreadDelete)({ guildId: command.guildId, id: channelId });
  assert.equal(channels.has(command.guildId, channelId), false);

  await interact({
    ...command,
    options: {
      ...command.options,
      getSubcommandGroup: () => null,
      getSubcommand: () => 'usage',
    },
  });
  assert.match(replies.at(-1).content, /Sử dụng AI tháng/);
  assert.doesNotMatch(replies.at(-1).content, /Hạn mức/);
  assert.equal(replies.at(-1).flags, MessageFlags.Ephemeral);
});

test('the discovered memory command handles interactions and unknown commands are ignored', async t => {
  const { handlers } = wireGateway(t);
  const interact = handlers.get(Events.InteractionCreate);
  const replies = [];
  const interaction = {
    commandName: 'memory',
    guildId: 'server-test',
    isChatInputCommand: () => true,
    inGuild: () => true,
    reply: async response => replies.push(response),
  };
  await interact({ ...interaction, commandName: 'unknown' });
  assert.deepEqual(replies, []);

  await interact(interaction);
  assert.equal(replies[0].content, 'Bộ nhớ đang chưa hoạt động.');
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
});
