export default `
  CREATE TABLE image_captions (
    image_key TEXT PRIMARY KEY,
    caption TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID
`;
