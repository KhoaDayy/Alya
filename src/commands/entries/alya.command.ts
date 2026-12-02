import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { picosPerUsd } from '../../budget/pricing.js';
import type { ToolTrace } from '../../db/tool-trace.js';
import { formatMessageTime } from '../../discord/local-time.js';
import { buildChannelGroup, handleChannelCommand } from '../alya-channel.js';
import type { SlashCommand } from '../commands.js';
import { privateReply } from '../private-reply.js';

type TraceRow = ReturnType<ToolTrace['recent']>[number];
const legacyStatuses = { ok: 'xong', error: 'lỗi', denied: 'bị từ chối' };

function formatTrace(rows: TraceRow[]): string {
  const turns = new Map<string | TraceRow, TraceRow[]>();
  for (const row of rows) {
    const key = row.turnId ?? row;
    const turn = turns.get(key) ?? [];
    turn.push(row);
    turns.set(key, turn);
  }

  const blocks: string[] = [];
  const omitted = '\n… Còn các bước cũ hơn.';
  let length = 0;
  for (const turn of turns.values()) {
    const first = turn[0]!;
    const time = formatMessageTime(first.occurredAt);
    const block = first.turnId === null
      ? `- ${time} · \`${first.tool}\` · ${legacyStatuses[first.outcome]} · ${first.durationMs} ms`
      : [
        `**Lượt \`${first.turnId}\`** · ${time}`,
        ...turn.sort((a, b) => a.callIndex! - b.callIndex!).map(row => {
          const status = `${row.outcome === 'ok' ? '' : 'lỗi '}\`${row.resultCode}\``;
          const duration = `${row.durationMs} ms${row.truncated ? ' · đã rút gọn' : ''}`;
          return `- Bước ${row.callIndex} · \`${row.tool}\` · ${status} · ${row.attempts} lần thử · ${duration}`;
        }),
      ].join('\n');
    length += block.length + Number(blocks.length > 0);
    if (length > 2_000 - omitted.length) return blocks.join('\n') + omitted;
    blocks.push(block);
  }
  return blocks.join('\n');
}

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
      await reply(rows.length ? formatTrace(rows) : 'Kênh này chưa có lượt gọi công cụ gần đây.');
      return;
    }
    await handleChannelCommand(interaction, action, channels, memoryService);
  },
};

export default command;
