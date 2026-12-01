export default `
  CREATE TABLE moderation_events (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN ('input', 'attachment', 'tool', 'reply')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, channel_id, message_id, stage)
  ) WITHOUT ROWID;
  CREATE INDEX moderation_time ON moderation_events (created_at);
`;
