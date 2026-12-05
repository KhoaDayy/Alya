import { MessageFlags } from 'discord.js';
import type { ButtonInteraction, Message } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { DiscordActionStore } from '../db/discord-actions.js';
import type { HeartbeatStore } from '../heartbeat/store.js';
import { defineHeartbeatManageTool } from '../tools/heartbeat-manage.js';
import type { HeartbeatChange } from '../tools/heartbeat-manage.js';
import { stateToolError } from '../tools/state-policy.js';
import { actionConfirmationButtons } from './action-interactions.js';
import { approvalCard, approvalOutcome, approvalTextCard, isComponentsV2, rejectedPayload } from './approval-card.js';

const prefix = 'alya:heartbeat:';
const button = /^alya:heartbeat:(confirm|cancel):([a-f0-9-]{36})$/;
const unavailable = 'Yêu cầu đổi lịch này không còn khả dụng cho bạn.';
const notApplied = 'Chưa thay đổi lịch. Hãy kiểm tra quyền và trạng thái lịch rồi thử lại.';
const allowedMentions = { parse: [] as [], repliedUser: false };
const labels = {
  create: 'Tạo lịch', list: 'Xem lịch', update: 'Sửa lịch', pause: 'Tạm dừng lịch',
  resume: 'Tiếp tục lịch', delete: 'Xóa lịch', run_now: 'Chạy lịch ngay',
};

const changeTitle = ({ input, current }: HeartbeatChange) => `${labels[input.action]}${current ? ` #${current.id}` : ''}`;

/** The schedule details as a fenced block: the instruction can come from untrusted input and is shown only as data. */
function changeDetails({ input, current }: HeartbeatChange) {
  const editingSchedule = input.action === 'create' || input.action === 'update';
  const instruction = editingSchedule ? input.instruction : current?.instruction;
  const details = [
    editingSchedule && input.run_at && `Một lần: ${input.run_at} (mặc định UTC+7)`,
    editingSchedule && input.interval_minutes && `Lặp mỗi ${input.interval_minutes} phút`,
    editingSchedule && input.cron && `Cron: ${input.cron}`,
    editingSchedule && (input.toolset || input.action === 'create') && `Nhóm công cụ: ${input.toolset ?? 'default'}`,
    instruction && `Nội dung: ${instruction}`,
  ].filter(Boolean).join('\n');
  return details ? `\`\`\`text\n${details.replace(/```/g, '``\u200b`')}\n\`\`\`` : '';
}

const changePreview = (change: HeartbeatChange) => [`**${changeTitle(change)}**`, changeDetails(change)].filter(Boolean).join('\n');

