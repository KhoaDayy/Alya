import type Database from 'better-sqlite3';
import type { ChannelScope } from '../memory/archive.js';

const retentionMs = 7 * 86_400_000;
export type ToolOutcome = { tool: string; outcome: 'ok' | 'error' | 'denied'; durationMs: number };
type ToolRun = ToolOutcome & { occurredAt: number };

export function createToolTrace(db: Database.Database, now = Date.now) {
  const add = db.prepare(`
    INSERT INTO tool_runs (guild_id, channel_id, tool, outcome, duration_ms, occurred_at)
    VALUES (@guildId, @channelId, @tool, @outcome, @durationMs, @occurredAt)
  `);
  const recent = db.prepare<ChannelScope & { cutoff: number }, ToolRun>(`
    SELECT tool, outcome, duration_ms AS durationMs, occurred_at AS occurredAt
    FROM tool_runs WHERE guild_id=@guildId AND channel_id=@channelId AND occurred_at>=@cutoff
    ORDER BY occurred_at DESC, id DESC LIMIT 20
  `);
  const trim = db.prepare('DELETE FROM tool_runs WHERE occurred_at < ?');
  let pruneAfter = 0;

  function prune(timestamp: number): void {
    if (timestamp < pruneAfter) return;
    trim.run(timestamp - retentionMs);
    pruneAfter = timestamp + 86_400_000;
  }
  prune(now());

  return {
    record(scope: ChannelScope, item: ToolOutcome) {
      const occurredAt = now();
      prune(occurredAt);
      add.run({ ...scope, tool: item.tool, outcome: item.outcome, durationMs: item.durationMs, occurredAt });
    },
    recent: (scope: ChannelScope) => recent.all({ ...scope, cutoff: now() - retentionMs }),
  };
}

export type ToolTrace = ReturnType<typeof createToolTrace>;
