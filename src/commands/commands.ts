import { readdirSync } from 'node:fs';
import type { ChatInputCommandInteraction, RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import type { UsageLedger } from '../budget/ledger.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { ToolTrace } from '../db/tool-trace.js';
import type { MemoryCard } from '../discord/memory-card.js';
import type { MemoryService } from '../memory/memory.js';

type CommandServices = {
  channels: ChannelWhitelist;
  ledger: UsageLedger;
  memoryService?: MemoryService;
  memoryCard?: MemoryCard;
  trace?: ToolTrace;
};

export type CommandInteraction = ChatInputCommandInteraction<'cached' | 'raw'>;
export type SlashCommand = {
  definition: RESTPostAPIChatInputApplicationCommandsJSONBody;
  execute: (interaction: CommandInteraction, services: CommandServices) => Promise<void>;
};

const entries = new URL('./entries/', import.meta.url);
const files = readdirSync(entries, { withFileTypes: true })
  .filter(entry => entry.isFile() && /^[a-z0-9-]+\.command\.js$/.test(entry.name))
  .map(entry => entry.name)
  .sort();

const registry = new Map<string, SlashCommand>();
for (const file of files) {
  const { default: command }: { default: SlashCommand } = await import(new URL(file, entries).href);
  const { name } = command.definition;
  if (registry.has(name)) throw new Error(`Slash command đã tồn tại: ${name}`);
  registry.set(name, command);
}

export const commandDefinitions = [...registry.values()].map(command => command.definition);

export async function handleCommand(
  interaction: CommandInteraction,
  channels: ChannelWhitelist,
  ledger: UsageLedger,
  memoryService?: MemoryService,
  trace?: ToolTrace,
  memoryCard?: MemoryCard,
): Promise<void> {
  await registry.get(interaction.commandName)?.execute(interaction, { channels, ledger, memoryService, memoryCard, trace });
}
