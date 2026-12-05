import { Events } from 'discord.js';
import type { Client } from 'discord.js';
import type { UsageLedger } from '../budget/ledger.js';
import { handleCommand } from '../commands/commands.js';
import type { DiscordActionRule } from '../config.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { errorSummary } from '../logging.js';
import type { MemoryService } from '../memory/memory.js';

import type { DiscordActionInteractions } from './action-interactions.js';
import { createMemoryCard } from './memory-card.js';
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
  actionInteractions?: DiscordActionInteractions,
  leaveOtherGuilds = true,
): void {
  registerGuildEvents(client, allowedGuildIds, actionRules, actionInteractions?.enabled, leaveOtherGuilds);
  registerChannelEvents(client, allowedGuildIds, channels, memory);
  const memoryCard = memory && createMemoryCard(memory, undefined, guildId => allowedGuildIds.has(guildId));

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.inGuild()) return;
    if (!allowedGuildIds.has(interaction.guildId)) return;

    try {
      const action = actionInteractions?.handle(interaction);
      if (action) await action;
      else if (memoryCard && interaction.isButton() && memoryCard.owns(interaction)) await memoryCard.handle(interaction);
      else if (interaction.isChatInputCommand()) await handleCommand(interaction, channels, ledger, memory, trace, memoryCard);
    } catch (error) {
      console.error('Lỗi interaction Discord:', errorSummary(error));
    }
  });
  client.on(Events.Error, (error) => {
    console.error('Lỗi gateway Discord:', errorSummary(error));
  });
}
