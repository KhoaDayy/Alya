import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PermissionsBitField } from 'discord.js';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { createChannelIncidents } from '../dist/db/channel-incidents.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createChatResponder } from '../dist/discord/chat-response.js';
import { createHeartbeatManager } from '../dist/heartbeat/manage.js';
import { createHeartbeatReports } from '../dist/heartbeat/report.js';
import { createHeartbeatScheduler } from '../dist/heartbeat/scheduler.js';
import { createHeartbeatStore } from '../dist/heartbeat/store.js';
import { embeddingDimensions } from '../dist/llm/embedding.js';
import { createArchive, idleMs } from '../dist/memory/archive.js';
import { createMemoryStore } from '../dist/memory/mem0.js';
import { createMemoryService } from '../dist/memory/memory.js';
import { defineRecentHistoryTool } from '../dist/tools/recent-history.js';
import { defineHistoryTool } from '../dist/tools/search-history.js';
import { defineDiscordHistoryTool } from '../dist/tools/search-recent-messages.js';

const now = Date.parse('2026-12-02T00:15:00+07:00');
const midnight = Date.parse('2026-12-02T00:00:00+07:00');
const scope = { guildId: 'guild', channelId: '111111111111111111', userId: 'author' };
const otherChannel = '222222222222222222';
const model = 'deepinfra/tencent/Hy4-flash';
const execute = async (tool, input = {}) => JSON.parse(await tool.execute(JSON.stringify(input)));
const inMemoryDb = t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return db;
};

test('archive history uses the current channel and Vietnamese dates and distinguishes empty results from denial', async t => {
  const archive = createArchive(inMemoryDb(t), () => now);
  function add(messageId, createdAt, overrides = {}) {
    archive.upsert({ ...scope, messageId, createdAt, content: 'Hẹn ở Ga Mây', ...overrides });
  }
  add('yesterday', midnight - 1);
  add('today', midnight);
  add('current', now);
  add('future', now + 1);
  add('other-channel', now - 1, { channelId: otherChannel });
  add('other-guild', now - 1, { guildId: 'other' });
  add('opted-out', now - 1, { userId: 'private' });
  archive.setEnabled({ ...scope, userId: 'private' }, false);
  let allowed = true;
  const history = defineHistoryTool((query, range) => ({
    matches: archive.search(scope, query, now, range).map(row => row.messageId),
  }), () => allowed);
  const recent = defineRecentHistoryTool((since, before) => ({
    messages: archive.recent(scope, since, before).map(row => row.messageId),
  }), now, () => allowed);
  assert.deepEqual(await execute(history, { query: 'Ga Mây', after: '2026-12-02' }), { matches: ['today'] });
  assert.deepEqual(await execute(history, { query: 'Ga Mây', before: '2026-12-01' }), { matches: ['yesterday'] });
  assert.deepEqual(await execute(recent), { messages: ['today'] });
  assert.deepEqual(await execute(recent, { hours: 1 }), { messages: ['yesterday', 'today'] });
  assert.deepEqual(await execute(recent, { date: '2026-12-01' }), { messages: ['yesterday'] });
  assert.deepEqual(await execute(recent, { date: '2026-12-03' }), { messages: [] });
  assert.equal((await execute(history, { query: 'Ga Mây', after: '2026-12-03', before: '2026-12-01' })).code, 'invalid_args');
  allowed = false;
  assert.equal((await execute(history, { query: 'Ga Mây' })).code, 'denied');
  assert.equal((await execute(recent)).code, 'denied');
});

test('live history discards foreign messages and opted-out authors and checks permission after fetching', async () => {
  const trigger = { ...scope, id: '10', createdTimestamp: now };
  const matching = { ...scope, id: '1', createdTimestamp: now - 1, content: 'Ga Mây', author: { id: 'author' } };
  const messages = [
    matching, { ...matching, id: '2', channelId: otherChannel },
    { ...matching, id: '3', guildId: 'other' }, { ...matching, id: '4', author: { id: 'private' } },
    { ...matching, id: '10' }, { ...matching, id: '5', createdTimestamp: now + 1 },
  ];
  let allowed = true;
  let revokeOnFetch = false;
  let calls = 0;
  trigger.channel = { messages: { fetch: async options => {
    calls++;
    assert.deepEqual(options, { before: trigger.id, limit: 100, cache: false });
    if (revokeOnFetch) allowed = false;
    return new Map(messages.map(message => [message.id, message]));
  } } };
  const tool = defineDiscordHistoryTool(trigger, 'alya', () => allowed, id => id !== 'private');
  const input = { query: 'Ga Mây' };
  assert.deepEqual((await execute(tool, input)).matches.map(item => item.messageId), ['1']);
  revokeOnFetch = true;
  assert.equal((await execute(tool, input)).code, 'denied');
  assert.equal((await execute(tool, input)).code, 'denied');
  assert.equal(calls, 2);
});

