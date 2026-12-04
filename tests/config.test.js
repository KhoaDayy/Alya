import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBudgetLimit, readDiscordConfig, readRouterConfig, readToolConfig } from '../dist/config.js';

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
  const custom = readRouterConfig({ AI_API_KEY: 'test-key', AI_CHAT_MODEL: 'alya-chat', AI_VISION_MODEL: 'custom/vision' });
  assert.equal(custom.chatModel, 'alya-chat');
  assert.equal(custom.visionModel, 'custom/vision');
  assert.equal(readToolConfig({ AI_IMAGE_MODEL: 'custom/image' }).imageModel, 'custom/image');
});

test('monthly budget configuration is optional and accepts a positive USD cap', () => {
  assert.equal(readBudgetLimit({}), null);
  assert.equal(readBudgetLimit({ BUDGET_MONTHLY_USD: '' }), null);
  assert.equal(readBudgetLimit({ BUDGET_MONTHLY_USD: '2.50' }), 2_500_000_000_000);
  assert.throws(() => readBudgetLimit({ BUDGET_MONTHLY_USD: '0' }), /BUDGET_MONTHLY_USD/);
});

test('web tool config accepts 9router combos, provider routes and optional fallback prices', () => {
  assert.deepEqual(readToolConfig({
    AI_WEB_SEARCH_MODEL: 'search-combo',
    AI_WEB_FETCH_MODEL: 'fetch-combo',
    AI_WEB_SEARCH_PRICE_USD: '0.02',
    AI_WEB_FETCH_PRICE_USD: '0.003',
  }), {
    searchModel: 'search-combo',
    fetchModel: 'fetch-combo',
    searchRouteKind: 'auto',
    fetchRouteKind: 'auto',
    imageModel: undefined,
    searchPricePicos: 20_000_000_000,
    fetchPricePicos: 3_000_000_000,
  });
  assert.equal(readToolConfig({ AI_WEB_SEARCH_MODEL: 'brave' }).searchModel, 'brave');
  assert.equal(readToolConfig({ AI_WEB_FETCH_MODEL: 'exa' }).fetchModel, 'exa');
  assert.equal(readToolConfig({ AI_WEB_FETCH_MODEL: 'exa/fetch' }).fetchModel, 'exa/fetch');
  assert.equal(readToolConfig({ AI_WEB_SEARCH_MODEL: 'Brave_1/search:v2.0' }).searchModel, 'Brave_1/search:v2.0');
  assert.equal(readToolConfig({ AI_WEB_SEARCH_MODEL: '', AI_WEB_SEARCH_PRICE_USD: '' }).searchModel, undefined);
  assert.equal(readToolConfig({ AI_WEB_SEARCH_PRICE_USD: '' }).searchPricePicos, undefined);
  assert.equal(readToolConfig({}).fetchModel, undefined);
});

test('web tool config rejects unsafe routes and fallback prices that cannot be charged', () => {
  for (const field of ['AI_WEB_SEARCH_ROUTE_KIND', 'AI_WEB_FETCH_ROUTE_KIND']) {
    assert.throws(() => readToolConfig({ [field]: 'provider' }), new RegExp(field));
  }
  for (const field of ['AI_WEB_SEARCH_MODEL', 'AI_WEB_FETCH_MODEL']) {
    for (const invalid of [' ', 'route name', 'route\n', '../route', 'https://host/route', 'route?key=secret']) {
      assert.throws(() => readToolConfig({ [field]: invalid }), new RegExp(field));
    }
  }
  for (const field of ['AI_WEB_SEARCH_PRICE_USD', 'AI_WEB_FETCH_PRICE_USD']) {
    for (const invalid of [' ', '0', '-1', 'Infinity', '0x10', '0.0000000000001', '9008']) {
      assert.throws(() => readToolConfig({ [field]: invalid }), new RegExp(field));
    }
  }
});
