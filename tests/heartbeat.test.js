import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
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
import { createHeartbeatStore, HeartbeatJobLimitError, maximumJobsPerGuild } from '../dist/heartbeat/store.js';
import { parseOnce } from '../dist/heartbeat/schedule.js';
import { defineHeartbeatManageTool } from '../dist/tools/heartbeat-manage.js';
import { createArchive } from '../dist/memory/archive.js';

const main = '111111111111111111';
const other = '222222222222222222';
const guildId = 'guild';
const settings = { guildId, channelId: main, ownerId: 'admin', instruction: 'Tóm tắt kênh', schedule: { kind: 'cron', cron: '*/15 * * * *' } };
const origin = Date.parse('2026-11-30T14:00:00Z');
const minute = 60_000;
const runRows = db => db.prepare('SELECT status FROM heartbeat_runs ORDER BY id').all().map(row => row.status);

test('only an explicit reminder command turns a time phrase into a schedule', () => {
  assert.equal(heartbeatRequest('Hôm qua lúc 9 giờ ai nhắc tới tớ vậy?'), undefined);
  assert.equal(heartbeatRequest('Alya ơi, nhắc đến ai vào lúc 21:00 hôm qua vậy?'), undefined);
  assert.equal(heartbeatRequest('Nhắc tới ai lúc 09:00 vậy?'), undefined);
  assert.equal(heartbeatRequest('Mỗi ngày ai nhắc đến tớ lúc 9 giờ vậy?'), undefined);
  assert.equal(heartbeatRequest('Alya, nhắc mình uống nước sau 20 phút'), 'create');
  assert.equal(heartbeatRequest('Alya ơi, nhắc cả nhóm xóa lịch cũ lúc 21:00'), 'create');
  assert.equal(heartbeatRequest('@Alya lúc 9 giờ, hãy nhắc tôi họp nhóm'), 'create');
  assert.equal(heartbeatRequest('Mỗi sáng nhắc mình uống nước'), 'create');
  assert.equal(heartbeatRequest('Mỗi sáng lúc 9 giờ nhắc mình uống nước'), 'create');
});

test('an explicit heartbeat mutation takes priority over noun-first list matches', () => {
  assert.equal(heartbeatRequest('Lịch 1 đang có lỗi, tạm dừng nó đi'), 'pause');
  assert.equal(heartbeatRequest('Lịch hiện tại số 1, sửa nó rồi tạm dừng'), 'update');
  assert.equal(heartbeatRequest('Lịch nào đang có?'), 'list');
});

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
  assert.equal(job.nextAt, origin + 15 * minute);
  assert.equal(nextOccurrence('0 21 * * *', origin - 1), origin);
  assert.throws(() => nextOccurrence('0 0 21 * * *', origin));
  assert.equal(store.create(settings, 'create-message').id, job.id);
  assert.equal(store.get('other-guild', job.id), undefined);
  db.close();

  db = openDatabase(path);
  store = createHeartbeatStore(db, () => time);
  const edited = store.update(store.get(guildId, job.id), { ownerId: settings.ownerId, instruction: 'Báo lỗi hôm nay' }, false);
  const sent = [];
  const scheduler = createHeartbeatScheduler({
    store, canUse: () => true,
    resolve: async () => ({ send: async (...args) => { sent.push(args); } }),
    report: async run => ({ status: 'ready', content: run.heartbeat.instruction }),
    split: content => [content],
  });
  await scheduler.tick();
  assert.deepEqual(sent, []);
  time += 42 * minute;
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  await scheduler.tick();
  assert.deepEqual(sent, [['Báo lỗi hôm nay', 'hb-1-0']]);
  assert.deepEqual(runRows(db), ['sent']);
  assert.equal(store.get(guildId, edited.id).nextAt, origin + 45 * minute);
  await scheduler.close();
});

