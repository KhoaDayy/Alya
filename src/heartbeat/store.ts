import type Database from 'better-sqlite3';
import type { ChannelScope } from '../memory/archive.js';
import { minimumGapMs, nextOccurrence } from './cron.js';
import { firstOccurrence, nextRepeatedOccurrence } from './schedule.js';
import type { Schedule } from './schedule.js';

const leaseMs = 10 * 60_000;
export const heartbeatPollMs = 5_000;
export const maximumJobsPerGuild = 20;
export const heartbeatJobLimitMessage = `Máy chủ lưu tối đa ${maximumJobsPerGuild} lịch chưa hoàn tất. Hãy xem các lịch đã lưu.`;
export const reportToolsets = ['default', 'history', 'activity', 'none'] as const;
export type ReportToolset = typeof reportToolsets[number];
export class HeartbeatJobLimitError extends Error {}

export type Heartbeat = ChannelScope & {
  id: number;
  ownerId: string;
  schedule: Schedule;
  instruction: string;
  paused: number;
  completed: number;
  nextAt: number;
  revision: number;
  toolset: ReportToolset;
};
export type HeartbeatRun = {
  id: number;
  heartbeat: Heartbeat;
  scheduledAt: number;
  manual: boolean;
};
export type RunOutcome = 'sent' | 'quiet' | 'failed' | 'blocked' | 'limit' | 'cancelled';
export type RunFailure = 'report_failed' | 'delivery_failed';
type RunSummary = {
  status: RunOutcome | 'interrupted' | 'queued' | 'running';
  scheduledAt: number;
  finishedAt: number | null;
  manual: 0 | 1;
  failure: RunFailure | null;
};
type Settings = Pick<Heartbeat, 'guildId' | 'channelId' | 'ownerId' | 'schedule' | 'instruction'> &
  Partial<Pick<Heartbeat, 'toolset'>>;
type Edit = Pick<Settings, 'ownerId' | 'instruction' | 'toolset'> & Partial<Pick<Settings, 'schedule'>>;
type ScheduleColumns = { kind: Schedule['kind']; cron: string; value: number | null };
type HeartbeatRow = Omit<Heartbeat, 'schedule'> & ScheduleColumns;

const fields = `h.id, h.guild_id AS guildId, h.channel_id AS channelId, h.owner_id AS ownerId, h.cron, h.instruction,
  h.paused, h.completed, h.next_at AS nextAt, h.revision, h.schedule_kind AS kind, h.schedule_value AS value, h.toolset`;
const pending = "status IN ('queued', 'running')";
const runFields = 'status, scheduled_at AS scheduledAt, finished_at AS finishedAt, manual_key IS NOT NULL AS manual, failure';

function scheduleColumns(schedule: Schedule): ScheduleColumns {
  switch (schedule.kind) {
    case 'cron': return { kind: 'cron', cron: schedule.cron, value: null };
    case 'once': return { kind: 'once', cron: '', value: schedule.at };
    case 'interval': return { kind: 'interval', cron: '', value: schedule.minutes };
  }
}

function readHeartbeat({ kind, cron, value, ...row }: HeartbeatRow): Heartbeat {
  if (kind === 'cron') return { ...row, schedule: { kind, cron } };
  if (value === null) throw new Error('Heartbeat thiếu giá trị lịch.');
  return { ...row, schedule: kind === 'once' ? { kind, at: value } : { kind, minutes: value } };
}

