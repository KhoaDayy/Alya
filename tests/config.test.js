import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDiscordConfig, readRouterConfig } from '../dist/config.js';

test('Discord config validates and deduplicates guild IDs', () => {
  assert.deepEqual(readDiscordConfig({
    DISCORD_TOKEN: 'test-token',
    ALLOWED_GUILD_IDS: '123456789012345678, 234567890123456789, 123456789012345678',
  }), {
    token: 'test-token',
    allowedGuildIds: new Set(['123456789012345678', '234567890123456789']),
    actionRules: [],
    botAdminIds: new Set(),
    sqlitePath: './data/alya.sqlite',
  });
  assert.throws(
    () => readDiscordConfig({ DISCORD_TOKEN: 'test-token', ALLOWED_GUILD_IDS: 'not-an-id' }),
    /ALLOWED_GUILD_IDS/,
  );
  assert.throws(() => readDiscordConfig({}), /DISCORD_TOKEN, ALLOWED_GUILD_IDS/);
  const env = { DISCORD_TOKEN: 'test-token', ALLOWED_GUILD_IDS: '123456789012345678' };
  assert.deepEqual(readDiscordConfig({ ...env, BOT_ADMIN_IDS: ' 987654321012345678 , 987654321012345678 ' }).botAdminIds,
    new Set(['987654321012345678']));
  assert.throws(() => readDiscordConfig({ ...env, BOT_ADMIN_IDS: 'fake' }), /BOT_ADMIN_IDS/);
});

test('Discord action allowlist requires exact guild, channel and pilot action tuples', () => {
  const guildId = '123456789012345678';
  const channelId = '234567890123456789';
  const env = { DISCORD_TOKEN: 'test-token', ALLOWED_GUILD_IDS: guildId };
  const read = `${guildId}:${channelId}:discord_get_server_info`;
  const pin = `${guildId}:${channelId}:discord_pin_message`;
  assert.deepEqual(readDiscordConfig({ ...env, DISCORD_ACTION_ALLOWLIST: ` ${read}, ${pin}, ${read} ` }).actionRules, [
    { guildId, channelId, action: 'discord_get_server_info' },
    { guildId, channelId, action: 'discord_pin_message' },
  ]);
  for (const invalid of [
    `${guildId}:*:discord_get_server_info`,
    `${guildId}:${channelId}:*`,
    `${guildId}:${channelId}:discord_delete_message`,
    `${channelId}:${guildId}:discord_get_member_info`,
    `${read},`,
    `${read}:extra`,
  ]) {
    assert.throws(() => readDiscordConfig({ ...env, DISCORD_ACTION_ALLOWLIST: invalid }), /DISCORD_ACTION_ALLOWLIST/);
  }
});

test('router config requires the Alya key and accepts the priced DeepInfra route', () => {
  assert.deepEqual(readRouterConfig({ AI_API_KEY: 'test-key' }), {
    apiKey: 'test-key',
    baseURL: 'http://127.0.0.1:20128/v1',
    chatModel: 'deepinfra/tencent/Hy4-flash',
    visionModel: 'gemini/gemini-2.5-flash',
    visionEnabled: false,
  });
  assert.throws(() => readRouterConfig({}), /AI_API_KEY/);
  assert.throws(
    () => readRouterConfig({ AI_API_KEY: 'test-key', AI_BASE_URL: 'file:///v1' }),
    /AI_BASE_URL/,
  );
  assert.throws(
    () => readRouterConfig({ AI_API_KEY: 'test-key', AI_CHAT_MODEL: 'alya-chat' }),
    /AI_CHAT_MODEL/,
  );
});
