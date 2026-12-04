export default `
  CREATE TABLE turn_timings (
    turn_key TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    message_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    total_ms INTEGER NOT NULL,
    first_model_ms INTEGER,
    reply_ms INTEGER,
    loop_lag_ms INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    stages TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX turn_timings_received ON turn_timings (received_at);
`;
