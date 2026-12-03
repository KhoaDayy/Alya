import { ApplicationCommandType, MessageFlags, escapeMarkdown } from 'discord.js';
import type { UserContextMenuCommandInteraction } from 'discord.js';
import { dispatchTool } from '../llm/tool-dispatch.js';
import { memberInfoAction } from '../tools/discord/member-info.js';
import { createToolRegistry } from '../tools/registry.js';
import type { DiscordActionPolicy } from './action-policy.js';
import { createDiscordReadTools } from './chat-tools.js';

export const memberInfoCommand = { name: 'Alya · Xem tên hiển thị', type: ApplicationCommandType.User } as const;

export async function replyWithSelectedMemberInfo(
  interaction: UserContextMenuCommandInteraction,
  policy: DiscordActionPolicy,
  channelAllowed: () => boolean,
) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const timeoutMs = 10_000;
  const signal = AbortSignal.timeout(timeoutMs);
  const isActive = () => interaction.deferred && interaction.ephemeral === true && !signal.aborted && channelAllowed();
  const { tools, permissions, rechecks } = await createDiscordReadTools(interaction, policy, isActive);
  const registry = createToolRegistry('discord', tools, permissions);
  const { result } = await dispatchTool({
    registry, offered: registry.names(), invokedEffects: new Set(), name: memberInfoAction,
    args: '{"subject":"selected"}', isAllowed: isActive, signal, timeoutMs,
  });
  const data = result.status === 'ok' ? result.data as { display_name: string } : undefined;
  const canDisclose = data && await rechecks.get(memberInfoAction)?.();
  if (interaction.ephemeral !== true) return;
  await interaction.editReply({
    content: data && canDisclose && isActive() ? `Tên hiển thị: ${escapeMarkdown(data.display_name)}` : 'Tớ chưa xem được tên hiển thị ở đây.',
    allowedMentions: { parse: [] },
    flags: MessageFlags.SuppressEmbeds,
  });
}