export function createHeartbeatStore(db: Database.Database, now = Date.now) {
  const get = db.prepare<[string, number], HeartbeatRow>(`SELECT ${fields} FROM heartbeats h WHERE h.guild_id=? AND h.id=?`);
  const list = db.prepare<[string], HeartbeatRow>(`SELECT ${fields} FROM heartbeats h WHERE h.guild_id=? ORDER BY h.id`);
  const count = db.prepare<[string], { total: number }>('SELECT COUNT(*) AS total FROM heartbeats WHERE guild_id=? AND completed=0');
  const atJobLimit = (guildId: string) => (count.get(guildId)?.total ?? 0) >= maximumJobsPerGuild;
  const create = db.prepare(`
    INSERT INTO heartbeats (guild_id, channel_id, owner_id, cron, schedule_kind, schedule_value, instruction, next_at, toolset, created_message_id)
    VALUES (@guildId, @channelId, @ownerId, @cron, @kind, @value, @instruction, @nextAt, @toolset, @messageId)
    ON CONFLICT (created_message_id) DO NOTHING
  `);
  const byMessage = db.prepare<[string, string], HeartbeatRow>(`SELECT ${fields} FROM heartbeats h WHERE h.guild_id=? AND h.created_message_id=?`);
  const update = db.prepare(`
    UPDATE heartbeats SET owner_id=@ownerId, cron=@cron, schedule_kind=@kind, schedule_value=@value,
      instruction=@instruction, toolset=@toolset, paused=@paused, completed=@completed, next_at=@nextAt, revision=revision+1
    WHERE guild_id=@guildId AND id=@id AND revision=@revision
  `);
  const drop = db.prepare('DELETE FROM heartbeats WHERE guild_id=? AND id=? AND revision=?');
  const cancelQueued = db.prepare("UPDATE heartbeat_runs SET status='cancelled', finished_at=? WHERE heartbeat_id=? AND status='queued'");
  // Allow one poll interval of start-time jitter between properly spaced scheduled slots.
  const due = db.prepare<{ timestamp: number }, HeartbeatRow>(`
    SELECT ${fields} FROM heartbeats h
    WHERE h.paused=0 AND h.completed=0 AND h.next_at<=@timestamp
      AND NOT EXISTS (SELECT 1 FROM heartbeat_runs r WHERE r.heartbeat_id=h.id AND ${pending})
      AND NOT EXISTS (
        SELECT 1 FROM heartbeat_runs r
        WHERE r.heartbeat_id=h.id AND r.started_at > @timestamp - ${minimumGapMs}
          AND (r.manual_key IS NOT NULL OR r.scheduled_at > h.next_at - ${minimumGapMs}
            OR r.started_at > @timestamp - ${minimumGapMs - heartbeatPollMs})
      )
    ORDER BY h.next_at, h.id LIMIT 1
  `);
  const queued = db.prepare<[], HeartbeatRow & { runId: number; scheduledAt: number }>(`
    SELECT ${fields}, r.id AS runId, r.scheduled_at AS scheduledAt
    FROM heartbeat_runs r JOIN heartbeats h ON h.id=r.heartbeat_id
    WHERE r.status='queued' ORDER BY r.scheduled_at, r.id LIMIT 1
  `);
  const advance = db.prepare('UPDATE heartbeats SET next_at=? WHERE id=?');
  const complete = db.prepare('UPDATE heartbeats SET completed=1 WHERE id=?');
  const coolingDown = db.prepare<[number, number]>('SELECT 1 FROM heartbeat_runs WHERE heartbeat_id=? AND started_at>?');
  const enqueue = db.prepare(`
    INSERT OR IGNORE INTO heartbeat_runs (heartbeat_id, guild_id, channel_id, scheduled_at, status, manual_key)
    VALUES (?, ?, ?, ?, 'queued', ?)
  `);
  const startManual = db.prepare(`
    UPDATE heartbeat_runs SET status='running', started_at=?, channel_id=? WHERE id=? AND status='queued'
  `);
  const startScheduled = db.prepare(`
    INSERT INTO heartbeat_runs (heartbeat_id, guild_id, channel_id, scheduled_at, status, started_at)
    VALUES (?, ?, ?, ?, 'running', ?)
  `);
  const recover = db.prepare("UPDATE heartbeat_runs SET status='interrupted', finished_at=? WHERE status='running' AND started_at<=?");
  const finish = db.prepare("UPDATE heartbeat_runs SET status=?, finished_at=?, failure=? WHERE id=? AND status='running'");
  const leased = db.prepare<[number, number]>("SELECT 1 FROM heartbeat_runs WHERE id=? AND status='running' AND started_at>?");
  const faults = db.prepare<[string, string, number], { failures: number }>(`
    SELECT COUNT(*) AS failures FROM heartbeat_runs
    WHERE guild_id=? AND channel_id=? AND finished_at>=? AND status IN ('failed', 'interrupted')
  `);
  const previous = db.prepare<[number, string, number], { startedAt: number }>(`
    SELECT started_at AS startedAt FROM heartbeat_runs
    WHERE heartbeat_id=? AND channel_id=? AND id<? AND status IN ('sent', 'quiet')
    ORDER BY id DESC LIMIT 1
  `);
  const latestRuns = db.prepare<[number, string], RunSummary>(`
    SELECT ${runFields} FROM heartbeat_runs WHERE heartbeat_id=? AND channel_id=?
    ORDER BY id DESC LIMIT 5
  `);
  const latestError = db.prepare<[number, string], RunSummary>(`
    SELECT ${runFields} FROM heartbeat_runs WHERE heartbeat_id=? AND channel_id=? AND status IN ('failed', 'interrupted')
    ORDER BY id DESC LIMIT 1
  `);

  function getHeartbeat(guildId: string, id: number) {
    const row = get.get(guildId, id);
    return row && readHeartbeat(row);
  }

  const claim = db.transaction((): HeartbeatRun | undefined => {
    const timestamp = now();
    recover.run(timestamp, timestamp - leaseMs);
    const manual = queued.get();
    const scheduled = due.get({ timestamp });
    if (manual && (!scheduled || manual.scheduledAt <= scheduled.nextAt)) {
      const { runId, scheduledAt, ...heartbeat } = manual;
      startManual.run(timestamp, heartbeat.channelId, runId);
      return { id: runId, heartbeat: readHeartbeat(heartbeat), scheduledAt, manual: true };
    }
    if (!scheduled) return;
    const heartbeat = readHeartbeat(scheduled);
    const { id, schedule, nextAt, guildId, channelId } = heartbeat;
    if (schedule.kind === 'once') complete.run(id);
    else advance.run(nextRepeatedOccurrence(schedule, nextAt, timestamp), id);
    const run = startScheduled.run(id, guildId, channelId, nextAt, timestamp);
    return { id: Number(run.lastInsertRowid), heartbeat, scheduledAt: nextAt, manual: false };
  });

  return {
    get: getHeartbeat,
    list: (guildId: string) => list.all(guildId).map(readHeartbeat),
    create: db.transaction((settings: Settings, messageId: string) => {
      const previous = byMessage.get(settings.guildId, messageId);
      if (previous) return readHeartbeat(previous);
      if (atJobLimit(settings.guildId)) return;
      const nextAt = firstOccurrence(settings.schedule, now());
      create.run({ ...settings, ...scheduleColumns(settings.schedule), toolset: settings.toolset ?? 'default', messageId, nextAt });
      const row = byMessage.get(settings.guildId, messageId);
      return row && readHeartbeat(row);
    }).immediate,
    update: db.transaction((snapshot: Heartbeat, settings: Edit, paused: boolean) => {
      // Claim can consume a one-off or advance a recurrence without changing its revision.
      const current = getHeartbeat(snapshot.guildId, snapshot.id);
      if (!current || current.revision !== snapshot.revision) return;
      const schedule = settings.schedule ?? current.schedule;
      const timestamp = now();
      let { nextAt, completed } = current;
      if (settings.schedule) {
        if (completed && atJobLimit(current.guildId)) throw new HeartbeatJobLimitError(heartbeatJobLimitMessage);
        nextAt = firstOccurrence(schedule, timestamp);
        completed = 0;
      } else if (current.paused && !paused && schedule.kind !== 'once') {
        nextAt = schedule.kind === 'cron' ? nextOccurrence(schedule.cron, timestamp) : firstOccurrence(schedule, timestamp);
      }
      update.run({
        ...current, ...settings, ...scheduleColumns(schedule),
        toolset: settings.toolset ?? current.toolset, nextAt, completed, paused: Number(paused),
      });
      cancelQueued.run(timestamp, current.id);
      return getHeartbeat(current.guildId, current.id);
    }).immediate,
    delete: db.transaction((snapshot: Heartbeat) => {
      if (!drop.run(snapshot.guildId, snapshot.id, snapshot.revision).changes) return false;
      cancelQueued.run(now(), snapshot.id);
      return true;
    }).immediate,
    enqueue: db.transaction((snapshot: Heartbeat, messageId: string) => {
      const timestamp = now();
      if (get.get(snapshot.guildId, snapshot.id)?.revision !== snapshot.revision) return false;
      recover.run(timestamp, timestamp - leaseMs);
      if (coolingDown.get(snapshot.id, timestamp - minimumGapMs)) return false;
      return Boolean(enqueue.run(snapshot.id, snapshot.guildId, snapshot.channelId, timestamp, messageId).changes);
    }).immediate,
    claim: claim.immediate,
    isCurrent(run: HeartbeatRun) {
      return get.get(run.heartbeat.guildId, run.heartbeat.id)?.revision === run.heartbeat.revision &&
        Boolean(leased.get(run.id, now() - leaseMs));
    },
    finish: (id: number, outcome: RunOutcome, failure?: RunFailure) => finish.run(outcome, now(), failure ?? null, id),
    failuresSince: ({ guildId, channelId }: ChannelScope, since: number) => faults.get(guildId, channelId, since)?.failures ?? 0,
    previousRunAt: (run: HeartbeatRun) => previous.get(run.heartbeat.id, run.heartbeat.channelId, run.id)?.startedAt,
    runHistory: ({ id, channelId }: Heartbeat) => ({
      runs: latestRuns.all(id, channelId),
      lastError: latestError.get(id, channelId),
    }),
  };
}

export type HeartbeatStore = ReturnType<typeof createHeartbeatStore>;
