export default `
  CREATE TABLE user_quotas_daily (
    day TEXT NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('web', 'image')),
    used INTEGER NOT NULL,
    PRIMARY KEY (day, user_id, kind)
  ) WITHOUT ROWID;
`;
