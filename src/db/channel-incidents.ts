import type Database from 'better-sqlite3';

type ChannelScope = { guildId: string; channelId: string };
export type ModerationEvent = ChannelScope & {
  messageId: string;
  stage: 'input' | 'attachment' | 'tool' | 'reply';
};

export function createChannelIncidents(db: Database.Database, now = Date.now) {
  const recordBlock = db.prepare(`
    INSERT OR IGNORE INTO moderation_events (guild_id, channel_id, message_id, stage, created_at)
    VALUES (@guildId, @channelId, @messageId, @stage, @createdAt)
  `);
  const recordError = db.prepare('INSERT INTO chat_errors (guild_id, channel_id, occurred_at) VALUES (?, ?, ?)');
  const counts = db.prepare<ChannelScope & { since: number }, { blocks: number; chatErrors: number }>(`
    SELECT
      (SELECT COUNT(*) FROM moderation_events WHERE guild_id=@guildId AND channel_id=@channelId AND created_at>=@since) AS blocks,
      (SELECT COUNT(*) FROM chat_errors WHERE guild_id=@guildId AND channel_id=@channelId AND occurred_at>=@since) AS chatErrors
  `);

  return {
    recordBlock(event: ModerationEvent) {
      recordBlock.run({ ...event, createdAt: now() });
    },
    recordError({ guildId, channelId }: ChannelScope) {
      recordError.run(guildId, channelId, now());
    },
    countsSince: (scope: ChannelScope, since: number) => counts.get({ ...scope, since }),
  };
}

export type ChannelIncidents = ReturnType<typeof createChannelIncidents>;
