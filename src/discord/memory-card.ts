// The /memory card: a deterministic Components V2 view of the caller's own memories, with pages, per-entry delete and
// clear-all. Nothing here involves the model, and memory text is data: it is escaped for display and never parsed.
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, DiscordAPIError, MessageFlags, PermissionFlagsBits, SectionBuilder, TextDisplayBuilder, escapeMarkdown,
} from 'discord.js';
import type { ButtonInteraction, ChatInputCommandInteraction, InteractionEditReplyOptions } from 'discord.js';
import { errorSummary } from '../logging.js';
import type { MemoryService } from '../memory/memory.js';
import { createUiStateStore } from '../ui/state.js';
import type { UiBinding } from '../ui/state.js';

export const memoryCardPrefix = 'alya:mem:';
const customIdPattern = /^alya:mem:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):(1?[0-9]|2[0-4])$/;
export const memoryPageSize = 5;
const entryChars = 300;
const unavailable = 'Thẻ ký ức này đã hết hạn hoặc đã dùng. Cậu gõ `/memory view` lại nhé.';
const notYours = 'Đây không phải thẻ ký ức của cậu.';
const noAccess = 'Cậu hiện không có quyền dùng thẻ này ở kênh này.';
const cleared = 'Tớ đã xóa ký ức và bản lưu tin nhắn của cậu trong máy chủ này.';
const ephemeral = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } } as const;

type Item = { id: string; memory: string; metadata?: Record<string, unknown> | null };
export type MemoryAction =
  | { op: 'page'; page: number }
  | { op: 'ask-delete'; id: string; page: number }
  | { op: 'delete'; id: string; page: number }
  | { op: 'ask-clear'; page: number }
  | { op: 'clear' };
type View =
  | { kind: 'list'; items: Item[]; page: number; notice?: string }
  | { kind: 'confirm-delete'; item: Item; page: number }
  | { kind: 'confirm-clear'; page: number };

/** Memory text shown as literal data: one line, bounded, with markdown escaped and mentions and links neutralized. */
export function safeMemoryText(text: string): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  const cut = line.length > entryChars ? `${line.slice(0, entryChars - 1).trimEnd()}…` : line;
  return escapeMarkdown(cut).replace(/</gu, '<​').replace(/@(?=everyone|here)/giu, '@​').replace(/\[/gu, '\\[');
}

const pages = (items: readonly Item[]) => Math.max(1, Math.ceil(items.length / memoryPageSize));
const clampPage = (items: readonly Item[], page: number) => Math.min(Math.max(0, page), pages(items) - 1);
const kindLabel = (item: Item) => item.metadata?.kind === 'shared' ? 'Chung' : 'Cá nhân';

/** Lays out a view. Buttons refer to actions by index; their custom_ids are filled in once the state id exists. */
function layout(view: View) {
  const actions: MemoryAction[] = [];
  const button = (label: string, style: ButtonStyle, action: MemoryAction, disabled = false) => {
    actions.push(action);
    const index = actions.length - 1;
    return (id: string) => new ButtonBuilder().setCustomId(`${memoryCardPrefix}${id}:${index}`).setLabel(label).setStyle(style)
      .setDisabled(disabled);
  };
  const build: ((id: string) => TextDisplayBuilder | SectionBuilder | ActionRowBuilder<ButtonBuilder>)[] = [];
  const text = (content: string) => build.push(() => new TextDisplayBuilder().setContent(content));
  const row = (...buttons: ((id: string) => ButtonBuilder)[]) =>
    build.push(id => new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.map(make => make(id))));
  switch (view.kind) {
    case 'list': {
      const { items } = view;
      const page = clampPage(items, view.page);
      const total = pages(items);
      text([`### Ký ức của cậu`, `-# ${items.length} ký ức · trang ${page + 1}/${total}`, view.notice ? `-# ${view.notice}` : '']
        .filter(Boolean).join('\n'));
      items.slice(page * memoryPageSize, (page + 1) * memoryPageSize).forEach((item, offset) => {
        const remove = button('Xóa', ButtonStyle.Secondary, { op: 'ask-delete', id: item.id, page });
        build.push(id => new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder()
            .setContent(`**${page * memoryPageSize + offset + 1}.** ${safeMemoryText(item.memory)}\n-# ${kindLabel(item)}`))
          .setButtonAccessory(remove(id)));
      });
      row(button('‹ Trước', ButtonStyle.Secondary, { op: 'page', page: page - 1 }, page === 0),
        button('Sau ›', ButtonStyle.Secondary, { op: 'page', page: page + 1 }, page >= total - 1),
        button('Xóa tất cả', ButtonStyle.Danger, { op: 'ask-clear', page }));
      break;
    }
    case 'confirm-delete':
      text(`### Xóa ký ức này?\n${safeMemoryText(view.item.memory)}\n-# Không hoàn tác được.`);
      row(button('Hủy', ButtonStyle.Secondary, { op: 'page', page: view.page }),
        button('Xóa ký ức', ButtonStyle.Danger, { op: 'delete', id: view.item.id, page: view.page }));
      break;
    case 'confirm-clear':
      text('### Xóa toàn bộ ký ức?\nTớ sẽ xóa mọi ký ức và bản lưu tin nhắn của cậu trong máy chủ này.\n-# Không hoàn tác được.');
      row(button('Hủy', ButtonStyle.Secondary, { op: 'page', page: view.page }),
        button('Xóa tất cả', ButtonStyle.Danger, { op: 'clear' }));
      break;
  }
  return { actions, components: (id: string) => build.map(make => make(id)) };
}

