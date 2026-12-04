import { Events, MessageType } from 'discord.js';
import type { ChatInputCommandInteraction, Client, Interaction, Message } from 'discord.js';
import { privateReply } from '../commands/private-reply.js';
import type { DiscordActionRule } from '../config.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import { errorSummary } from '../logging.js';
import { createDiscordActionPolicy, createDiscordActionReader } from './action-policy.js';
import { createChatQueue } from './chat-queue.js';
import { createChatResponder } from './chat-response.js';
import type { ChatResponseOptions } from './chat-response.js';
import { memberInfoCommand, replyWithSelectedMemberInfo } from './member-info-interaction.js';
import { fetchParent } from './reply-context.js';
import { answerSkillAutocomplete, skillChoices, skillCommand } from './skill-command.js';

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
  /** Tools this deployment can offer, used to apply metadata.hermes conditions to /skill choices. */
  const configuredTool = (name: string): boolean => {
    switch (name) {
      case 'web_search': return Boolean(options.routerTools?.canSearch);
      case 'web_extract': return Boolean(options.routerTools?.canFetch);
      case 'image_generate': return Boolean(options.routerTools?.canGenerate);
      case 'inspect_message_images': return options.router.visionEnabled;
      case 'remember': case 'search_history': case 'recent_history': return Boolean(options.memory);
      case 'heartbeat_manage': return Boolean(options.heartbeat);
      case 'discord_get_server_info': case 'discord_get_member_info': return Boolean(discordActionPolicy);
      case 'search_recent_messages': case 'clarify': case 'get_calendar_date': case 'weather_forecast':
      case 'skills_list': case 'skill_view': return true;
      default: return false;
    }
  };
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

  /** /skill loads a named skill like Hermes' /skill-name command, with the rest of the input as the instruction. */
  async function onSkillCommand(interaction: ChatInputCommandInteraction, alyaId: string): Promise<void> {
    if (!interaction.inGuild()) return;
    const { guildId, channelId } = interaction;
    const channelAllowed = () => allowedGuildIds.has(guildId) && channels.has(guildId, channelId);
    if (!channelAllowed()) {
      await interaction.reply({ ...privateReply, content: 'Kênh này chưa bật Alya.' });
      return;
    }
    const name = interaction.options.getString('name', true);
    const request = interaction.options.getString('request')?.trim() ?? '';
    if (!skillChoices(options.skills, name, { toolAvailable: configuredTool }).some(choice => choice.value === name)) {
      await interaction.reply({ ...privateReply, content: 'Tớ không tìm thấy skill này. Chọn một tên trong danh sách gợi ý nhé.' });
      return;
    }
    await interaction.deferReply();
    const accepted = queue.submit({ userId: interaction.user.id, channelId, messageId: interaction.id }, async () => {
      try {
        const echo = await interaction.editReply({
          content: `/skill **${name}**${request ? `
${request}` : ''}`, allowedMentions: { parse: [] },
        });
        if (!echo.inGuild() || !channelAllowed()) return;
        const member = await echo.guild.members.fetch(interaction.user.id).catch(() => null);
        if (!member) return;
        // Answer the echo as if the user had sent the request, so the turn keeps the user's identity and permissions.
        const trigger: Message<true> = Object.create(echo, {
          author: { value: interaction.user }, member: { value: member }, content: { value: request },
        });
        await respond(trigger, alyaId, undefined, channelAllowed, { skills: [name] });
      } catch (error) {
        onError?.({ guildId, channelId });
        throw error;
      }
    });
    if (!accepted) await interaction.editReply('Tớ đang bận một chút, cậu thử lại sau vài giây nhé.');
  }

  async function onInteraction(interaction: Interaction): Promise<void> {
    const alyaId = client.user?.id;
    if (alyaId && interaction.inGuild() && allowedGuildIds.has(interaction.guildId)) {
      try {
        if (interaction.isAutocomplete() && interaction.commandName === skillCommand.name) {
          await answerSkillAutocomplete(interaction, options.skills, { toolAvailable: configuredTool });
          return;
        }
        if (interaction.isChatInputCommand() && interaction.commandName === skillCommand.name) {
          await onSkillCommand(interaction, alyaId);
          return;
        }
      } catch (error) {
        if (interaction.channelId) onError?.({ guildId: interaction.guildId, channelId: interaction.channelId });
        console.error('Lỗi lệnh /skill:', errorSummary(error));
        return;
      }
    }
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
  client.on(Events.InteractionCreate, onInteraction);
  return () => {
    client.off(Events.MessageCreate, onMessage);
    client.off(Events.InteractionCreate, onInteraction);
    return queue.close();
  };
}