test('heartbeat tool enforces actor, confirmation, origin channel and whitelist', async t => {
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
    const tool = defineHeartbeatManageTool(store, channels, manager.isAdmin, { ...message, id, content }, (_change, apply) => apply());
    return JSON.parse(await tool.execute(JSON.stringify(values)));
  }
  const createArgs = { action: 'create', cron: settings.schedule.cron, instruction: settings.instruction };
  assert.equal(manager.tool({ ...message, author: { id: 'member' } }), undefined);
  assert.equal(heartbeatRequest('Lịch thi đấu hôm nay có gì?'), undefined);
  assert.equal(heartbeatRequest('Tạo lịch nhắc tớ xóa tin lúc 21:00'), 'create');
  assert.equal(heartbeatRequest('Nhắc tớ xóa lịch cũ lúc 21:00'), 'create');
  assert.equal(heartbeatRequest('Sửa lịch 1 thành nhắc xóa tin lúc 21:00'), 'update');
  assert.ok((await invoke('m0', 'Đặt heartbeat 15 phút', { ...createArgs, channel_id: other })).error);
  const created = await invoke('m2', 'Mỗi 15 phút tóm tắt kênh giúp tớ.', createArgs);
  assert.equal(created.schedule.id, 1);
  const tool = manager.tool({ ...message, id: 'unconfirmed' });
  assert.equal(JSON.parse(await tool.execute('{"action":"delete","id":1}')).code, 'denied');
  const moved = await invoke('m3', `Sửa lịch 1 gửi vào <#${other}>`, { action: 'update', id: 1, channel_id: other });
  assert.equal(moved.code, 'denied');
  assert.equal((await invoke('m4', 'Xem danh sách lịch', { action: 'list' })).schedules[0].channel_id, main);
  assert.equal((await invoke('m5', 'Tạm dừng lịch 1', { action: 'pause', id: 1 })).schedule.paused, true);
  assert.equal((await invoke('m6', 'Bật lại lịch 1', { action: 'resume', id: 1 })).schedule.paused, false);
  assert.equal((await invoke('m7', 'Chạy lịch 1 ngay', { action: 'run_now', id: 1 })).queued, true);
  assert.ok((await invoke('m8', 'Chạy lịch 1 ngay', { action: 'run_now', id: 1 })).error);
  assert.equal((await invoke('m9', 'Xóa lịch 1', { action: 'delete', id: 1 })).action, 'delete');
  assert.deepEqual(runRows(db), ['cancelled']);
  channels.remove(guildId, main);
  assert.equal(manager.tool({ ...message, id: 'm10', content: 'Tạo lịch Heartbeat' }), undefined);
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
  time += 15 * minute;
  const interrupted = store.claim();
  assert.equal(interrupted.heartbeat.id, resumed.id);
  time += 15 * minute;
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
  time += 15 * minute;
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
  const ledger = createUsageLedger(db, () => new Date(time), 5_000_000_000_000);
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
  time += 15 * minute;
  await scheduler.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(runRows(db), ['limit']);
  await scheduler.close();
});

