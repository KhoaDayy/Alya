import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { SlashCommand } from '../commands.js';
import { privateReply } from '../private-reply.js';

const memory = new SlashCommandBuilder()
  .setName('memory')
  .setDescription('Quản lý bộ nhớ cá nhân của Alya')
  .addSubcommand((sub) => sub.setName('view').setDescription('Xem ký ức của cậu'))
  .addSubcommand((sub) => sub.setName('forget').setDescription('Xóa ký ức của cậu'))
  .addSubcommand((sub) => sub.setName('off').setDescription('Tắt bộ nhớ của cậu'))
  .addSubcommand((sub) => sub.setName('on').setDescription('Bật bộ nhớ của cậu'));

const command: SlashCommand = {
  definition: memory.toJSON(),
  async execute(interaction, { memoryService }) {
    const reply = (content: string) => interaction.reply({ ...privateReply, content });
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
  },
};

export default command;
