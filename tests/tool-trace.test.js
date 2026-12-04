import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { MessageFlags, MessageType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { z } from 'zod';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute } from '../dist/budget/pricing.js';
import alyaCommand from '../dist/commands/entries/alya.command.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { createToolTrace } from '../dist/db/tool-trace.js';
import { createChatResponder } from '../dist/discord/chat-response.js';
import { runChatTurn } from '../dist/llm/agent-turn.js';
import { defineTool } from '../dist/tools/definition.js';
import { createToolRegistry } from '../dist/tools/registry.js';
import { formatToolResult } from '../dist/tools/result-budget.js';
import { createCaptionCache } from '../dist/vision/caption-cache.js';

const retentionMs = 7 * 86_400_000;
const timestamp = Date.parse('2026-12-02T05:00:00Z');
const scope = { guildId: 'guild', channelId: 'channel' };
const permissions = new PermissionsBitField([PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ViewChannel]);

function event(toolName = 'get_calendar_date') {
  const turnId = randomUUID();
  return {
    turnId, turnKind: 'discord', callId: `${turnId}:1`, callIndex: 1, toolName,
    status: 'ok', attempts: 1, durationMs: 23, truncated: false,
  };
}

async function slash(db, trace, channelScope = scope, memberPermissions = permissions) {
  const channels = createChannelWhitelist(db);
  const replies = [];
  await alyaCommand.execute({
    ...channelScope, memberPermissions,
    options: { getSubcommand: () => 'trace', getSubcommandGroup: () => null },
    reply: async reply => replies.push(reply),
  }, { channels, trace });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].flags, MessageFlags.Ephemeral);
  return replies[0].content;
}

const allRows = db => db.prepare('SELECT * FROM tool_runs ORDER BY id').all();

test('migration 009 upgrades a v8 file and keeps legacy trace rows readable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trace.sqlite');
  const previous = new Database(path);
  try {
    const migrations = new URL('../dist/db/migrations/', import.meta.url);
    for (const file of readdirSync(migrations).filter(name => /^00[1-8]-.+\.js$/.test(name)).sort()) {
      previous.exec((await import(new URL(file, migrations))).default);
    }
    previous.pragma('user_version = 8');
    previous.prepare(`INSERT INTO tool_runs (guild_id, channel_id, tool, outcome, duration_ms, occurred_at)
      VALUES (?, ?, 'get_local_time', 'denied', 15, ?)`)
      .run(scope.guildId, scope.channelId, timestamp - 1);
  } finally {
    previous.close();
  }

  const db = openDatabase(path);
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 12);
    const trace = createToolTrace(db, () => timestamp);
    assert.deepEqual(trace.recent(scope), [{
      tool: 'get_local_time', outcome: 'denied', durationMs: 15, occurredAt: timestamp - 1,
      turnId: null, callId: null, callIndex: null, resultCode: null, attempts: null, truncated: null,
    }]);
    const dispatched = event();
    trace.record(scope, dispatched);
    createChannelWhitelist(db).add(scope.guildId, scope.channelId);
    const content = await slash(db, trace);
    assert.match(content, /get_local_time.*bị từ chối.*15 ms/);
    assert.ok(content.includes(dispatched.turnId));
  } finally {
    db.close();
  }

  const reopened = openDatabase(path);
  try {
    assert.equal(allRows(reopened).length, 2);
    assert.equal(reopened.pragma('user_version', { simple: true }), 12);
  } finally {
    reopened.close();
  }
});

test('retention deletes expired rows across channels and keeps the seven-day boundary', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = timestamp - retentionMs - 1;
  const trace = createToolTrace(db, () => now);
  trace.record({ ...scope, channelId: 'other' }, event('expired'));
  now++;
  trace.record(scope, event('at_boundary'));
  now = timestamp;
  const restarted = createToolTrace(db, () => now);
  assert.deepEqual(allRows(db).map(row => row.tool), ['at_boundary']);
  assert.deepEqual(restarted.recent(scope).map(row => row.tool), ['at_boundary']);

  now++;
  assert.deepEqual(restarted.recent(scope), []);
  assert.deepEqual(allRows(db), []);
  trace.record(scope, event('expired_before_write'));
  now += retentionMs + 1;
  trace.record(scope, event('recent'));
  assert.deepEqual(allRows(db).map(row => row.tool), ['recent']);
});

