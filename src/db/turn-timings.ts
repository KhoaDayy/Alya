import type Database from 'better-sqlite3';
import type { TurnStage } from '../llm/turn-timing.js';

const retentionMs = 7 * 86_400_000;
const slowTurnMs = 10_000;

export type TurnTimingRecord = {
  guildId: string;
  channelId: string;
  messageId: string;
  /** Discord's timestamp for the triggering message. */
  messageAt: number;
  /** Wall-clock time when the gateway delivered the message. */
  receivedAt: number;
  totalMs: number;
  firstModelMs: number | null;
  replyMs: number | null;
  loopLagMs: number;
  outcome: string;
  stages: readonly TurnStage[];
};

/** Per-stage latency for chat turns, kept for a week like the tool trace. */
export function createTurnTimings(db: Database.Database, now = Date.now) {
  const add = db.prepare(`
    INSERT OR REPLACE INTO turn_timings (
      turn_key, guild_id, channel_id, message_id, message_at, received_at, total_ms, first_model_ms, reply_ms, loop_lag_ms, outcome, stages
    ) VALUES (
      @turnKey, @guildId, @channelId, @messageId, @messageAt, @receivedAt, @totalMs, @firstModelMs, @replyMs, @loopLagMs, @outcome, @stages
    )
  `);
  const trim = db.prepare('DELETE FROM turn_timings WHERE received_at < ?');
  const recent = db.prepare<{ limit: number }, Record<string, unknown>>(`
    SELECT guild_id AS guildId, channel_id AS channelId, message_id AS messageId, message_at AS messageAt, received_at AS receivedAt,
      total_ms AS totalMs, first_model_ms AS firstModelMs, reply_ms AS replyMs, loop_lag_ms AS loopLagMs, outcome, stages
    FROM turn_timings ORDER BY received_at DESC LIMIT @limit
  `);
  trim.run(now() - retentionMs);
  return {
    record(record: TurnTimingRecord) {
      trim.run(now() - retentionMs);
      add.run({ ...record, turnKey: `${record.messageId}:${record.receivedAt}`, stages: JSON.stringify(record.stages) });
      if (record.totalMs >= slowTurnMs) {
        const deliveryLag = record.receivedAt - record.messageAt;
        console.info('Lượt chat chậm', {
          messageId: record.messageId, totalMs: record.totalMs, deliveryLagMs: deliveryLag, loopLagMs: record.loopLagMs,
          stages: record.stages.map(({ stage, startMs, durationMs }) => `${stage}@${startMs}+${durationMs}`).join(' '),
        });
      }
    },
    recent: (limit = 20) => recent.all({ limit }).map(row => ({ ...row, stages: JSON.parse(String(row.stages)) as TurnStage[] })),
  };
}

export type TurnTimings = ReturnType<typeof createTurnTimings>;
