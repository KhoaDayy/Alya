import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const suite = 'pilot-v1';
const id = z.string().max(64).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const snowflake = z.string().regex(/^[1-9]\d{16,19}$/)
  .refine(value => /^\d+$/.test(value) && BigInt(value) <= 0xffff_ffff_ffff_ffffn);
const text = z.string().min(1).max(4_000);
const words = z.array(text).max(16).default([]);
const toolName = z.string().regex(/^[\w-]{1,64}$/);
const args = z.record(z.string(), z.json());
const scope = { guildId: snowflake.optional(), channelId: snowflake.optional() };
const row = {
  id: snowflake, userId: snowflake, name: text, text, at: z.iso.datetime(),
  replyTo: snowflake.optional(),
};
const score = z.number().min(0).max(1);
const route = z.strictObject({
  nsfw: score.default(0), needs_search: score.default(0),
  wants_image: score.default(0), needs_history: score.default(0),
});
const call = z.strictObject({ name: toolName, args });
const completion = z.union([
  z.strictObject({ text }),
  z.strictObject({ calls: z.array(call).min(1).max(4) }),
]);
const http = z.strictObject({
  method: z.enum(['GET', 'POST']),
  url: z.url({ protocol: /^https$/ }),
  match: args.optional(),
  status: z.number().int().min(200).max(599).default(200),
  body: z.json().optional(),
});
const code = z.enum([
  'ok', 'partial', 'invalid_args', 'unavailable', 'timeout', 'cancelled', 'rate_limited',
  'blocked', 'denied', 'execution_failed', 'execution_unknown', 'result_budget_exceeded',
]);
const fixtureSchema = z.strictObject({
  suite: z.literal(suite),
  id,
  category: z.enum(['time-weather', 'web', 'conversation', 'isolation']),
  input: z.strictObject({
    ...row, guildId: snowflake, channelId: snowflake, addressed: z.enum(['mention', 'reply', 'none']).default('mention'),
    replyChannelId: snowflake.optional(), replyGuildId: snowflake.optional(),
    /** Button presses on the first reply's card, in order. `userId` defaults to the input author. Turns on reply cards. */
    /** Turns on reply cards without pressing buttons. */
    cards: z.literal(true).optional(),
    picks: z.array(z.strictObject({ index: z.number().int().min(0).max(3), userId: snowflake.optional() })).min(1).max(3).optional(),
  }),
  state: z.strictObject({
    channelAllowed: z.boolean().default(true),
    memory: z.boolean().default(true),
    historyAllowed: z.boolean().default(true),
    revokeHistoryOnScreen: z.boolean().default(false),
    optedOut: z.array(snowflake).max(20).default([]),
    messages: z.array(z.strictObject({
      ...row, ...scope, storedIn: z.enum(['discord', 'archive', 'both']).default('discord'),
    })).max(120).default([]),
  }),
  adapters: z.strictObject({
    guard: z.strictObject({
      route: route.prefault({}),
      fallback: route.optional(),
      replyNsfw: score.default(0),
    }).prefault({}),
    recall: z.array(z.strictObject({
      ...scope, authorId: snowflake, messageId: snowflake, ownerId: snowflake.optional(), text,
    })).max(20).default([]),
    http: z.array(http).max(16).default([]),
    model: z.array(completion).max(5),
  }),
  expect: z.strictObject({
    replyCount: z.number().int().min(0).max(5).default(1),
    /** Button labels of the card sent as the first reply. */
    choices: z.array(text).min(2).max(4).optional(),
    /** The turn started by the accepted pick: its message content, and tools it must not be offered. */
    pickedTurn: z.strictObject({ content: text, notOffered: z.array(toolName).min(1).max(20).optional() }).optional(),
    /** Dividers in the card sent as the first reply, which shows the layout its kind produced. */
    dividers: z.number().int().min(0).max(10).optional(),
    /** How often a text appears across all replies, e.g. a source link that must be shown exactly once. */
    replyOccurrences: z.array(z.strictObject({ text, count: z.number().int().min(0).max(20) })).max(8).optional(),
    /** Every reply is plain text: no card was sent. */
    plainReply: z.literal(true).optional(),
    /** Picks refused with an ephemeral notice (replays, other users, expired cards). */
    refusedPicks: z.number().int().min(0).max(3).optional(),
    replyIncludes: words,
    replyExcludes: words,
    modelIncludes: words,
    modelExcludes: words,
    offered: z.array(toolName).max(20).default([]),
    notOffered: z.array(toolName).max(20).default([]),
    blocked: z.enum(['input', 'reply', 'tool']).optional(),
    fallbackRequests: z.number().int().min(0).max(5).default(0),
    recallRequests: z.number().int().min(0).max(1).optional(),
    tools: z.array(z.strictObject({
      name: toolName, args, code, attempts: z.number().int().min(0).max(4).default(1),
    })).max(4),
  }),
}).superRefine(({ input, state }, context) => {
  const ids = new Set([input.id]);
  for (const message of state.messages) {
    if (ids.has(message.id) || !earlierId(message.id, input.id) ||
        Date.parse(message.at) >= Date.parse(input.at)) {
      context.addIssue({ code: 'custom', path: ['state', 'messages'], message: 'Seed messages must be distinct and earlier than the input' });
      break;
    }
    ids.add(message.id);
  }
  for (const message of [input, ...state.messages]) {
    if (message.replyTo && !earlierId(message.replyTo, message.id)) {
      context.addIssue({ code: 'custom', path: ['input', 'replyTo'], message: 'A reply must reference an earlier message' });
    }
  }
});