export function createHeartbeatConfirmations(
  actions: DiscordActionStore, store: HeartbeatStore, channels: ChannelWhitelist, isAdmin: (id: string) => boolean,
) {
  async function propose(message: Message<true>, change: HeartbeatChange, canCommit: () => boolean) {
    if (!canCommit()) return stateToolError('denied', notApplied);
    const content = changePreview(change);
    const approval = { title: changeTitle(change), body: changeDetails(change), requesterId: message.author.id };
    // The shared approval card, or the text card when Discord refuses it.
    let v2 = true;
    let card: Message<true>;
    try {
      card = await message.reply({ ...approvalCard(approval), allowedMentions, failIfNotExists: true });
    } catch (error) {
      if (!rejectedPayload(error)) throw error;
      v2 = false;
      card = await message.reply({ content, allowedMentions, failIfNotExists: true });
    }
    if (!canCommit()) return stateToolError('denied', notApplied);
    const proposal = actions.reserveHeartbeat({
      guildId: message.guildId, channelId: message.channelId, actorId: message.author.id,
      // Bind to the message the card replies to, which confirm() checks. For a pick on a reply card that is the card,
      // not the click that started the turn.
      sourceId: card.reference?.messageId ?? message.id, cardMessageId: card.id,
      messageId: `heartbeat:${change.current?.id ?? message.id}`,
      heartbeatPayload: JSON.stringify({ input: change.input, revision: change.current?.revision }),
    });
    if (proposal.status !== 'proposed') {
      await card.edit(v2 ? { ...approvalOutcome(notApplied), allowedMentions } : { content: notApplied, allowedMentions });
      return stateToolError(proposal.status === 'rate_limited' ? 'rate_limited' : 'denied', notApplied);
    }
    const { id, expiresAt } = proposal;
    let published = false;
    try {
      if (!actions.preview(id, null)) return stateToolError('denied', notApplied);
      const textCard = `${content}\nXác nhận trước <t:${Math.floor(expiresAt / 1_000)}:t>.`;
      const buttons = actionConfirmationButtons(prefix, id);
      if (!v2) await card.edit({ content: textCard, allowedMentions, components: buttons });
      else {
        try {
          await card.edit({ ...approvalCard({ ...approval, expiresAt, buttons: { prefix, id } }), allowedMentions });
        } catch (error) {
          if (!rejectedPayload(error)) throw error;
          // A V2 message cannot turn back into a text message, so the text card is shown inside it: the same message
          // and the same binding, with the same buttons.
          await card.edit({ ...approvalTextCard(textCard, buttons), allowedMentions });
        }
      }
      published = canCommit();
      return published ? { confirmation_required: true as const } : stateToolError('denied', notApplied);
    } finally {
      if (!published) actions.finish(id, 'pending', 'cancelled');
    }
  }

  async function confirm(event: ButtonInteraction, signal: AbortSignal) {
    const match = button.exec(event.customId);
    const row = match && actions.getHeartbeat(match[2]!);
    if (!match || !row || !event.inCachedGuild() || event.guildId !== row.guildId || event.channelId !== row.channelId ||
        event.user.id !== row.actorId || !isAdmin(event.user.id) || event.message.id !== row.cardMessageId ||
        event.message.reference?.messageId !== row.sourceId || !channels.has(row.guildId, row.channelId)) {
      await event.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
      return;
    }
    await event.deferUpdate();
    let result = 'unavailable';
    if (match[1] === 'cancel') {
      result = actions.finish(row.id, 'pending', 'cancelled');
    } else if (row.status === 'pending') {
      const [member, channel] = await Promise.all([
        event.guild.members.fetch({ user: row.actorId, force: true, cache: false }).catch(() => null),
        event.guild.channels.fetch(row.channelId, { force: true }).catch(() => null),
      ]);
      const { input, revision } = JSON.parse(row.heartbeatPayload) as { input: unknown; revision?: number };
      const allowed = () => !signal.aborted && isAdmin(event.user.id) && channels.has(row.guildId, row.channelId);
      const tool = member && channel?.isSendable() && allowed() ? defineHeartbeatManageTool(store, channels, isAdmin, {
        id: row.sourceId, guildId: row.guildId, channelId: row.channelId, guild: event.guild,
        author: event.user, member, channel,
      }, ({ input, current }, apply, canCommit) => {
        if (!allowed() || !canCommit() || current?.revision !== revision) return stateToolError('denied', notApplied);
        result = actions.confirmHeartbeat(row.id, event.id, () => !('error' in apply()));
        return result === 'succeeded' ? { action: input.action } : stateToolError('denied', notApplied);
      }) : undefined;
      const command = tool?.prepare(JSON.stringify(input));
      if (command?.status === 'ok') await command.run();
      if (result === 'unavailable') result = actions.finish(row.id, 'pending', 'denied');
    } else if (row.status === 'expired') {
      result = 'expired';
    }
    if (result === 'unavailable') {
      await event.followUp({ content: unavailable, flags: MessageFlags.Ephemeral });
      return;
    }
    const content = result === 'succeeded' ? 'Đã thực hiện thay đổi lịch.' : result === 'cancelled' ? 'Đã hủy thay đổi lịch.'
      : result === 'expired' ? 'Yêu cầu đổi lịch đã hết hạn.' : notApplied;
    // Cards made before this change are text cards and keep the text outcome.
    await event.editReply(isComponentsV2(event.message) ? { ...approvalOutcome(content), allowedMentions }
      : { content, allowedMentions, components: [] });
  }

  return {
    propose,
    handle: (event: ButtonInteraction, signal: AbortSignal) => event.customId.startsWith(prefix) ? confirm(event, signal) : undefined,
  };
}
