import { Events, MessageType } from 'discord.js';
import type { Client, Interaction, Message } from 'discord.js';
import type { DiscordActionRule } from '../config.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { errorSummary } from '../logging.js';
import { createDiscordActionPolicy, createDiscordActionReader } from './action-policy.js';
import { createChatQueue } from './chat-queue.js';
import { createChatResponder } from './chat-response.js';
import type { ChatResponseOptions } from './chat-response.js';
import { memberInfoCommand, replyWithSelectedMemberInfo } from './member-info-interaction.js';
import { fetchParent } from './reply-context.js';

export function registerChat(
  client: Client,
  options: ChatResponseOptions & {
    allowedGuildIds: ReadonlySet<string>;
    channels: ChannelWhitelist;
    actionRules?: readonly DiscordActionRule[];
  },
): () => Promise<void> {
  const { allowedGuildIds, channels, onError, actionRules = [] } = options;
  const discordActionPolicy = actionRules.length ? createDiscordActionPolicy({
    reader: createDiscordActionReader(client), allowedGuildIds, actionRules,
    isChannelAllowed: (guildId, channelId) => channels.has(guildId, channelId),
  }) : undefined;
  const respond = createChatResponder({ ...options, discordActionPolicy });
  const queue = createChatQueue();

  async function onMessage(message: Message): Promise<void> {
    const alyaId = client.user?.id;
    if (!alyaId || !message.inGuild() || message.author.bot || message.webhookId || message.system) return;
    if (!allowedGuildIds.has(message.guildId)) return;

    const channelAllowed = () => channels.has(message.guildId, message.channelId);
    try {
      if (!channelAllowed()) return;
      const submit = (parent?: Message<true>) => queue.submit({
        userId: message.author.id, channelId: message.channelId, messageId: message.id, replyToAlyaId: parent?.id,
      }, async () => {
        try {
          await respond(message, alyaId, parent, channelAllowed);
        } catch (error) {
          onError?.({ guildId: message.guildId, channelId: message.channelId });
          throw error;
        }
      });

      if (message.mentions.users.has(alyaId) && submit()) return;
      if (message.type !== MessageType.Reply) return;
      const repliedUser = message.mentions.repliedUser;
      if (repliedUser && repliedUser.id !== alyaId) return;
      const parent = await fetchParent(message);
      if (parent?.author?.id === alyaId) submit(parent);
    } catch (error) {
      onError?.({ guildId: message.guildId, channelId: message.channelId });
      console.error('Lỗi đọc tin nhắn Discord:', errorSummary(error));
    }
  }

  async function onInteraction(interaction: Interaction): Promise<void> {
    if (!discordActionPolicy || !interaction.isUserContextMenuCommand() || interaction.commandName !== memberInfoCommand.name ||
      !interaction.inGuild()) return;
    const { guildId, channelId } = interaction;
    try {
      await replyWithSelectedMemberInfo(interaction, discordActionPolicy,
        () => allowedGuildIds.has(guildId) && channels.has(guildId, channelId));
    } catch (error) {
      onError?.({ guildId, channelId });
      console.error('Lỗi đọc tên hiển thị Discord:', errorSummary(error));
    }
  }

  client.on(Events.MessageCreate, onMessage);
  if (discordActionPolicy) client.on(Events.InteractionCreate, onInteraction);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    if (discordActionPolicy) client.off(Events.InteractionCreate, onInteraction);
    return queue.close();
  };
}