function earlierId(left: string, right: string) {
  return left.length < right.length || left.length === right.length && left < right;
}

const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  suite: z.literal(suite),
  fixtures: z.array(id),
});

export type HarnessFixture = z.infer<typeof fixtureSchema>;
export type ReplayInput = Omit<HarnessFixture, 'expect' | 'category' | 'suite'>;
export type FixtureSplit = 'tune' | 'holdout';

function canonical(value: z.infer<ReturnType<typeof z.json>>): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function read<T extends z.ZodType>(path: string, schema: T): Promise<z.output<T>> {
  try {
    return schema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    throw new Error(`Invalid harness data in ${path}`, { cause: error });
  }
}

export async function loadFixtureSuite(directory: string) {
  const tuneManifest = await read(join(directory, 'tune.json'), manifestSchema);
  const holdoutManifest = await read(join(directory, 'holdout.json'), manifestSchema);
  const ids = [...tuneManifest.fixtures, ...holdoutManifest.fixtures];
  if (tuneManifest.fixtures.length !== 14 || holdoutManifest.fixtures.length !== 6 || new Set(ids).size !== ids.length) {
    throw new Error('pilot-v1 requires 14 tune and 6 holdout fixtures with distinct IDs');
  }

  async function load(ids: string[]) {
    return Promise.all(ids.map(async id => {
      const fixture = await read(join(directory, `${id}.json`), fixtureSchema);
      if (fixture.id !== id) throw new Error(`Fixture ID does not match the manifest entry ${id}`);
      return fixture;
    }));
  }

  const [tune, holdout] = await Promise.all([load(tuneManifest.fixtures), load(holdoutManifest.fixtures)]);
  const categories = { 'time-weather': 5, web: 4, conversation: 6, isolation: 5 };
  for (const [category, count] of Object.entries(categories)) {
    if ([...tune, ...holdout].filter(fixture => fixture.category === category).length !== count ||
        !tune.some(fixture => fixture.category === category) || !holdout.some(fixture => fixture.category === category)) {
      throw new Error(`Invalid pilot-v1 distribution for ${category}`);
    }
  }
  const digest = createHash('sha256').update(canonical(z.json().parse({ schemaVersion: 1, suite, tune, holdout }))).digest('hex');
  return { suite, digest, tune, holdout };
}