test('live history matches a literal self-mention before formatting the excerpt', async () => {
  const alyaId = '100000000000000001';
  const mention = `<@${alyaId}>`;
  const prior = { ...scope, id: '1', createdTimestamp: now - 1, author: { id: 'author' },
    content: `Chào ${mention}. Tớ lưu ID ${alyaId}.` };
  const trigger = { ...scope, id: '10', createdTimestamp: now,
    channel: { messages: { fetch: async () => new Map([[prior.id, prior]]) } } };
  const { matches } = await execute(defineDiscordHistoryTool(trigger, alyaId), { query: mention });
  assert.deepEqual(matches.map(({ messageId, content }) => [messageId, content]), [
    [prior.id, `Chào @Alya (cậu). Tớ lưu ID ${alyaId}.`],
  ]);
});

const favorite = 'tớ thích trồng sen đá';

function setupMemory(t, store, onExtract = () => {}, quotes = [favorite, favorite]) {
  const db = inMemoryDb(t);
  const archive = createArchive(db, () => now);
  const channels = createChannelWhitelist(db);
  channels.add(scope.guildId, scope.channelId);
  const [quote] = quotes;
  const source = {
    ...scope, messageId: 'remember-message', createdAt: now,
    content: `Nhớ rằng ${[...new Set(quotes)].join(' và ')}`,
  };
  archive.upsert(source);
  const facts = quotes.map(quote => ({ row: 0, scope: 'personal', quote }));
  const makeService = (guard) => createMemoryService({
    archive, store, channels, allowedGuildIds: new Set([scope.guildId]),
    ledger: createUsageLedger(db, () => new Date(now)), model, guard,
    router: { chat: { completions: { create: async request => {
      onExtract(JSON.parse(request.messages[1].content));
      return {
        model: 'tencent/Hy4-flash', usage: { prompt_tokens: 20, completion_tokens: 15 },
        choices: [{ message: { content: JSON.stringify({ facts }) } }],
      };
    } } } },
  });
  return { db, archive, source, quote, makeService };
}

test('remember combines concurrent calls and deduplicates the same fact across service instances', async t => {
  let embeddings = 0;
  const vector = Array(embeddingDimensions).fill(0);
  vector[0] = 1;
  const store = await createMemoryStore(':memory:', async () => {
    embeddings++;
    return vector;
  });
  const seen = [];
  const { source, quote, makeService } = setupMemory(t, store, data => seen.push(data));
  const approve = { memoryCandidates: async () => new Set([0, 1]) };
  const memory = makeService(approve);
  assert.deepEqual(await Promise.all([memory.remember(source, () => true), memory.remember(source, () => true)]), [true, true]);
  const extracted = { explicit: 'personal', rows: [{ row: 0, text: quote }] };
  assert.deepEqual(seen, [extracted]);
  assert.equal(await makeService(approve).remember(source, () => true), true);
  assert.equal(embeddings, 1);
  assert.deepEqual(seen, [extracted, extracted]);
  assert.deepEqual((await store.list(scope)).map(item => item.memory), [quote]);
});

