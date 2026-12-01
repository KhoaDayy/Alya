import { Events } from 'discord.js';
import type { Client, Guild } from 'discord.js';
import type { UsageLedger } from '../budget/ledger.js';
import { commandDefinitions, handleCommand } from '../commands/commands.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { errorSummary } from '../logging.js';
import type { MemoryService } from '../memory/memory.js';

export function registerGateway(
  client: Client,
  allowedGuildIds: ReadonlySet<string>,
  channels: ChannelWhitelist,
  ledger: UsageLedger,
  memory?: MemoryService,
  trace?: ToolTrace,
): void {
  let ready = false;
  const configuringGuildIds = new Set<string>();

  async function configureGuild(guild: Guild): Promise<void> {
    if (!guild.available || configuringGuildIds.has(guild.id)) return;
    configuringGuildIds.add(guild.id);
    try {
      if (!allowedGuildIds.has(guild.id)) {
        await guild.leave();
        console.info(`Đã rời server ngoài danh sách: ${guild.id}`);
        return;
      }
      for (const command of commandDefinitions) {
        await guild.commands.create(command);
      }
      console.info(`Đã đăng ký slash command cho server ${guild.id}.`);
    } catch (error) {
      console.error(`Không thể cấu hình server ${guild.id}:`, errorSummary(error));
    } finally {
      configuringGuildIds.delete(guild.id);
    }
  }

  client.once(Events.ClientReady, async (readyClient) => {
    ready = true;
    console.info(`Alya đã online (ID ${readyClient.user.id}).`);
    await Promise.all(readyClient.guilds.cache.map(configureGuild));
  });
  const configureLiveGuild = (guild: Guild) => {
    if (ready) return configureGuild(guild);
  };
  client.on(Events.GuildCreate, configureLiveGuild);
  client.on(Events.GuildAvailable, configureLiveGuild);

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

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand() || !interaction.inGuild()) return;
    if (!allowedGuildIds.has(interaction.guildId)) return;

    try {
      await handleCommand(interaction, channels, ledger, memory, trace);
    } catch (error) {
      console.error(`Lỗi slash command /${interaction.commandName}:`, errorSummary(error));
    }
  });
  client.on(Events.Error, (error) => {
    console.error('Lỗi gateway Discord:', errorSummary(error));
  });
}