test('migration 010 preserves v9 jobs and history, then enforces the minimum actual run gap', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-heartbeat-v9-'));
  const path = join(dir, 'test.sqlite');
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const previous = new Database(path);
  try {
    const migrations = new URL('../dist/db/migrations/', import.meta.url);
    for (const file of readdirSync(migrations).filter(name => /^00[1-9]-.+\.js$/.test(name)).sort()) {
      previous.exec((await import(new URL(file, migrations))).default);
    }
    previous.pragma('user_version = 9');
    previous.prepare(`INSERT INTO heartbeats (id, guild_id, channel_id, owner_id, cron, instruction, next_at, created_message_id)
      VALUES (8, ?, ?, 'admin', '*/2 * * * *', 'Lịch cũ', ?, 'legacy')`).run(guildId, other, origin + 2 * minute);
    previous.prepare(`INSERT INTO heartbeat_runs (heartbeat_id, guild_id, channel_id, scheduled_at, started_at, finished_at, status)
      VALUES (8, ?, ?, ?, ?, ?, 'failed')`).run(guildId, other, origin, origin, origin);
  } finally {
    previous.close();
  }
  db = openDatabase(path);
  let time = origin + 2 * minute;
  const store = createHeartbeatStore(db, () => time);
  const job = store.get(guildId, 8);
  assert.deepEqual(job.schedule, { kind: 'cron', cron: '*/2 * * * *' });
  assert.equal(job.channelId, other);
  assert.equal(job.toolset, 'default');
  assert.equal(store.runHistory(job).lastError.status, 'failed');
  assert.equal(store.claim(), undefined);
  assert.equal(store.enqueue(job, 'too-soon'), false);
  time = origin + 15 * minute - 3_000;
  assert.equal(store.claim(), undefined);
  time = origin + 15 * minute;
  assert.equal(store.claim().scheduledAt, origin + 2 * minute);
});

test('one-off jobs survive a restart and can only be claimed once across connections', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-heartbeat-once-'));
  const path = join(dir, 'test.sqlite');
  let db = openDatabase(path);
  let second;
  t.after(() => {
    second?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let time = origin;
  const runAt = parseOnce('2026-11-30T21:05');
  assert.equal(runAt, origin + 5 * minute);
  assert.equal(parseOnce('2026-11-30T14:05:00Z'), runAt);
  assert.ok(Number.isNaN(parseOnce('2026-11-31T21:05')));
  assert.ok(Number.isNaN(parseOnce('2026-12-01T24:00')));
  let store = createHeartbeatStore(db, () => time);
  const job = store.create({ ...settings, schedule: { kind: 'once', at: runAt }, toolset: 'none' }, 'once');
  db.close();
  db = openDatabase(path);
  second = openDatabase(path);
  store = createHeartbeatStore(db, () => time);
  const competingStore = createHeartbeatStore(second, () => time);
  assert.equal(competingStore.claim(), undefined);
  time += 17 * minute;
  const run = competingStore.claim();
  assert.equal(run.scheduledAt, runAt);
  assert.equal(run.heartbeat.channelId, main);
  assert.equal(run.heartbeat.toolset, 'none');
  assert.equal(store.claim(), undefined);
  assert.ok(store.isCurrent(run));
  store.finish(run.id, 'sent');
  time += 60 * minute;
  assert.equal(store.get(guildId, job.id).completed, 1);
  assert.equal(store.claim(), undefined);
  assert.deepEqual(runRows(db), ['sent']);
});

test('interval catch-up keeps its phase and run-now shares the start limit without moving the schedule', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = origin;
  const store = createHeartbeatStore(db, () => time);
  const job = store.create({ ...settings, schedule: { kind: 'interval', minutes: 20 } }, 'interval');
  time += 12 * minute;
  assert.ok(store.enqueue(job, 'manual'));
  const manual = store.claim();
  assert.equal(manual.manual, true);
  store.finish(manual.id, 'sent');
  assert.equal(store.get(guildId, job.id).nextAt, origin + 20 * minute);
  time += 8 * minute;
  assert.equal(store.claim(), undefined);
  assert.equal(store.enqueue(job, 'manual-2'), false);
  time = origin + 27 * minute - 3_000;
  assert.equal(store.claim(), undefined);
  time = origin + 67 * minute;
  const scheduled = store.claim();
  assert.equal(scheduled.scheduledAt, origin + 20 * minute);
  store.finish(scheduled.id, 'quiet');
  assert.equal(store.get(guildId, job.id).nextAt, origin + 80 * minute);
  assert.equal(store.claim(), undefined);
});

