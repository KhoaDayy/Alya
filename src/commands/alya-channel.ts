import { ChannelType, MessageFlags, channelMention } from 'discord.js';
import type { SlashCommandSubcommandGroupBuilder } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { MemoryService } from '../memory/memory.js';
import type { CommandInteraction } from './commands.js';
import { privateReply } from './private-reply.js';

const channelTypes = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
] as const;

export const buildChannelGroup = (group: SlashCommandSubcommandGroupBuilder) => group
    .setName('channel')
    .setDescription('Quản lý danh sách kênh được phép')
    .addSubcommand((sub) => sub
      .setName('add')
      .setDescription('Thêm kênh vào danh sách')
      .addChannelOption((option) => option
        .setName('channel')
        .setDescription('Kênh muốn thêm')
        .addChannelTypes(...channelTypes)
        .setRequired(true)))
    .addSubcommand((sub) => sub
      .setName('remove')
      .setDescription('Xóa kênh khỏi danh sách')
      .addChannelOption((option) => option
        .setName('channel')
        .setDescription('Kênh muốn xóa')
        .addChannelTypes(...channelTypes))
      .addStringOption((option) => option
        .setName('id')
        .setDescription('ID của kênh đã xóa hoặc không còn chọn được')
        .setMinLength(17)
        .setMaxLength(20)))
    .addSubcommand((sub) => sub
      .setName('list')
      .setDescription('Xem các kênh được phép'));

export async function handleChannelCommand(
  interaction: CommandInteraction,
  action: string,
  channels: ChannelWhitelist,
  memoryService?: MemoryService,
): Promise<void> {
  const reply = (content: string) => interaction.reply({ ...privateReply, content });
  const guildId = interaction.guildId;
  if (action === 'list') {
    const listed = channels.list(guildId);
    if (listed.length === 0) {
      await reply('Chưa có kênh nào được phép.');
      return;
    }
    const pageSize = 50;
    await reply(listed.slice(0, pageSize).map(channelMention).join('\n'));
    for (let offset = pageSize; offset < listed.length; offset += pageSize) {
      const content = listed.slice(offset, offset + pageSize).map(channelMention).join('\n');
      await interaction.followUp({ ...privateReply, content });
    }
    return;
  }

  if (action === 'add') {
    const channel = interaction.options.getChannel('channel', true, channelTypes);
    const mention = channelMention(channel.id);
    const added = channels.add(guildId, channel.id);
    await reply(added ? `Đã thêm ${mention}.` : `${mention} đã có trong danh sách.`);
    return;
  }
  if (action !== 'remove') return;

  const channel = interaction.options.getChannel('channel', false, channelTypes);
  const id = interaction.options.getString('id');
  const channelId = channel?.id ?? id;
  if (!channelId || (channel && id) || !/^[1-9]\d{16,19}$/.test(channelId)) {
    await reply('Hãy chọn một kênh hoặc nhập ID của kênh đó.');
    return;
  }
  const mention = channelMention(channelId);
  const removed = channels.remove(guildId, channelId);
  if (removed && memoryService) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await memoryService.clearChannel({ guildId, channelId });
      await interaction.editReply({ content: `Đã xóa ${mention} khỏi danh sách.`, allowedMentions: privateReply.allowedMentions });
    } catch {
      await interaction.editReply({ content: `Đã gỡ ${mention}. Tớ chưa dọn xong dữ liệu của kênh.`, allowedMentions: privateReply.allowedMentions });
    }
    return;
  }
  await reply(removed ? `Đã xóa ${mention} khỏi danh sách.` : `${mention} chưa có trong danh sách.`);
}
