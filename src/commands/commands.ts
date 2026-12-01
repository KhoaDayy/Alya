import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  channelMention,
} from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import type { UsageLedger } from '../budget/ledger.js';
import type { MemoryService } from '../memory/memory.js';
import { picosPerUsd } from '../budget/pricing.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { ToolTrace } from '../db/tool-trace.js';
import { formatMessageTime } from '../discord/local-time.js';

const channelTypes = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
] as const;

const alya = new SlashCommandBuilder()
  .setName('alya')
  .setDescription('Cấu hình và thống kê của Alya')
  .addSubcommandGroup((group) => group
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
      .setDescription('Xem các kênh được phép')))
  .addSubcommand((sub) => sub
    .setName('usage')
    .setDescription('Xem chi phí của Alya'))
  .addSubcommand((sub) => sub
    .setName('trace')
    .setDescription('Xem riêng nhật ký công cụ của kênh này'));

const memory = new SlashCommandBuilder()
  .setName('memory')
  .setDescription('Quản lý bộ nhớ cá nhân của Alya')
  .addSubcommand((sub) => sub.setName('view').setDescription('Xem ký ức của cậu'))
  .addSubcommand((sub) => sub.setName('forget').setDescription('Xóa ký ức của cậu'))
  .addSubcommand((sub) => sub.setName('off').setDescription('Tắt bộ nhớ của cậu'))
  .addSubcommand((sub) => sub.setName('on').setDescription('Bật bộ nhớ của cậu'));

export const commandDefinitions = [alya.toJSON(), memory.toJSON()];

const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } } as const;

export async function handleCommand(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  channels: ChannelWhitelist,
  ledger: UsageLedger,
  memoryService?: MemoryService,
  trace?: ToolTrace,
): Promise<void> {
  const reply = (content: string) => interaction.reply({ ...privateReply, content });

  if (interaction.commandName === 'memory') {
    if (!memoryService) {
      await reply('Bộ nhớ đang chưa hoạt động.');
      return;
    }
    const scope = { guildId: interaction.guildId, userId: interaction.user.id };
    switch (interaction.options.getSubcommand()) {
      case 'view': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          const memories = await memoryService.list(scope);
          const lines = memories.map(item => {
            const kind = item.metadata?.kind === 'shared' ? 'Chung' : 'Cá nhân';
            return `- [${kind}] ${item.memory}`;
          });
          const content = lines.join('\n');
          await interaction.editReply({
            allowedMentions: privateReply.allowedMentions,
            content: !content ? 'Tớ chưa lưu ký ức nào của cậu trong máy chủ này.' : content.length <= 1_950 ? content : 'Ký ức của cậu ở trong tệp đính kèm.',
            files: content.length > 1_950 ? [{ attachment: Buffer.from(content, 'utf8'), name: 'alya-memory.txt' }] : [],
          });
        } catch {
          await interaction.editReply('Tớ chưa đọc được ký ức lúc này.');
        }
        break;
      }
      case 'forget':
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          await memoryService.forget(scope);
          await interaction.editReply('Tớ đã xóa ký ức và bản lưu tin nhắn của cậu trong máy chủ này.');
        } catch {
          await interaction.editReply('Tớ chưa xóa xong dữ liệu. Cậu thử lại `/memory forget` nhé.');
        }
        break;
      case 'off':
        memoryService.archive.setEnabled(scope, false);
        await reply('Tớ đã tắt ghi nhớ và lưu tin mới của cậu trong máy chủ này. Dùng `/memory forget` để xóa dữ liệu đã lưu.');
        break;
      case 'on':
        memoryService.archive.setEnabled(scope, true);
        await reply('Tớ đã bật lại ghi nhớ và lưu tin của cậu trong các kênh được phép.');
        break;
    }
    return;
  }
  if (interaction.commandName !== 'alya') return;

  const action = interaction.options.getSubcommand();
  const group = interaction.options.getSubcommandGroup(false);
  const showUsage = action === 'usage' && group === null;
  const showTrace = action === 'trace' && group === null;
  if (group !== 'channel' && !showUsage && !showTrace) return;
  if (!interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)) {
    await reply('Cậu cần quyền Quản lý máy chủ để dùng lệnh này.');
    return;
  }

  if (showUsage) {
    const { month, spent, reserved, limit, unpriced } = ledger.summary();
    const usd = (picos: number) => `${(picos / picosPerUsd).toFixed(6)} USD`;
    const lines = [
      `**Ngân sách chung tháng ${month}** · ${usd(limit)}`,
      `Đã tính ${usd(spent)}`,
      `Đang giữ cho các lượt chưa chốt ${usd(reserved)}`,
      `Còn lại ${usd(Math.max(limit - spent - reserved, 0))}`,
    ];
    if (unpriced > 0) lines.push('Chat đã tạm dừng trong tháng vì không xác minh được giới hạn chi phí từ 9router.');
    await reply(lines.join('\n'));
    return;
  }

  const guildId = interaction.guildId;
  if (showTrace) {
    const channelId = interaction.channelId;
    if (!channels.has(guildId, channelId) || !interaction.memberPermissions.has(PermissionFlagsBits.ViewChannel)) {
      await reply('Hãy mở lệnh trong một kênh Alya được phép hoạt động mà cậu có quyền xem.');
      return;
    }
    const rows = trace?.recent({ guildId, channelId }) ?? [];
    const statuses = { ok: 'xong', error: 'lỗi', denied: 'bị từ chối' };
    const lines = rows.map(row => `- ${formatMessageTime(row.occurredAt)} · \`${row.tool}\` · ${statuses[row.outcome]} · ${row.durationMs} ms`);
    await reply(lines.length ? lines.join('\n') : 'Kênh này chưa có lượt gọi công cụ gần đây.');
    return;
  }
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