test('remember retries unsaved facts after a partial write without writing the saved fact twice', async t => {
  const vector = Array(embeddingDimensions).fill(0);
  vector[0] = 1;
  const embedded = [];
  const persisted = await createMemoryStore(':memory:', async text => {
    embedded.push(text);
    return vector;
  });
  const second = 'tớ thích đạp xe';
  const saveError = new Error('Second write failed');
  let fail = true;
  const store = {
    ...persisted,
    async add(source, placement, messageId, quote, isAllowed) {
      if (fail && quote === second) throw saveError;
      return persisted.add(source, placement, messageId, quote, isAllowed);
    },
  };
  const { source, makeService } = setupMemory(t, store, undefined, [favorite, second]);
  const guard = { memoryCandidates: async () => new Set([0, 1]) };
  await assert.rejects(makeService(guard).remember(source, () => true), error => error === saveError);
  assert.deepEqual((await persisted.list(scope)).map(item => item.memory), [favorite]);
  fail = false;
  assert.equal(await makeService(guard).remember(source, () => true), true);
  assert.deepEqual(new Set((await persisted.list(scope)).map(item => item.memory)), new Set([favorite, second]));
  assert.deepEqual(embedded, [favorite, second]);
});

test('idle review retains the saved fact when new chat interrupts the remaining writes', async t => {
  const db = inMemoryDb(t);
  const channels = createChannelWhitelist(db);
  channels.add(scope.guildId, scope.channelId);
  let time = now;
  const archive = createArchive(db, () => time);
  const second = 'tớ thích đạp xe';
  archive.upsert({ ...scope, messageId: 'idle-source', createdAt: time, content: `${favorite} và ${second}` });
  archive.participated(scope, time, time);
  time += idleMs;
  const [review] = archive.due();
  const written = [];
  const store = {
    async add(_source, _placement, _messageId, quote, isAllowed) {
      if (quote === second) {
        archive.touch(scope, time);
        archive.upsert({ ...scope, messageId: 'new-chat', createdAt: time, content: 'Mình vừa về tới nhà.' });
        assert.equal(isAllowed(), false);
        return false;
      }
      assert.equal(isAllowed(), true);
      written.push(quote);
      return true;
    },
  };
  const memory = createMemoryService({
    archive, store, channels, allowedGuildIds: new Set([scope.guildId]),
    ledger: createUsageLedger(db, () => new Date(now)), model,
    guard: { worthReviewing: async () => true, memoryCandidates: async () => new Set([0, 1]) },
    router: { chat: { completions: { create: async () => ({
      model: 'tencent/Hy4-flash', usage: { prompt_tokens: 20, completion_tokens: 15 },
      choices: [{ message: { content: JSON.stringify({
        facts: [favorite, second].map(quote => ({ row: 0, scope: 'personal', quote })),
      }) } }],
    }) } } },
  });
  await memory.review(review);
  assert.deepEqual(written, [favorite]);
  assert.equal(archive.reviewIsCurrent(review), false);
});

test('remember rejects a forged source, opt-out, and permission loss during moderation', async t => {
  let extractions = 0;
  let writes = 0;
  let allowed = true;
  const store = { add: async () => { writes++; return true; } };
  const { archive, source, makeService } = setupMemory(t, store, () => { extractions++; });
  const memory = makeService({ memoryCandidates: async () => {
    allowed = false;
    return new Set([0]);
  } });
  const allowedNow = () => allowed;
  for (const overrides of [
    { guildId: 'elsewhere' }, { channelId: otherChannel }, { userId: 'somebody-else' },
    { createdAt: now - 1 }, { content: 'Nhớ rằng tớ thích đạp xe' },
  ]) {
    assert.equal(await memory.remember({ ...source, ...overrides }, allowedNow), false);
  }
  assert.equal(extractions, 0);
  assert.equal(await memory.remember(source, allowedNow), false);
  assert.equal(extractions, 1);
  assert.equal(writes, 0);
  allowed = true;
  archive.setEnabled(scope, false);
  assert.equal(await memory.remember(source, allowedNow), false);
  assert.equal(extractions, 1);
});

