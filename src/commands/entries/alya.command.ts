import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { picosPerUsd } from '../../budget/pricing.js';
import { RECENT_TOOL_RUN_LIMIT } from '../../db/tool-trace.js';
import type { ToolTrace } from '../../db/tool-trace.js';
import { formatMessageTime } from '../../discord/local-time.js';
import { buildChannelGroup, handleChannelCommand } from '../alya-channel.js';
import type { SlashCommand } from '../commands.js';
import { privateReply } from '../private-reply.js';
import { runningVersion } from '../../version.js';

type TraceRow = ReturnType<ToolTrace['recent']>[number];
const legacyStatuses = { ok: 'xong', error: 'lỗi', denied: 'bị từ chối' };

function formatTrace(rows: TraceRow[], hasOlderCalls: boolean): string {
  const turns = new Map<string | TraceRow, TraceRow[]>();
  for (const row of rows) {
    const key = row.turnId ?? row;
    const turn = turns.get(key) ?? [];
    turn.push(row);
    turns.set(key, turn);
  }

  const blocks: string[] = [];
  const omitted = '… Đã lược bớt một số lượt gọi công cụ cũ hơn.';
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
    if (length > 2_000 - omitted.length - 1) return [...blocks, omitted].join('\n');
    blocks.push(block);
  }
  if (hasOlderCalls) blocks.push(omitted);
  return blocks.join('\n');
}

const alya = new SlashCommandBuilder()
  .setName('alya')
  .setDescription('Cấu hình và thống kê của Alya')
  .addSubcommandGroup(buildChannelGroup)
  .addSubcommand((sub) => sub
    .setName('version')
    .setDescription('Xem môi trường, commit và thời gian build đang chạy'))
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
    if (action === 'version' && group === null) {
      const { environment, commit, builtAt } = runningVersion();
      await reply(`**Alya ${environment}**\nCommit: \`${commit ?? 'không rõ'}\`\nBuild: ${builtAt ?? 'không rõ'}`);
      return;
    }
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
        `**Sử dụng AI tháng ${month}**`,
        `Đã tính ${usd(spent)}`,
        `Đang giữ cho các lượt chưa chốt ${usd(reserved)}`,
      ];
      if (limit !== null) lines.push(`Hạn mức ${usd(limit)} · Còn lại ${usd(Math.max(limit - spent - reserved, 0))}`);
      if (unpriced > 0) lines.push(`Chưa rõ chi phí của ${unpriced} lượt gọi.`);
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
      const rows = trace?.recent({ guildId, channelId }, RECENT_TOOL_RUN_LIMIT + 1) ?? [];
      await reply(rows.length
        ? formatTrace(rows.slice(0, RECENT_TOOL_RUN_LIMIT), rows.length > RECENT_TOOL_RUN_LIMIT)
        : 'Kênh này chưa có lượt gọi công cụ gần đây.');
      return;
    }
    await handleChannelCommand(interaction, action, channels, memoryService);
  },
};

export default command;
