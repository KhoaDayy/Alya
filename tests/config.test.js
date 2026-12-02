import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readDiscordConfig, readRouterConfig, readToolConfig } from '../dist/config.js';

test('Discord config validates and deduplicates guild IDs', () => {
  assert.deepEqual(readDiscordConfig({
    DISCORD_TOKEN: 'test-token',
    ALLOWED_GUILD_IDS: '123456789012345678, 234567890123456789, 123456789012345678',
  }), {
    token: 'test-token',
    allowedGuildIds: new Set(['123456789012345678', '234567890123456789']),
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

test('an unsupported image route disables only image generation and warns without logging the value', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const unsupported = 'unsupported-image-model';
  assert.deepEqual(readToolConfig({
    AI_IMAGE_MODEL: unsupported,
    AI_WEB_SEARCH_MODEL: 'brave',
    AI_WEB_FETCH_MODEL: 'exa',
  }), { searchModel: 'brave', fetchModel: 'exa', imageModel: undefined });
  assert.equal(warn.mock.callCount(), 1);
  const warning = warn.mock.calls[0].arguments.join(' ');
  assert.match(warning, /AI_IMAGE_MODEL.*tắt tính năng tạo ảnh/);
  assert.ok(!warning.includes(unsupported));
});

test('startup reaches Discord login with the documented legacy Gemini image model', () => {
  const legacyImageModel = 'gemini/gemini-2.5-flash-image';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { Client } from 'discord.js';
    globalThis.fetch = () => { throw new Error('Unexpected network request'); };
    Client.prototype.login = async () => { console.log('Mock Discord login'); };
    await import('./dist/index.js');
    process.emit('SIGTERM');
  `], {
    cwd: new URL('../', import.meta.url),
    env: {
      DISCORD_TOKEN: 'mock-discord-token',
      ALLOWED_GUILD_IDS: '123456789012345678',
      AI_API_KEY: 'mock-router-key',
      AI_BASE_URL: 'http://127.0.0.1:1/v1',
      AI_IMAGE_MODEL: legacyImageModel,
      AI_VISION_ENABLED: 'true',
      SQLITE_PATH: ':memory:',
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /Mock Discord login/);
  assert.match(child.stderr, /AI_IMAGE_MODEL/);
  assert.ok(!child.stderr.includes(legacyImageModel));
});
