export default `
  CREATE TABLE message_archive (
    message_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    content TEXT NOT NULL,
    search_text TEXT NOT NULL
  );
  CREATE INDEX archive_channel ON message_archive (guild_id, channel_id, created_at);
  CREATE INDEX archive_author ON message_archive (guild_id, user_id);
  CREATE INDEX archive_age ON message_archive (created_at);
  CREATE VIRTUAL TABLE archive_search USING fts5(
    search_text, content='message_archive', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
  );
  INSERT INTO archive_search (archive_search, rank) VALUES ('secure-delete', 1);
  CREATE TRIGGER archive_insert AFTER INSERT ON message_archive BEGIN
    INSERT INTO archive_search (rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
  CREATE TRIGGER archive_delete AFTER DELETE ON message_archive BEGIN
    INSERT INTO archive_search (archive_search, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
  END;
  CREATE TRIGGER archive_update AFTER UPDATE ON message_archive BEGIN
    INSERT INTO archive_search (archive_search, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
    INSERT INTO archive_search (rowid, search_text) VALUES (new.rowid, new.search_text);
  END;
  CREATE TABLE memory_members (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    notified INTEGER NOT NULL DEFAULT 0,
    fresh_after INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  CREATE TABLE memory_reviews (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    from_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, channel_id)
  ) WITHOUT ROWID;
  CREATE TABLE memory_purges (
    kind TEXT NOT NULL CHECK (kind IN ('member', 'channel', 'message')),
    guild_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    PRIMARY KEY (kind, guild_id, target_id)
  ) WITHOUT ROWID;
`;