test('chat remembers only the current approved message when the model calls remember twice', async t => {
  const written = [];
  const store = {
    add: async (source, scope, messageId, quote) => { written.push({ source, scope, messageId, quote }); return true; },
  };
  const { db, source, quote, makeService } = setupMemory(t, store);
  const guard = {
    route: async () => ({ status: 'ok', canSearchHistory: false }),
    screen: async () => 'safe',
    memoryCandidates: async () => new Set([0, 1]),
  };
  let prompts = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://fake-router.invalid/v1/chat/completions');
    const request = JSON.parse(options.body);
    let message;
    if (++prompts === 1) {
      assert.ok(request.tools.some(tool => tool.function.name === 'remember'));
      message = { tool_calls: ['remember-1', 'remember-2'].map(id =>
        ({ id, type: 'function', function: { name: 'remember', arguments: '{}' } })) };
    } else {
      const toolResults = request.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
      assert.deepEqual(toolResults[0], { status: 'ok', data: { saved: true } });
      assert.equal(toolResults[1]?.code, 'denied');
      message = { content: 'Ừ, tớ nhớ rồi.' };
    }
    return Response.json({
      model: 'tencent/Hy4-flash', usage: { prompt_tokens: 20, completion_tokens: 15 }, choices: [{ message }],
    });
  });
  const respond = createChatResponder({
    ledger: createUsageLedger(db, () => new Date(now)), captionCache: {}, soul: 'Alya', guard,
    memory: makeService(guard),
    router: { baseURL: 'https://fake-router.invalid/v1', apiKey: 'fake', chatModel: model, visionEnabled: false },
  });
  const replies = [];
  await respond({
    id: source.messageId, guildId: source.guildId, channelId: source.channelId, createdTimestamp: source.createdAt,
    author: { id: source.userId }, member: { displayName: 'Linh' }, content: `<@alya> ${source.content}`,
    attachments: new Map(),
    channel: {
      permissionsFor: () => new PermissionsBitField(PermissionsBitField.All),
      messages: { fetch: async () => new Map() },
    },
    reply: async reply => { replies.push(reply); return { createdTimestamp: now + 1 }; },
  }, 'alya', undefined, () => true);
  assert.equal(prompts, 2);
  assert.deepEqual(written, [{ source, scope: 'personal', messageId: source.messageId, quote }]);
  assert.equal(replies[0].content, 'Ừ, tớ nhớ rồi.');
});

const settings = { ...scope, ownerId: 'admin', schedule: { kind: 'cron', cron: '*/15 * * * *' }, instruction: 'Tóm tắt kênh' };

test('heartbeat management rechecks the origin whitelist after resolving it and declares per-action effects', async t => {
  const db = inMemoryDb(t);
  const channels = createChannelWhitelist(db);
  channels.add(scope.guildId, scope.channelId);
  channels.add(scope.guildId, otherChannel);
  const store = createHeartbeatStore(db, () => now);
  const channel = { isSendable: () => true, isThread: () => false, permissionsFor: () => new PermissionsBitField(PermissionsBitField.All) };
  let resolving = 0;
  const guild = { channels: { fetch: async id => {
    assert.equal(id, scope.channelId);
    if (++resolving === 2) channels.remove(scope.guildId, scope.channelId);
    return channel;
  } }, members: { me: {} } };
  const content = 'Tạo lịch heartbeat tại đây';
  const manager = createHeartbeatManager(store, channels, new Set(['admin']));
  const tool = manager.tool({ ...scope, id: 'trigger', content, author: { id: 'admin' }, guild, channel, member: {} });
  assert.deepEqual(tool.metadata.effectsForArgs(tool.schema.parse({ action: 'list' })), ['read']);
  const input = { action: 'create', cron: settings.schedule.cron, instruction: settings.instruction };
  assert.deepEqual(tool.metadata.effectsForArgs(tool.schema.parse(input)), ['read', 'write']);
  assert.deepEqual(await execute(tool, { action: 'list' }), { schedules: [], next_after_id: null });
  assert.equal((await execute(tool, input)).code, 'denied');
  assert.deepEqual(store.list(scope.guildId), []);
});

