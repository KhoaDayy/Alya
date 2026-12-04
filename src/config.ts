import { z } from 'zod';
import { deepInfraChatRoute, geminiVisionRoute, picosPerUsd } from './budget/pricing.js';
import { discordActionNames } from './tools/contracts.js';
import type { DiscordAction } from './tools/contracts.js';

const nonempty = z.string().trim().min(1);
const snowflake = z.string().regex(/^[1-9]\d{16,19}$/);

export type DiscordActionRule = {
  readonly guildId: string;
  readonly channelId: string;
  readonly action: DiscordAction;
};

const databaseSchema = z.object({
  SQLITE_PATH: nonempty.default('./data/alya.sqlite'),
});

const deploymentSchema = z.discriminatedUnion('ALYA_ENV', [
  z.object({ ALYA_ENV: z.literal('production') }),
  z.object({ ALYA_ENV: z.literal('staging'), DISCORD_APPLICATION_ID: snowflake }),
]);

const discordSchema = databaseSchema.extend({
  DISCORD_TOKEN: nonempty,
  BOT_ADMIN_IDS: z.string().default('')
    .transform(value => value.trim() ? value.split(',').map(id => id.trim()) : [])
    .pipe(z.array(snowflake)),
  ALLOWED_GUILD_IDS: z.string()
    .transform((value) => value.split(',').map((id) => id.trim()))
    .pipe(z.array(snowflake).min(1)),
  DISCORD_ACTION_ALLOWLIST: z.string().trim().default('')
    .transform(value => value ? [...new Set(value.split(',').map(rule => rule.trim()))] : [])
    .transform(rules => rules.map(rule => rule.split(':')))
    .pipe(z.array(z.tuple([snowflake, snowflake, z.enum(discordActionNames)]))),
}).refine(config => config.DISCORD_ACTION_ALLOWLIST.every(([guildId]) => config.ALLOWED_GUILD_IDS.includes(guildId)), {
  path: ['DISCORD_ACTION_ALLOWLIST'],
});

const routerSchema = z.object({
  AI_BASE_URL: z.url({ protocol: /^https?$/ }).default('http://127.0.0.1:20128/v1'),
  AI_API_KEY: nonempty,
  AI_CHAT_MODEL: nonempty.default(deepInfraChatRoute),
  AI_VISION_MODEL: nonempty.default(geminiVisionRoute),
  AI_VISION_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
});

const jevSchema = z.object({
  JEV_API_KEY: nonempty,
  JEV_BASE_URL: z.url({ protocol: /^https?$/ }).refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  }).default('https://api.typesafe.ai/v1'),
});

const webModel = z.union([z.literal(''), z.string().regex(/^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)*$/i)]).default('');
const optionalUsd = z.union([
  z.literal('').transform(() => undefined),
  z.string().regex(/^(?:\d+(?:\.\d+)?|\.\d+)$/)
    .transform(value => Math.round(Number(value) * picosPerUsd))
    .pipe(z.number().int().positive()),
]).optional();
const webRouteKind = z.enum(['auto', 'combo']).default('auto');

const toolSchema = z.object({
  AI_WEB_SEARCH_MODEL: webModel,
  AI_WEB_FETCH_MODEL: webModel,
  AI_WEB_SEARCH_ROUTE_KIND: webRouteKind,
  AI_WEB_FETCH_ROUTE_KIND: webRouteKind,
  AI_IMAGE_MODEL: webModel,
  AI_WEB_SEARCH_PRICE_USD: optionalUsd,
  AI_WEB_FETCH_PRICE_USD: optionalUsd,
});

const budgetSchema = z.object({ BUDGET_MONTHLY_USD: optionalUsd });

export class ConfigurationError extends Error {}

function parseConfig<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    throw new ConfigurationError(`Thiếu hoặc sai cấu hình: ${fields.join(', ')}`);
  }
  return result.data;
}

export function readDiscordConfig(env = process.env) {
  const config = parseConfig(discordSchema, env);
  return {
    token: config.DISCORD_TOKEN,
    allowedGuildIds: new Set(config.ALLOWED_GUILD_IDS),
    actionRules: config.DISCORD_ACTION_ALLOWLIST.map(([guildId, channelId, action]): DiscordActionRule => ({
      guildId, channelId, action,
    })),
    botAdminIds: new Set(config.BOT_ADMIN_IDS),
    sqlitePath: config.SQLITE_PATH,
  };
}

export function readDeploymentConfig(env = process.env) {
  const config = parseConfig(deploymentSchema, { ...env, ALYA_ENV: env.ALYA_ENV ?? 'production' });
  return {
    environment: config.ALYA_ENV,
    stagingApplicationId: config.ALYA_ENV === 'staging' ? config.DISCORD_APPLICATION_ID : undefined,
  };
}

export function readRouterConfig(env = process.env) {
  const config = parseConfig(routerSchema, env);
  return {
    baseURL: config.AI_BASE_URL,
    apiKey: config.AI_API_KEY,
    chatModel: config.AI_CHAT_MODEL,
    visionModel: config.AI_VISION_MODEL,
    visionEnabled: config.AI_VISION_ENABLED,
  };
}

export function readDatabasePath(env = process.env): string {
  return parseConfig(databaseSchema, env).SQLITE_PATH;
}

export function readBudgetLimit(env = process.env): number | null {
  return parseConfig(budgetSchema, env).BUDGET_MONTHLY_USD ?? null;
}

export function readJevConfig(env = process.env) {
  if (!env.JEV_API_KEY?.trim()) return;
  const config = parseConfig(jevSchema, env);
  return {
    apiKey: config.JEV_API_KEY,
    baseURL: config.JEV_BASE_URL,
  };
}

export function readToolConfig(env = process.env) {
  const config = parseConfig(toolSchema, env);
  return {
    searchModel: config.AI_WEB_SEARCH_MODEL || undefined,
    fetchModel: config.AI_WEB_FETCH_MODEL || undefined,
    searchRouteKind: config.AI_WEB_SEARCH_ROUTE_KIND,
    fetchRouteKind: config.AI_WEB_FETCH_ROUTE_KIND,
    imageModel: config.AI_IMAGE_MODEL || undefined,
    searchPricePicos: config.AI_WEB_SEARCH_PRICE_USD,
    fetchPricePicos: config.AI_WEB_FETCH_PRICE_USD,
  };
}