test('polling delay on one run does not delay the next 15-minute cron or interval slot', t => {
  for (const schedule of [settings.schedule, { kind: 'interval', minutes: 15 }]) {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    let time = origin;
    const store = createHeartbeatStore(db, () => time);
    const job = store.create({ ...settings, schedule }, 'job');
    time = origin + 15 * minute + 3_000;
    const first = store.claim();
    assert.equal(first.scheduledAt, origin + 15 * minute, schedule.kind);
    store.finish(first.id, 'sent');

    time = origin + 30 * minute;
    assert.equal(store.enqueue(job, 'too-soon'), false, schedule.kind);
    const second = store.claim();
    assert.equal(second?.scheduledAt, time, schedule.kind);
    store.finish(second.id, 'sent');
    assert.equal(store.get(guildId, job.id).nextAt, origin + 45 * minute, schedule.kind);
  }
});

test('the store enforces the job cap atomically and honors a replay of the original create message', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = createHeartbeatStore(db, () => origin);
  assert.throws(() => store.create({ ...settings, schedule: { kind: 'interval', minutes: 14 } }, 'invalid'));
  assert.throws(() => store.create({ ...settings, schedule: { kind: 'cron', cron: '0,50 0,1 * * *' } }, 'invalid'));
  for (let id = 0; id < maximumJobsPerGuild; id++) {
    assert.ok(store.create(settings, `job-${id}`));
  }
  assert.equal(store.create({ ...settings, channelId: other }, 'additional'), undefined);
  assert.equal(store.create(settings, 'job-0').id, 1);
  assert.ok(store.create({ ...settings, guildId: 'other-guild' }, 'other-guild'));
  assert.ok(store.delete(store.get(guildId, 1)));
  assert.ok(store.create(settings, 'additional'));
});

test('a completed one-off frees a guild slot and needs a free slot to be rescheduled', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = origin;
  const store = createHeartbeatStore(db, () => time);
  const once = store.create({ ...settings, schedule: { kind: 'once', at: origin + minute } }, 'once');
  for (let id = 1; id < maximumJobsPerGuild; id++) {
    assert.ok(store.create({ ...settings, channelId: other }, `job-${id}`));
  }
  assert.equal(store.create(settings, 'replacement'), undefined);

  time = origin + minute;
  store.finish(store.claim().id, 'sent');
  const replacement = store.create({ ...settings, channelId: other }, 'replacement');
  assert.ok(replacement);
  assert.equal(store.create(settings, 'once').id, once.id);
  assert.equal(store.get(guildId, once.id).completed, 1);
  assert.equal(store.runHistory(once).runs[0].status, 'sent');

  const edit = { ownerId: once.ownerId, instruction: once.instruction, schedule: { kind: 'once', at: time + minute } };
  assert.throws(() => store.update(once, edit, false), HeartbeatJobLimitError);
  assert.equal(store.get(guildId, once.id).completed, 1);
  assert.ok(store.delete(replacement));
  assert.equal(store.update(once, edit, false).completed, 0);
  assert.equal(store.create(settings, 'overflow'), undefined);
});