test('heartbeat cancels reporting on lost read access and checks delivery permission before each chunk', async t => {
  const db = inMemoryDb(t);
  let time = now;
  const store = createHeartbeatStore(db, () => time);
  const job = store.create(settings, 'create');
  let canRead = true;
  let modelCalls = 0;
  const report = createHeartbeatReports({
    incidents: createChannelIncidents(db), archive: createArchive(db, () => now), store,
    ledger: createUsageLedger(db, () => new Date(now)), model, soul: 'Alya', now: () => now,
    router: { chat: { completions: { create: async () => { modelCalls++; } } } },
    guard: { route: async () => {
      canRead = false;
      return { status: 'ok' };
    } },
  });
  assert.ok(store.enqueue(job, 'report'));
  const readScheduler = createHeartbeatScheduler({
    store, canUse: () => true, report, split: content => [content],
    resolve: async () => ({ isAllowed: () => canRead, send: async () => assert.fail('Revoked report reached Discord') }),
  });
  await readScheduler.tick();
  assert.equal(modelCalls, 0);
  await readScheduler.close();

  time += 15 * 60_000;
  assert.ok(store.enqueue(job, 'two-chunks'));
  const sent = [];
  const deliveryScheduler = createHeartbeatScheduler({
    store, canUse: () => true, report: async () => ({ status: 'ready', content: 'first\nsecond' }),
    split: content => content.split('\n'),
    resolve: async () => sent.length ? undefined : { send: async (...args) => { sent.push(args); } },
  });
  await deliveryScheduler.tick();
  assert.deepEqual(sent, [['first', 'hb-2-0']]);
  assert.deepEqual(db.prepare('SELECT status FROM heartbeat_runs ORDER BY id').pluck().all(), ['cancelled', 'cancelled']);
  await deliveryScheduler.close();
});

test('heartbeat verifies fresh permissions before reading report history even when cached access still allows it', async t => {
  const db = inMemoryDb(t);
  const store = createHeartbeatStore(db, () => now);
  const job = store.create(settings, 'create');
  assert.ok(store.enqueue(job, 'history-report'));
  let prompts = 0;
  let archiveReads = 0;
  let resolves = 0;
  const report = createHeartbeatReports({
    incidents: createChannelIncidents(db), archive: { recent: () => { archiveReads++; return []; } }, store,
    ledger: createUsageLedger(db, () => new Date(now)), model, soul: 'Alya', now: () => now,
    guard: { route: async () => ({ status: 'ok' }), screen: async () => 'safe' },
    router: { chat: { completions: { create: async () => {
      prompts++;
      return {
        model: 'tencent/Hy4-flash', usage: { prompt_tokens: 20, completion_tokens: 15 },
        choices: [{ message: { tool_calls: [
          { id: 'history', type: 'function', function: { name: 'recent_history', arguments: '{}' } },
        ] } }],
      };
    } } } },
  });
  const scheduler = createHeartbeatScheduler({
    store, canUse: () => true, report, split: content => [content],
    resolve: async () => ++resolves === 1 ? {
      isAllowed: () => true, send: async () => assert.fail('Revoked report reached Discord'),
    } : undefined,
  });
  await scheduler.tick();
  assert.equal(resolves, 2);
  assert.equal(prompts, 1);
  assert.equal(archiveReads, 0);
  assert.equal(db.prepare('SELECT status FROM heartbeat_runs').pluck().get(), 'cancelled');
  await scheduler.close();
});

test('heartbeat pause invalidates a claim and restart does not reuse an interrupted nonce', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-tool-state-'));
  const path = join(dir, 'heartbeat.sqlite');
  let db = openDatabase(path);
  t.after(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let time = now;
  let store = createHeartbeatStore(db, () => time);
  const job = store.create(settings, 'create');
  assert.ok(store.enqueue(job, 'pause-after-claim'));
  const pausedRun = store.claim();
  const paused = store.update(job, settings, true);
  assert.equal(store.isCurrent(pausedRun), false);
  assert.equal(store.finish(pausedRun.id, 'cancelled').changes, 1);
  const resumed = store.update(paused, settings, false);
  time += 15 * 60_000;
  assert.ok(store.enqueue(resumed, 'interrupted'));
  const interrupted = store.claim();
  db.close();

  db = openDatabase(path);
  store = createHeartbeatStore(db, () => time);
  time += 15 * 60_000;
  const delivered = [];
  const scheduler = createHeartbeatScheduler({
    store, canUse: () => true, report: async () => ({ status: 'ready', content: 'Báo cáo mới' }),
    resolve: async () => ({ send: async (_, nonce) => { delivered.push(nonce); } }),
    split: content => [content],
  });
  await scheduler.tick();
  assert.deepEqual(delivered, [`hb-${interrupted.id + 1}-0`]);
  assert.deepEqual(db.prepare('SELECT status FROM heartbeat_runs ORDER BY id').pluck().all(), ['cancelled', 'interrupted', 'sent']);
  await scheduler.close();
});
