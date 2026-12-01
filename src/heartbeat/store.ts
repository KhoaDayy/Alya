import type Database from 'better-sqlite3';
import { CronExpressionParser } from 'cron-parser';
import type { ChannelScope } from '../memory/archive.js';

const timeZone = 'Asia/Ho_Chi_Minh';
const leaseMs = 10 * 60_000;
export type Heartbeat = ChannelScope & {
  id: number;
  ownerId: string;
  cron: string;
  instruction: string;
  paused: number;
  nextAt: number;
  revision: number;
};
export type HeartbeatRun = {
  id: number;
  heartbeat: Heartbeat;
  scheduledAt: number;
  manual: boolean;
};
export type RunOutcome = 'sent' | 'quiet' | 'failed' | 'blocked' | 'limit' | 'cancelled';
type Settings = Pick<Heartbeat, 'guildId' | 'channelId' | 'ownerId' | 'cron' | 'instruction'>;

export function nextOccurrence(cron: string, from: number): number {
  if (cron.trim().split(/\s+/).length !== 5) throw new Error('Cron cần đúng 5 trường.');
  return CronExpressionParser.parse(cron, { currentDate: new Date(from), tz: timeZone, hashSeed: cron }).next().getTime();
}

const fields = 'h.id, h.guild_id AS guildId, h.channel_id AS channelId, h.owner_id AS ownerId, h.cron, h.instruction, h.paused, h.next_at AS nextAt, h.revision';
const pending = "status IN ('queued', 'running')";

export function createHeartbeatStore(db: Database.Database, now = Date.now) {
  const get = db.prepare<[string, number], Heartbeat>(`SELECT ${fields} FROM heartbeats h WHERE h.guild_id=? AND h.id=?`);
  const list = db.prepare<[string], Heartbeat>(`SELECT ${fields} FROM heartbeats h WHERE h.guild_id=? ORDER BY h.id`);
  const create = db.prepare(`
    INSERT INTO heartbeats (guild_id, channel_id, owner_id, cron, instruction, next_at, created_message_id)
    VALUES (@guildId, @channelId, @ownerId, @cron, @instruction, @nextAt, @messageId)
    ON CONFLICT (created_message_id) DO NOTHING
  `);
  const byMessage = db.prepare<[string, string], Heartbeat>(`SELECT ${fields} FROM heartbeats h WHERE h.guild_id=? AND h.created_message_id=?`);
  const update = db.prepare(`
    UPDATE heartbeats SET channel_id=@channelId, owner_id=@ownerId, cron=@cron, instruction=@instruction,
      paused=@paused, next_at=COALESCE(@nextAt, next_at), revision=revision+1
    WHERE guild_id=@guildId AND id=@id AND revision=@revision
  `);
  const drop = db.prepare('DELETE FROM heartbeats WHERE guild_id=? AND id=? AND revision=?');
  const cancelQueued = db.prepare("UPDATE heartbeat_runs SET status='cancelled', finished_at=? WHERE heartbeat_id=? AND status='queued'");
  const due = db.prepare<[number], Heartbeat>(`
    SELECT ${fields} FROM heartbeats h
    WHERE h.paused=0 AND h.next_at<=?
      AND NOT EXISTS (SELECT 1 FROM heartbeat_runs r WHERE r.heartbeat_id=h.id AND ${pending})
    ORDER BY h.next_at, h.id LIMIT 1
  `);
  const queued = db.prepare<[], Heartbeat & { runId: number; scheduledAt: number }>(`
    SELECT ${fields}, r.id AS runId, r.scheduled_at AS scheduledAt
    FROM heartbeat_runs r JOIN heartbeats h ON h.id=r.heartbeat_id
    WHERE r.status='queued' ORDER BY r.scheduled_at, r.id LIMIT 1
  `);
  const advance = db.prepare('UPDATE heartbeats SET next_at=? WHERE id=?');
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
  const finish = db.prepare("UPDATE heartbeat_runs SET status=?, finished_at=? WHERE id=? AND status='running'");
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

  const claim = db.transaction((): HeartbeatRun | undefined => {
    const timestamp = now();
    recover.run(timestamp, timestamp - leaseMs);
    const manual = queued.get();
    const scheduled = due.get(timestamp);
    if (manual && (!scheduled || manual.scheduledAt <= scheduled.nextAt)) {
      const { runId, scheduledAt, ...heartbeat } = manual;
      startManual.run(timestamp, heartbeat.channelId, runId);
      return { id: runId, heartbeat, scheduledAt, manual: true };
    }
    if (!scheduled) return;
    advance.run(nextOccurrence(scheduled.cron, timestamp), scheduled.id);
    const run = startScheduled.run(scheduled.id, scheduled.guildId, scheduled.channelId, scheduled.nextAt, timestamp);
    return { id: Number(run.lastInsertRowid), heartbeat: scheduled, scheduledAt: scheduled.nextAt, manual: false };
  });

  return {
    get: (guildId: string, id: number) => get.get(guildId, id),
    list: (guildId: string) => list.all(guildId),
    create(settings: Settings, messageId: string) {
      create.run({ ...settings, messageId, nextAt: nextOccurrence(settings.cron, now()) });
      return byMessage.get(settings.guildId, messageId);
    },
    update: db.transaction((snapshot: Heartbeat, settings: Pick<Settings, 'channelId' | 'ownerId' | 'cron' | 'instruction'>, paused: boolean) => {
      const nextAt = settings.cron === snapshot.cron && (paused || !snapshot.paused)
        ? null : nextOccurrence(settings.cron, now());
      const changed = update.run({ ...snapshot, ...settings, nextAt, paused: Number(paused) }).changes;
      if (changed && paused && !snapshot.paused) cancelQueued.run(now(), snapshot.id);
      return changed ? get.get(snapshot.guildId, snapshot.id) : undefined;
    }).immediate,
    delete: db.transaction((snapshot: Heartbeat) => {
      if (!drop.run(snapshot.guildId, snapshot.id, snapshot.revision).changes) return false;
      cancelQueued.run(now(), snapshot.id);
      return true;
    }).immediate,
    enqueue: db.transaction((snapshot: Heartbeat, messageId: string) => {
      if (get.get(snapshot.guildId, snapshot.id)?.revision !== snapshot.revision) return false;
      return Boolean(enqueue.run(snapshot.id, snapshot.guildId, snapshot.channelId, now(), messageId).changes);
    }).immediate,
    claim: claim.immediate,
    isCurrent(run: HeartbeatRun) {
      return get.get(run.heartbeat.guildId, run.heartbeat.id)?.revision === run.heartbeat.revision &&
        Boolean(leased.get(run.id, now() - leaseMs));
    },
    finish: (id: number, outcome: RunOutcome) => finish.run(outcome, now(), id),
    failuresSince: ({ guildId, channelId }: ChannelScope, since: number) => faults.get(guildId, channelId, since)?.failures ?? 0,
    previousRunAt: (run: HeartbeatRun) => previous.get(run.heartbeat.id, run.heartbeat.channelId, run.id)?.startedAt,
  };
}

export type HeartbeatStore = ReturnType<typeof createHeartbeatStore>;