const call = (id, name, args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const completion = message => ({
  model: 'tencent/Hy4-flash', usage: { prompt_tokens: 12, completion_tokens: 8 }, choices: [{ message }],
});

test('concurrent turns retain only dispatch metadata, including retries and T3 truncation', { timeout: 3_000 }, async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const trace = createToolTrace(db, () => timestamp);
  const ledger = createUsageLedger(db);
  const channels = createChannelWhitelist(db);
  channels.add(scope.guildId, scope.channelId);
  channels.add('outside-guild', scope.channelId);
  const sensitive = {
    args: 'fixture-private-arguments', prompt: 'fixture-private-prompt', body: 'fixture-private-response-body',
    content: 'fixture-private-result-text', blob: 'fixture-private-image-blob', secret: 'fixture-private-secret',
  };
  const providerCallId = 'fixture-provider-call-id';
  const unknownName = 'fixture-unregistered-secret';
  const bothStarted = Promise.withResolvers();
  let started = 0;

  function runTurn(lastCall) {
    let reads = 0;
    const metadata = { turns: ['discord'], permissions: [], effects: ['read'], resultLimitBytes: 512 };
    const extract = defineTool('web_extract', 'Read.', z.strictObject({ query: z.string() }), metadata, async ({ query }) => {
      assert.equal(query, sensitive.args);
      if (++reads === 1) {
        if (++started === 2) bothStarted.resolve();
        await bothStarted.promise;
        return { status: 'error', code: 'timeout', message: sensitive.secret, retryable: true };
      }
      return {
        status: 'partial',
        data: { body: sensitive.body.repeat(80), content: sensitive.content, image: Buffer.from(sensitive.blob) },
        issues: [{ code: 'unavailable', message: sensitive.secret }],
      };
    });
    const write = defineTool('heartbeat_manage', 'Write.', z.strictObject({}), { ...metadata, effects: ['write'] },
      () => ({ status: 'error', code: 'execution_unknown', message: sensitive.secret }));
    const registry = createToolRegistry('discord', [extract, write]);
    const router = { chat: { completions: { async create({ messages }) {
      const results = messages.filter(message => message.role === 'tool');
      if (!results.length) return completion({ tool_calls: [call(providerCallId, 'web_extract', { query: sensitive.args }), call('second', lastCall)] });
      assert.equal(results[0].tool_call_id, providerCallId);
      assert.equal(JSON.parse(results[0].content).truncated, true);
      return completion({ content: 'Đã tổng hợp.' });
    } } } };
    return runChatTurn(router, ledger, {
      model: deepInfraChatRoute, guildId: scope.guildId, userId: lastCall,
      messages: [{ role: 'user', content: sensitive.prompt }],
    }, registry, () => true, undefined, undefined, {
      formatToolResult, onDispatch: dispatched => trace.record(scope, { ...dispatched, ...sensitive }),
    });
  }

  const replies = await Promise.all([runTurn('heartbeat_manage'), runTurn(unknownName)]);
  assert.ok(replies.every(reply => reply.content === 'Đã tổng hợp.'));
  const rows = allRows(db);
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(row => row.call_id)).size, 4);
  const turns = Object.values(Object.groupBy(rows, row => row.turn_id));
  assert.equal(turns.length, 2);
  for (const [first, second] of turns) {
    assert.deepEqual([first.call_index, second.call_index], [1, 2]);
    assert.equal(first.call_id, `${first.turn_id}:1`);
    assert.equal(second.call_id, `${first.turn_id}:2`);
    assert.equal(first.result_code, 'partial');
    assert.equal(first.attempts, 2);
    assert.equal(first.truncated, 1);
    assert.ok(Number.isInteger(first.duration_ms) && first.duration_ms >= 0);
  }
  const uncertain = rows.find(row => row.result_code === 'execution_unknown');
  assert.equal(uncertain.attempts, 1);
  assert.equal(uncertain.truncated, 0);
  const denied = rows.find(row => row.result_code === 'denied');
  assert.equal(denied.tool, 'unregistered');
  assert.equal(denied.attempts, 0);
  assert.equal(denied.truncated, 0);
  assert.ok(rows.every(row => Object.values(row).every(value => !Buffer.isBuffer(value))));

  const content = await slash(db, trace);
  assert.ok(content.includes(uncertain.turn_id));
  assert.match(content, /Bước 1.*web_extract.*partial.*2 lần thử.*đã rút gọn/);
  assert.match(content, /Bước 2.*heartbeat_manage.*lỗi.*execution_unknown.*1 lần thử/);
  for (const value of [...Object.values(sensitive), providerCallId, unknownName]) {
    assert.ok(!JSON.stringify(rows).includes(value));
    assert.ok(!content.includes(value));
  }
  assert.match(await slash(db, trace, { ...scope, guildId: 'outside-guild' }), /chưa có lượt gọi/);
  assert.match(await slash(db, trace, { ...scope, channelId: 'outside' }), /được phép hoạt động/);
  assert.match(await slash(db, trace, scope, new PermissionsBitField(PermissionFlagsBits.ManageGuild)), /quyền xem/);
});

