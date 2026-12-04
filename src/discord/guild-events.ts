import { Events } from 'discord.js';
import type { Client, Guild } from 'discord.js';
import { commandDefinitions } from '../commands/commands.js';
import type { DiscordActionRule } from '../config.js';
import { errorSummary } from '../logging.js';
import { memberInfoAction } from '../tools/discord/member-info.js';
import { pinActionNames, pinPilotCommand } from './action-interactions.js';
import { memberInfoCommand } from './member-info-interaction.js';
import { skillCommand } from './skill-command.js';

export function registerGuildEvents(
  client: Client, allowedGuildIds: ReadonlySet<string>, actionRules: readonly DiscordActionRule[] = [],
  pinPilotEnabled = false,
  leaveOtherGuilds = true,
): void {
  let ready = false;
  const configuringGuildIds = new Set<string>();

  async function configureGuild(guild: Guild): Promise<void> {
    if (!guild.available || configuringGuildIds.has(guild.id)) return;
    configuringGuildIds.add(guild.id);
    try {
      if (!allowedGuildIds.has(guild.id)) {
        if (!leaveOtherGuilds) return;
        await guild.leave();
        console.info(`Đã rời server ngoài danh sách: ${guild.id}`);
        return;
      }
      for (const command of commandDefinitions) {
        await guild.commands.create(command);
      }
      await guild.commands.create(skillCommand);
      if (actionRules.some(rule => rule.guildId === guild.id && rule.action === memberInfoAction)) {
        await guild.commands.create(memberInfoCommand);
      }
      if (pinPilotEnabled && actionRules.some(rule => rule.guildId === guild.id && pinActionNames.some(action => action === rule.action))) {
        await guild.commands.create(pinPilotCommand);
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
}
