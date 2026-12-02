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
import { createToolTrace } from '../dist/db/tool-trace.js';
import { createHeartbeatManager, heartbeatRequest } from '../dist/heartbeat/manage.js';
import { createHeartbeatReports } from '../dist/heartbeat/report.js';
import { createHeartbeatScheduler } from '../dist/heartbeat/scheduler.js';
import { nextOccurrence } from '../dist/heartbeat/cron.js';
import { createHeartbeatStore } from '../dist/heartbeat/store.js';
import { createArchive } from '../dist/memory/archive.js';

const main = '111111111111111111';
const other = '222222222222222222';
const guildId = 'guild';
const settings = { guildId, channelId: main, ownerId: 'admin', instruction: 'Tóm tắt kênh', cron: '*/2 * * * *' };
const origin = Date.parse('2026-11-30T14:00:00Z');
const minute = 60_000;
const runRows = db => db.prepare('SELECT status FROM heartbeat_runs ORDER BY id').all().map(row => row.status);

test('heartbeat reopens SQLite, reads the latest instruction, and emits one catch-up after a gap', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-heartbeat-'));
  const path = join(dir, 'test.sqlite');
  let db = openDatabase(path);
  t.after(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let time = origin;
  let store = createHeartbeatStore(db, () => time);
  const job = store.create(settings, 'create-message');
  assert.equal(job.nextAt, origin + 2 * minute);
  assert.equal(nextOccurrence('0 21 * * *', origin - 1), origin);
  assert.throws(() => nextOccurrence('0 0 21 * * *', origin));
  assert.equal(store.create(settings, 'create-message').id, job.id);
  assert.equal(store.get('other-guild', job.id), undefined);
  db.close();

  db = openDatabase(path);
  store = createHeartbeatStore(db, () => time);
  const edited = store.update(store.get(guildId, job.id), { ...settings, instruction: 'Báo lỗi hôm nay' }, false);
  const sent = [];
  const scheduler = createHeartbeatScheduler({
    store, canUse: () => true,
    resolve: async () => ({ send: async (...args) => { sent.push(args); } }),
    report: async run => ({ status: 'ready', content: run.heartbeat.instruction }),
    split: content => [content],
  });
  await scheduler.tick();
  assert.deepEqual(sent, []);
  time += 9 * minute;
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  await scheduler.tick();
  assert.deepEqual(sent, [['Báo lỗi hôm nay', 'hb-1-0']]);
  assert.deepEqual(runRows(db), ['sent']);
  assert.equal(store.get(guildId, edited.id).nextAt, origin + 10 * minute);
  await scheduler.close();
});

test('heartbeat tool enforces actor, current request, explicit channel and whitelist for every mutation', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const channels = createChannelWhitelist(db);
  channels.add(guildId, main);
  channels.add(guildId, other);
  const store = createHeartbeatStore(db, () => origin);
  const manager = createHeartbeatManager(store, channels, new Set(['admin']));
  const channel = { isSendable: () => true, isThread: () => false, permissionsFor: () => new PermissionsBitField(PermissionsBitField.All) };
  const guild = { channels: { fetch: async () => channel }, members: { me: {} } };
  const message = { guild, guildId, channelId: main, member: {}, author: { id: 'admin' } };
  async function invoke(id, content, values) {
    const action = heartbeatRequest(content);
    assert.ok(action);
    const tool = manager.tool({ ...message, id, content }, action);
    return JSON.parse(await tool.execute(JSON.stringify(values)));
  }
  const createArgs = { action: 'create', cron: settings.cron, instruction: settings.instruction };
  assert.equal(manager.tool({ ...message, author: { id: 'member' } }, 'create'), undefined);
  assert.equal(heartbeatRequest('Lịch thi đấu hôm nay có gì?'), undefined);
  assert.ok((await invoke('m0', 'Đặt heartbeat 2 phút', { ...createArgs, channel_id: other })).error);
  assert.ok((await invoke('m1', 'Xem danh sách heartbeat', createArgs)).error);

  const created = await invoke('m2', 'Mỗi 2 phút tóm tắt kênh giúp tớ.', createArgs);
  assert.equal(created.schedule.id, 1);
  const moved = await invoke('m3', `Sửa lịch 1 gửi vào <#${other}>`, { action: 'update', id: 1, channel_id: other });
  assert.equal(moved.schedule.channel_id, other);
  assert.equal(moved.schedule.instruction, undefined);
  assert.deepEqual((await invoke('m4', 'Xem danh sách lịch', { action: 'list' })).schedules, []);
  assert.equal((await invoke('m5', 'Tạm dừng lịch 1', { action: 'pause', id: 1 })).schedule.paused, true);
  assert.equal((await invoke('m6', 'Bật lại lịch 1', { action: 'resume', id: 1 })).schedule.paused, false);
  assert.equal((await invoke('m7', 'Chạy lịch 1 ngay', { action: 'run_now', id: 1 })).queued, true);
  assert.ok((await invoke('m8', 'Chạy lịch 1 ngay', { action: 'run_now', id: 1 })).error);
  assert.equal((await invoke('m9', 'Xóa lịch 1', { action: 'delete', id: 1 })).action, 'delete');
  assert.deepEqual(runRows(db), ['cancelled']);
  channels.remove(guildId, other);
  assert.ok((await invoke('m10', `Đặt heartbeat 2 phút trong <#${other}>`, { ...createArgs, channel_id: other })).error);
});

