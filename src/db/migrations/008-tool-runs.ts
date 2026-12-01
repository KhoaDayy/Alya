export default `
  CREATE TABLE tool_runs (
    id INTEGER PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'denied')),
    duration_ms INTEGER NOT NULL,
    occurred_at INTEGER NOT NULL
  );
  CREATE INDEX tool_runs_channel ON tool_runs (guild_id, channel_id, occurred_at, id);
  CREATE INDEX tool_runs_retention ON tool_runs (occurred_at);
`;
