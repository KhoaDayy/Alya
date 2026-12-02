import type Database from 'better-sqlite3';
import type { ChannelScope } from '../memory/archive.js';
import type { ToolDispatchEvent, ToolErrorCode } from '../tools/contracts.js';

export const RECENT_TOOL_RUN_LIMIT = 20;
const retentionMs = 7 * 86_400_000;
const internalTurnId = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const registeredToolName = /^[\w-]{1,64}$/;

export type ToolOutcome = { tool: string; outcome: 'ok' | 'error' | 'denied'; durationMs: number };
type ResultCode = ToolErrorCode | 'ok' | 'partial';
const outcomes: Record<ResultCode, ToolOutcome['outcome']> = {
  ok: 'ok', partial: 'ok', denied: 'denied',
  invalid_args: 'error', unavailable: 'error', timeout: 'error', cancelled: 'error', rate_limited: 'error',
  blocked: 'error', execution_failed: 'error', execution_unknown: 'error', result_budget_exceeded: 'error',
};

type StoredToolRun = ToolOutcome & {
  occurredAt: number;
  turnId: string | null;
  callId: string | null;
  callIndex: number | null;
  resultCode: ResultCode | null;
  attempts: number | null;
  truncated: 0 | 1 | null;
};

export function createToolTrace(db: Database.Database, now = Date.now) {
  const add = db.prepare(`
    INSERT INTO tool_runs (
      guild_id, channel_id, tool, outcome, duration_ms, occurred_at, turn_id, call_id, call_index, result_code, attempts, truncated
    ) VALUES (
      @guildId, @channelId, @tool, @outcome, @durationMs, @occurredAt, @turnId, @callId, @callIndex, @resultCode, @attempts, @truncated
    )
  `);
  const recent = db.prepare<ChannelScope & { cutoff: number; limit: number }, StoredToolRun>(`
    SELECT tool, outcome, duration_ms AS durationMs, occurred_at AS occurredAt, turn_id AS turnId,
      call_id AS callId, call_index AS callIndex, result_code AS resultCode, attempts, truncated
    FROM tool_runs WHERE guild_id=@guildId AND channel_id=@channelId AND occurred_at>=@cutoff
    ORDER BY occurred_at DESC, id DESC LIMIT @limit
  `);
  const trim = db.prepare('DELETE FROM tool_runs WHERE occurred_at < ?');
  trim.run(now() - retentionMs);

  return {
    record({ guildId, channelId }: ChannelScope, event: ToolDispatchEvent) {
      const { turnId, callId, callIndex, attempts, durationMs, truncated, toolName } = event;
      const resultCode = event.status === 'error' ? event.code : event.status;
      if (typeof turnId !== 'string' || !internalTurnId.test(turnId) || callId !== `${turnId}:${callIndex}` ||
          !Number.isSafeInteger(callIndex) || callIndex < 1 || !Number.isSafeInteger(attempts) || attempts < 0 ||
          !Number.isSafeInteger(durationMs) || durationMs < 0 || typeof truncated !== 'boolean' ||
          !Object.hasOwn(outcomes, resultCode)) return;

      const occurredAt = now();
      trim.run(occurredAt - retentionMs);
      // The dispatcher supplies a name only for entries in the local tool registry.
      const tool = typeof toolName === 'string' && registeredToolName.test(toolName) ? toolName : 'unregistered';
      add.run({
        guildId, channelId, tool, outcome: outcomes[resultCode], durationMs, occurredAt,
        turnId, callId, callIndex, resultCode, attempts, truncated: Number(truncated),
      });
      if (tool === 'skill_view' && typeof event.skillDigest === 'string' && /^[a-f0-9]{64}$/.test(event.skillDigest)) {
        console.info('Nhật ký gói skill', { turnId, callId, digest: event.skillDigest, resultCode, durationMs });
      }
    },
    recent({ guildId, channelId }: ChannelScope, limit = RECENT_TOOL_RUN_LIMIT) {
      const cutoff = now() - retentionMs;
      trim.run(cutoff);
      return recent.all({ guildId, channelId, cutoff, limit }).map(({ truncated, ...row }) => ({
        ...row, truncated: truncated === null ? null : truncated === 1,
      }));
    },
  };
}

export type ToolTrace = ReturnType<typeof createToolTrace>;