test('heartbeat rechecks a paused or edited schedule before delivery and never replays an interrupted claim', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = origin;
  const store = createHeartbeatStore(db, () => time);
  const job = store.create(settings, 'create');
  assert.ok(store.enqueue(job, 'manual'));
  const sent = [];
  const scheduler = createHeartbeatScheduler({
    store,
    canUse: () => true,
    resolve: async () => ({ send: async content => { sent.push(content); } }),
    report: async () => {
      const latest = store.get(guildId, job.id);
      store.update(latest, settings, true);
      return { status: 'ready', content: 'Báo cáo cũ' };
    },
    split: content => [content],
  });
  await scheduler.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(runRows(db), ['cancelled']);
  const paused = store.get(guildId, job.id);
  const resumed = store.update(paused, settings, false);
  assert.equal(store.enqueue(resumed, 'manual'), false);
  time += 2 * minute;
  const interrupted = store.claim();
  assert.equal(interrupted.heartbeat.id, resumed.id);
  time += 11 * minute;
  const next = store.claim();
  assert.notEqual(next.id, interrupted.id);
  assert.deepEqual(runRows(db), ['cancelled', 'interrupted', 'running']);
  await scheduler.close();
});

test('heartbeat report tools read target history and incident counts without exposing quota', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = origin;
  const ledger = createUsageLedger(db, () => new Date(time));
  const store = createHeartbeatStore(db, () => time);
  const archive = createArchive(db, () => time);
  const heartbeat = store.create(settings, 'create');
  assert.ok(store.enqueue(heartbeat, 'older-run'));
  store.finish(store.claim().id, 'sent');
  archive.upsert({ ...settings, userId: 'visible', content: 'Tin đã tóm tắt', messageId: 'old', createdAt: time - minute });
  time += 10 * minute;
  archive.upsert({ ...settings, userId: 'visible', content: 'Vườn sen mở cửa hôm nay', messageId: '1', createdAt: time - minute });
  archive.upsert({ ...settings, channelId: other, userId: 'visible', content: 'Tin kênh riêng', messageId: '2', createdAt: time - minute });
  archive.setEnabled({ guildId, userId: 'disabled' }, false);
  archive.upsert({ ...settings, userId: 'disabled', content: 'Tin đã tắt nhớ', messageId: '3', createdAt: time - minute });
  db.prepare('INSERT INTO moderation_events VALUES (?, ?, ?, ?, ?)').run(guildId, main, '4', 'input', time - minute);
  db.prepare('INSERT INTO chat_errors VALUES (?, ?, ?)').run(guildId, main, time - minute);
  let calls = 0;
  const router = { chat: { completions: { create: async request => {
    let message;
    if (++calls === 1) {
      assert.deepEqual(request.tools.map(tool => tool.function.name), ['search_history', 'recent_history', 'heartbeat_activity']);
      message = { tool_calls: ['recent_history', 'heartbeat_activity'].map((name, index) =>
        ({ id: `call-${index}`, type: 'function', function: { name, arguments: '{}' } })) };
    } else {
      const inputs = request.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content).data);
      assert.equal(inputs[0].messages.length, 1);
      assert.match(inputs[0].messages[0].text, /Vườn sen/);
      assert.deepEqual(inputs[1], { blocks: 1, chatErrors: 1, heartbeatErrors: 0 });
      message = { content: 'Vườn sen mở cửa hôm nay.' };
    }
    return { model: 'tencent/Hy4-flash', usage: { prompt_tokens: 15, completion_tokens: 10 }, choices: [{ message }] };
  } } } };
  const trace = createToolTrace(db, () => time);
  const report = createHeartbeatReports({
    incidents: createChannelIncidents(db), archive, store, router, ledger, now: () => time, soul: 'Cậu là Alya.',
    model: 'deepinfra/tencent/Hy4-flash',
    guard: { route: async () => ({ status: 'ok' }), screen: async () => 'safe' },
    trace,
  });
  assert.ok(store.enqueue(heartbeat, 'manual'));
  const run = store.claim();
  assert.deepEqual(await report(run, () => true), { status: 'ready', content: 'Vườn sen mở cửa hôm nay.' });
  const rows = trace.recent(settings);
  assert.deepEqual(rows.map(row => [row.tool, row.callIndex, row.resultCode]), [
    ['heartbeat_activity', 2, 'ok'], ['recent_history', 1, 'ok'],
  ]);
  assert.equal(rows[0].turnId, rows[1].turnId);
  assert.equal(ledger.summary().reserved, 0);
  assert.ok(ledger.summary().spent > 0);
});

test('crossing 80 percent and hitting the AI limit emit no public heartbeat notice', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = origin;
  const store = createHeartbeatStore(db, () => time);
  store.create(settings, 'create');
  const ledger = createUsageLedger(db, () => new Date(time));
  const { month, limit } = ledger.summary();
  const usage = db.prepare(`
    INSERT INTO usage_ledger (month, created_at, guild_id, status, cost_picos) VALUES (?, ?, ?, 'settled', ?)
  `);
  usage.run(month, time, guildId, limit * 0.8);
  const sent = [];
  const scheduler = createHeartbeatScheduler({
    store, canUse: () => true,
    resolve: async () => ({ send: async (...args) => { sent.push(args); } }),
    report: async () => ({ status: ledger.reserveChat(guildId, 'admin').status }),
    split: content => [content],
  });
  await scheduler.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(runRows(db), []);
  usage.run(month, time, guildId, limit * 0.2);
  time += 2 * minute;
  await scheduler.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(runRows(db), ['limit']);
  await scheduler.close();
});