test('admin can change and resume a one-off job while recent runs conceal the AI limit and raw errors', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let time = origin;
  const store = createHeartbeatStore(db, () => time);
  const channels = createChannelWhitelist(db);
  channels.add(guildId, main);
  channels.add(guildId, other);
  const manager = createHeartbeatManager(store, channels, new Set(['admin']));
  const channel = { isSendable: () => true, isThread: () => false, permissionsFor: () => new PermissionsBitField(PermissionsBitField.All) };
  const guild = { channels: { fetch: async () => channel }, members: { me: {} } };
  let messageId = 0;
  const runTool = async (content, input, channelId = main) => {
    const requested = heartbeatRequest(content);
    assert.ok(requested);
    const tool = defineHeartbeatManageTool(store, channels, manager.isAdmin,
      { guild, guildId, channelId, id: String(++messageId), member: {}, author: { id: 'admin' }, content }, (_change, apply) => apply());
    return JSON.parse(await tool.execute(JSON.stringify(input)));
  };
  const instruction = 'Nhắc họp nhóm';
  const create = { action: 'create', run_at: '2026-11-30T21:05', instruction };
  assert.equal((await runTool('Tạo lịch Heartbeat', { ...create, interval_minutes: 20 })).code, 'invalid_args');
  assert.equal((await runTool('Tạo lịch Heartbeat', { ...create, run_at: '2026-11-30T20:00' })).code, 'invalid_args');
  assert.equal((await runTool('Nhắc tớ họp nhóm lúc 21:05.', create)).schedule.kind, 'once');
  assert.equal((await runTool('Tạm dừng cron 1', { action: 'pause', id: 1 }, other)).code, 'invalid_args');
  assert.equal((await runTool('Tạm dừng cron 1', { action: 'pause', id: 1 })).schedule.paused, true);
  time += 6 * minute;
  assert.equal(store.claim(), undefined);
  assert.equal((await runTool('Tiếp tục lịch 1', { action: 'resume', id: 1 })).schedule.paused, false);
  const scheduled = store.claim();
  assert.ok(scheduled);
  t.mock.method(console, 'warn', () => {});
  store.finish(scheduled.id, 'limit');
  assert.equal((await runTool('Tiếp tục lịch 1', { action: 'resume', id: 1 })).code, 'invalid_args');
  assert.equal((await runTool('Sửa lịch 1 thành mỗi 20 phút', { action: 'update', id: 1, interval_minutes: 20, toolset: 'activity' })).schedule.kind, 'interval');
  assert.equal((await runTool('Chạy cron 1 ngay', { action: 'run_now', id: 1 })).code, 'execution_failed');
  time += 15 * minute;
  assert.equal((await runTool('Chạy cron 1 ngay', { action: 'run_now', id: 1 })).queued, true);
  const scheduler = createHeartbeatScheduler({
    store, canUse: () => true, split: content => [content],
    report: async ({ heartbeat }) => {
      assert.equal(heartbeat.toolset, 'activity');
      return { status: 'ready', content: instruction };
    },
    resolve: async heartbeat => {
      assert.equal(heartbeat.channelId, main);
      return { send: async () => { throw new Error('private Discord response'); } };
    },
  });
  await scheduler.tick();
  await scheduler.close();
  const history = (await runTool('Xem lịch sử chạy cron', { action: 'list' })).schedules[0];
  assert.deepEqual(history.recent_runs.map(run => [run.status, run.manual]), [['failed', true], ['skipped', false]]);
  assert.equal(history.last_error.error, 'delivery_failed');
  assert.doesNotMatch(JSON.stringify(history), /private Discord response|limit|quota/i);
  assert.deepEqual((await runTool('Xem danh sách lịch', { action: 'list' }, other)).schedules, []);
});

test('heartbeat jobs can narrow the read-only tools in their report turn', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const store = createHeartbeatStore(db, () => origin);
  const advertised = [];
  const report = createHeartbeatReports({
    incidents: createChannelIncidents(db), archive: createArchive(db, () => origin), store,
    ledger: createUsageLedger(db, () => new Date(origin)), model: 'deepinfra/tencent/Hy4-flash',
    now: () => origin, soul: 'Alya',
    guard: { route: async () => ({ status: 'ok' }), screen: async () => 'safe' },
    router: { chat: { completions: { create: async request => {
      advertised.push(request.tools?.map(tool => tool.function.name) ?? []);
      return { model: 'tencent/Hy4-flash', usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [{ message: { content: 'Xong.' } }] };
    } } } },
  });
  for (const toolset of ['history', 'activity', 'none']) {
    const job = store.create({ ...settings, toolset }, `job-${toolset}`);
    assert.ok(store.enqueue(job, `manual-${toolset}`));
    const run = store.claim();
    assert.equal((await report(run, () => true)).status, 'ready');
    store.finish(run.id, 'sent');
  }
  assert.deepEqual(advertised, [['search_history', 'recent_history'], ['heartbeat_activity'], []]);
});
