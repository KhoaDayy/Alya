import type Database from 'better-sqlite3';

export function createChannelWhitelist(db: Database.Database) {
  const select = db.prepare('SELECT 1 FROM channel_whitelist WHERE guild_id = ? AND channel_id = ?');
  const insert = db.prepare(`
    INSERT INTO channel_whitelist (guild_id, channel_id)
    VALUES (?, ?)
    ON CONFLICT (guild_id, channel_id) DO NOTHING
  `);
  const deleteChannel = db.prepare('DELETE FROM channel_whitelist WHERE guild_id = ? AND channel_id = ?');
  const listChannels = db.prepare<[string], { channel_id: string }>(`
    SELECT channel_id FROM channel_whitelist WHERE guild_id = ? ORDER BY channel_id
  `);

  return {
    has(guildId: string, channelId: string): boolean {
      return select.get(guildId, channelId) !== undefined;
    },
    add(guildId: string, channelId: string): boolean {
      return insert.run(guildId, channelId).changes > 0;
    },
    remove(guildId: string, channelId: string): boolean {
      return deleteChannel.run(guildId, channelId).changes > 0;
    },
    list(guildId: string): string[] {
      return listChannels.all(guildId).map((row) => row.channel_id);
    },
  };
}

export type ChannelWhitelist = ReturnType<typeof createChannelWhitelist>;