/** The text /memory view sent before cards, kept as the fallback. */
export function memoryListText(items: readonly Item[]): InteractionEditReplyOptions {
  const content = items.map(item => `- [${kindLabel(item)}] ${item.memory}`).join('\n');
  return {
    allowedMentions: { parse: [] },
    content: !content ? 'Tớ chưa lưu ký ức nào của cậu trong máy chủ này.' : content.length <= 1_950 ? content : 'Ký ức của cậu ở trong tệp đính kèm.',
    files: content.length > 1_950 ? [{ attachment: Buffer.from(content, 'utf8'), name: 'alya-memory.txt' }] : [],
  };
}

export function createMemoryCard(
  memory: MemoryService,
  store = createUiStateStore<MemoryAction>(),
  isAllowed: (guildId: string, channelId: string) => boolean = () => true,
) {
  type Target = Pick<ChatInputCommandInteraction | ButtonInteraction, 'editReply'>;
  async function present(target: Target, binding: UiBinding, view: View) {
    const { actions, components } = layout(view);
    const id = store.create(binding, actions, 'user');
    try {
      const message = await target.editReply({ flags: MessageFlags.IsComponentsV2, components: components(id), allowedMentions: { parse: [] } });
      store.bind(id, message.id);
    } catch (error) {
      store.discard(id);
      throw error;
    }
  }

  return {
    owns: (interaction: ButtonInteraction) => interaction.customId.startsWith(memoryCardPrefix),
    /** Replaces the deferred /memory view reply with the card; falls back to the old text when Discord rejects it. */
    async show(interaction: ChatInputCommandInteraction & { guildId: string }) {
      const binding = { guildId: interaction.guildId, channelId: interaction.channelId, userId: interaction.user.id };
      const items = await memory.list(binding);
      if (!items.length) {
        await interaction.editReply(memoryListText(items));
        return;
      }
      try {
        await present(interaction, binding, { kind: 'list', items, page: 0 });
      } catch (error) {
        if (!(error instanceof DiscordAPIError) || error.status !== 400) throw error;
        console.warn('Discord từ chối thẻ ký ức, gửi dạng văn bản:', errorSummary(error));
        await interaction.editReply(memoryListText(items));
      }
    },
    async handle(interaction: ButtonInteraction): Promise<void> {
      const match = customIdPattern.exec(interaction.customId);
      if (!match || !interaction.inGuild()) {
        await interaction.reply({ ...ephemeral, content: unavailable });
        return;
      }
      // Re-check eligibility at click time, before the card is claimed or any memory is read or deleted.
      const send = interaction.channel?.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
      if (!isAllowed(interaction.guildId, interaction.channelId) ||
        !interaction.memberPermissions?.has([PermissionFlagsBits.ViewChannel, send])) {
        await interaction.reply({ ...ephemeral, content: noAccess });
        return;
      }
      const binding = { guildId: interaction.guildId, channelId: interaction.channelId, userId: interaction.user.id };
      const claim = store.claim(match[1]!, Number(match[2]), { ...binding, messageId: interaction.message.id });
      if (claim.status !== 'ok') {
        await interaction.reply({ ...ephemeral, content: claim.status === 'foreign_user' ? notYours : unavailable });
        return;
      }
      await interaction.deferUpdate();
      // The claim bound this card to its owner: every read and delete below is scoped to the clicking owner only.
      const scope = { guildId: binding.guildId, userId: binding.userId };
      const action = claim.action;
      try {
        switch (action.op) {
          case 'page':
            await present(interaction, binding, { kind: 'list', items: await memory.list(scope), page: action.page });
            break;
          case 'ask-delete': {
            const items = await memory.list(scope);
            const item = items.find(entry => entry.id === action.id);
            await present(interaction, binding, item ? { kind: 'confirm-delete', item, page: action.page }
              : { kind: 'list', items, page: action.page, notice: 'Ký ức này không còn nữa.' });
            break;
          }
          case 'delete': {
            const removed = await memory.remove(scope, action.id);
            const items = await memory.list(scope);
            if (!items.length) {
              await interaction.editReply({ components: [new TextDisplayBuilder().setContent('Tớ đã xóa ký ức đó. Cậu không còn ký ức nào trong máy chủ này.')] });
              break;
            }
            await present(interaction, binding, { kind: 'list', items, page: action.page, notice: removed ? 'Đã xóa 1 ký ức.' : 'Ký ức này không còn nữa.' });
            break;
          }
          case 'ask-clear':
            await present(interaction, binding, { kind: 'confirm-clear', page: action.page });
            break;
          case 'clear':
            await memory.forget(scope);
            await interaction.editReply({ components: [new TextDisplayBuilder().setContent(cleared)] });
            break;
        }
      } catch (error) {
        console.warn('Lỗi thẻ ký ức:', errorSummary(error));
        await interaction.followUp({ ...ephemeral, content: 'Tớ chưa làm xong việc này. Cậu thử lại `/memory view` nhé.' });
      }
    },
  };
}

export type MemoryCard = ReturnType<typeof createMemoryCard>;
