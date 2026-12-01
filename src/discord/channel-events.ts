import { Events } from 'discord.js';
import type { Client } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { errorSummary } from '../logging.js';
import type { MemoryService } from '../memory/memory.js';

export function registerChannelEvents(
  client: Client,
  allowedGuildIds: ReadonlySet<string>,
  channels: ChannelWhitelist,
  memory?: MemoryService,
): void {
  async function removeDeletedChannel(guildId: string, channelId: string): Promise<void> {
    if (!allowedGuildIds.has(guildId)) return;
    try {
      channels.remove(guildId, channelId);
      await memory?.clearChannel({ guildId, channelId });
    } catch (error) {
      console.error(`Không thể xóa kênh ${channelId} khỏi danh sách:`, errorSummary(error));
    }
  }

  client.on(Events.ChannelDelete, (channel) => {
    if ('guildId' in channel) void removeDeletedChannel(channel.guildId, channel.id);
  });
  client.on(Events.ThreadDelete, (thread) => {
    void removeDeletedChannel(thread.guildId, thread.id);
  });
}
