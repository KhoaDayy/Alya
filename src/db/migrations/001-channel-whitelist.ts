export default `
  CREATE TABLE channel_whitelist (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, channel_id)
  ) WITHOUT ROWID
`;
