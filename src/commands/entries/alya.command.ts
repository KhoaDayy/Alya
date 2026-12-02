import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { picosPerUsd } from '../../budget/pricing.js';
import { formatMessageTime } from '../../discord/local-time.js';
import { buildChannelGroup, handleChannelCommand } from '../alya-channel.js';
import type { SlashCommand } from '../commands.js';
import { privateReply } from '../private-reply.js';

const alya = new SlashCommandBuilder()
  .setName('alya')
  .setDescription('Cấu hình và thống kê của Alya')
  .addSubcommandGroup(buildChannelGroup)
  .addSubcommand((sub) => sub
    .setName('usage')
    .setDescription('Xem chi phí của Alya'))
  .addSubcommand((sub) => sub
    .setName('trace')
    .setDescription('Xem riêng nhật ký công cụ của kênh này'));

const command: SlashCommand = {
  definition: alya.toJSON(),
  async execute(interaction, { channels, ledger, memoryService, trace }) {
    const reply = (content: string) => interaction.reply({ ...privateReply, content });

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
    await handleChannelCommand(interaction, action, channels, memoryService);
  },
};

export default command;
