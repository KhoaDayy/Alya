import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { applyProviderEnv } from '../scripts/staging-env.mjs';

const template = readFileSync(new URL('../.env.staging.example', import.meta.url), 'utf8');

test('staging init copies only provider credentials and the selected model and route settings', () => {
  const allowed = {
    AI_API_KEY: 'staging#router-key',
    JEV_API_KEY: 'staging jev key',
    AI_CHAT_MODEL: 'example/chat',
    AI_IMAGE_MODEL: 'example/image',
    AI_VISION_ENABLED: 'false',
    AI_VISION_MODEL: 'example/vision',
    AI_WEB_FETCH_MODEL: 'example/fetch',
    AI_WEB_SEARCH_MODEL: 'example/search',
    JEV_BASE_URL: 'https://jev.example/v1',
  };
  const source = {
    ...allowed,
    DISCORD_TOKEN: 'other-bot-token',
    DISCORD_APPLICATION_ID: '123456789012345678',
    ALLOWED_GUILD_IDS: '234567890123456789',
    ALYA_ENV: 'production',
    SQLITE_PATH: 'C:/production/data/alya.sqlite',
    ALYA_SKILLS_DIR: 'C:/production/data/skills',
    ALYA_SKILLS_STORE: 'C:/production/data/skills-store.sqlite',
    ALYA_SKILLS_EXTERNAL_DIRS: 'C:/production/skills',
    AI_BASE_URL: 'https://router.example/v1',
    AI_WEB_SEARCH_ROUTE_KIND: 'combo',
    BUDGET_MONTHLY_USD: '5',
  };
  for (const newline of ['\n', '\r\n']) {
    const windowsOrUnixTemplate = template.replace(/\r?\n/g, newline);
    assert.deepEqual({ ...parseEnv(applyProviderEnv(windowsOrUnixTemplate, source)) }, { ...parseEnv(template), ...allowed });
  }
  assert.equal(Object.hasOwn(parseEnv(template), 'BUDGET_MONTHLY_USD'), false);
});

test('missing provider settings keep the staging template defaults', () => {
  assert.equal(applyProviderEnv(template, { AI_WEB_SEARCH_MODEL: '', SQLITE_PATH: 'C:/production/db.sqlite' }), template);
});
