import { Events } from 'discord.js';
import type { Client } from 'discord.js';
import type { UsageLedger } from '../budget/ledger.js';
import { handleCommand } from '../commands/commands.js';
import type { DiscordActionRule } from '../config.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { errorSummary } from '../logging.js';
import type { MemoryService } from '../memory/memory.js';

import { registerChannelEvents } from './channel-events.js';
import { registerGuildEvents } from './guild-events.js';

export function registerGateway(
  client: Client,
  allowedGuildIds: ReadonlySet<string>,
  channels: ChannelWhitelist,
  ledger: UsageLedger,
  memory?: MemoryService,
  trace?: ToolTrace,
  actionRules?: readonly DiscordActionRule[],
): void {
  registerGuildEvents(client, allowedGuildIds, actionRules);
  registerChannelEvents(client, allowedGuildIds, channels, memory);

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