test('slash trace reports an older call omitted by the 20-call query limit', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createChannelWhitelist(db).add(scope.guildId, scope.channelId);
  const trace = createToolTrace(db, () => timestamp);
  const first = event('old_step');
  trace.record(scope, first);
  trace.record(scope, { ...first, toolName: 'next_step', callIndex: 2, callId: `${first.turnId}:2` });
  for (const calls of [4, 4, 4, 4, 2]) {
    const turn = event('clock');
    for (let callIndex = 1; callIndex <= calls; callIndex++) {
      trace.record(scope, { ...turn, callIndex, callId: `${turn.turnId}:${callIndex}` });
    }
  }
  trace.record({ ...scope, channelId: 'outside' }, event('outside'));

  const complete = await slash(db, trace);
  assert.match(complete, /Bước 1.*old_step/);
  assert.doesNotMatch(complete, /Đã lược bớt/);

  trace.record(scope, event('new_step'));
  const limited = await slash(db, trace);
  assert.equal((limited.match(/^- Bước /gm) ?? []).length, 20);
  assert.ok(limited.includes(first.turnId));
  assert.match(limited, /Bước 2.*next_step/);
  assert.doesNotMatch(limited, /old_step/);
  assert.match(limited, /Đã lược bớt.*lượt gọi công cụ cũ hơn/);
});

test('slash trace keeps recent turns whole within the Discord reply limit', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createChannelWhitelist(db).add(scope.guildId, scope.channelId);
  const trace = createToolTrace(db, () => timestamp);
  const toolName = 'a'.repeat(64);
  let newest;
  for (let i = 0; i < 5; i++) {
    newest = event(toolName);
    for (let callIndex = 1; callIndex <= 4; callIndex++) {
      trace.record(scope, { ...newest, callIndex, callId: `${newest.turnId}:${callIndex}` });
    }
  }
  const content = await slash(db, trace);
  assert.ok(content.length <= 2_000);
  assert.ok(content.startsWith(`**Lượt \`${newest.turnId}\`**`));
  assert.match(content, /Đã lược bớt.*lượt gọi công cụ cũ hơn/);
  assert.equal((content.match(/Bước 1/g) ?? []).length, (content.match(/Bước 4/g) ?? []).length);
});

test('a SQLite insert failure in the Discord trace still allows the turn to reply', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const trace = createToolTrace(db);
  db.exec(`CREATE TRIGGER reject_trace BEFORE INSERT ON tool_runs BEGIN
    SELECT RAISE(ABORT, 'fixture-private-sqlite-error');
  END`);
  const warn = t.mock.method(console, 'warn', () => {});
  const router = { baseURL: 'https://trace-test.invalid/v1', apiKey: 'fixture-router-key',
    chatModel: deepInfraChatRoute, visionModel: '', visionEnabled: false };
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), `${router.baseURL}/chat/completions`);
    const result = JSON.parse(init.body).messages.find(message => message.role === 'tool');
    if (result) assert.equal(JSON.parse(result.content).status, 'ok');
    return Response.json(completion(result ? { content: 'Tớ trả lời được.' }
      : { tool_calls: [call('clock', 'get_local_time')] }));
  });
  const respond = createChatResponder({
    ledger: createUsageLedger(db), captionCache: createCaptionCache(db), router, soul: 'Alya.', trace,
  });
  const replies = [];
  await respond({
    ...scope, id: '1', type: MessageType.Default, content: '<@alya> mấy giờ rồi?', createdTimestamp: timestamp,
    author: { id: 'user' }, attachments: new Map(), channel: { messages: { fetch: async () => new Map() } },
    reply: async reply => replies.push(reply),
  }, 'alya', undefined, () => true);
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(replies.map(reply => reply.content), ['Tớ trả lời được.']);
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [['Không ghi được nhật ký công cụ.']]);
  assert.deepEqual(allRows(db), []);
});
