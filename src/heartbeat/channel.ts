import { ChannelType, PermissionFlagsBits } from 'discord.js';
import type { Guild, GuildBasedChannel, GuildMember } from 'discord.js';

const readPermissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];

function canReadAndSend(channel: GuildBasedChannel, actor: GuildMember, me: GuildMember | null) {
  if (!me || !channel.permissionsFor(actor)?.has(readPermissions)) return false;
  const send = channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  return !(channel.isThread() && channel.archived) && Boolean(channel.permissionsFor(me)?.has([...readPermissions, send]));
}

export function canAccessReportChannel(channel: GuildBasedChannel, actor: GuildMember, me: GuildMember | null) {
  return canReadAndSend(channel, actor, me) &&
    (channel.type !== ChannelType.PrivateThread || channel.permissionsFor(actor)?.has(PermissionFlagsBits.ManageThreads) ||
      channel.members.cache.has(actor.id));
}

export async function getReportChannel(guild: Guild, channelId: string, actor: GuildMember) {
  const channel = await guild.channels.fetch(channelId, { force: true }).catch(() => null);
  if (!channel?.isSendable() || !canReadAndSend(channel, actor, guild.members.me)) return;
  if (channel.type === ChannelType.PrivateThread && !channel.permissionsFor(actor)?.has(PermissionFlagsBits.ManageThreads) &&
    !await channel.members.fetch({ member: actor.id, force: true }).catch(() => undefined)) return;
  if (canAccessReportChannel(channel, actor, guild.members.me)) return channel;
}
