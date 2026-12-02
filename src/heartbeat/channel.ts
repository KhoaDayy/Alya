import { ChannelType, PermissionFlagsBits } from 'discord.js';
import type { Guild, GuildMember } from 'discord.js';

const readPermissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

export async function getReportChannel(guild: Guild, channelId: string, actor: GuildMember) {
  const channel = await guild.channels.fetch(channelId, { force: true }).catch(() => null);
  const me = guild.members.me;
  if (!channel?.isSendable() || !me || !channel.permissionsFor(actor)?.has(readPermissions)) return;
  const send = channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  if ((channel.isThread() && channel.archived) || !channel.permissionsFor(me)?.has([...readPermissions, send])) return;
  if (channel.type === ChannelType.PrivateThread && !channel.permissionsFor(actor)?.has(PermissionFlagsBits.ManageThreads) &&
    !await channel.members.fetch({ member: actor.id, force: true, cache: false }).catch(() => undefined)) return;
  return channel;
}
