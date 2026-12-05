import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, TextDisplayBuilder } from 'discord.js';
import type { ButtonInteraction, Message } from 'discord.js';
import type { ChannelWhitelist } from '../db/channel-whitelist.js';
import type { DiscordActionStore } from '../db/discord-actions.js';
import type { HeartbeatStore } from '../heartbeat/store.js';
import { defineHeartbeatManageTool } from '../tools/heartbeat-manage.js';
import type { HeartbeatChange } from '../tools/heartbeat-manage.js';
import { stateToolError } from '../tools/state-policy.js';
import { actionConfirmationButtons } from './action-interactions.js';
import { approvalCard, approvalOutcome, isComponentsV2, rejectedPayload } from './approval-card.js';

const prefix = 'alya:heartbeat:';
const button = /^alya:heartbeat:(confirm|cancel|view):([a-f0-9-]{36})$/;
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
  return details ? `\`\`\`text\n${details.replace(/```/g, '``​`')}\n\`\`\`` : '';
}

type Payload = { input: unknown; revision?: number; title?: string; body?: string };
const timestamp = (at: number, style: 't' | 'R') => `<t:${Math.floor(at / 1_000)}:${style}>`;

/**
 * The public reply: who may act and until when, with no details. Only the requester can open the proposal, which is shown
 * to them alone.
 */
function stub(requesterId: string, expiresAt?: number, id?: string) {
  const text = [`### Đề xuất đổi lịch`, `-# Chỉ <@${requesterId}> xem và xác nhận được${expiresAt ? ` · hết hạn ${timestamp(expiresAt, 'R')}` : ''}`]
    .join('\n');
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [new TextDisplayBuilder().setContent(text).toJSON(), ...id ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${prefix}view:${id}`).setLabel('Xem đề xuất').setStyle(ButtonStyle.Primary)).toJSON()] : []],
  };
}
const stubText = (requesterId: string, expiresAt?: number) =>
  `**Đề xuất đổi lịch**\nChỉ <@${requesterId}> xem và xác nhận được${expiresAt ? `, trước ${timestamp(expiresAt, 't')}` : ''}.`;
const viewButton = (id: string) => [{ type: 2 as const, style: ButtonStyle.Primary as const, label: 'Xem đề xuất', custom_id: `${prefix}view:${id}` }];

export function createHeartbeatConfirmations(
  actions: DiscordActionStore, store: HeartbeatStore, channels: ChannelWhitelist, isAdmin: (id: string) => boolean,
  now = Date.now,
) {
  const expirations = new Map<string, NodeJS.Timeout>();

  /** Replaces the public stub with a short outcome and no buttons. */
  async function settleStub(card: Pick<Message, 'flags' | 'edit'> | null | undefined, text: string) {
    if (!card) return;
    await card.edit(isComponentsV2(card) ? { ...approvalOutcome(text), allowedMentions } : { content: text, allowedMentions, components: [] })
      .catch(() => undefined);
  }

  async function propose(message: Message<true>, change: HeartbeatChange, canCommit: () => boolean) {
    if (!canCommit()) return stateToolError('denied', notApplied);
    const requesterId = message.author.id;
    let v2 = true;
    let card: Message<true>;
    try {
      card = await message.reply({ ...stub(requesterId), allowedMentions, failIfNotExists: true });
    } catch (error) {
      if (!rejectedPayload(error)) throw error;
      v2 = false;
      card = await message.reply({ content: stubText(requesterId), allowedMentions, failIfNotExists: true });
    }
    if (!canCommit()) return stateToolError('denied', notApplied);
    const proposal = actions.reserveHeartbeat({
      guildId: message.guildId, channelId: message.channelId, actorId: requesterId,
      // Bind to the message the stub replies to, which every click checks. For a pick on a reply card that is the card,
      // not the click that started the turn.
      sourceId: card.reference?.messageId ?? message.id, cardMessageId: card.id,
      messageId: `heartbeat:${change.current?.id ?? message.id}`,
      heartbeatPayload: JSON.stringify({ input: change.input, revision: change.current?.revision,
        title: changeTitle(change), body: changeDetails(change) } satisfies Payload),
    });
    if (proposal.status !== 'proposed') {
      await settleStub(card, notApplied);
      return stateToolError(proposal.status === 'rate_limited' ? 'rate_limited' : 'denied', notApplied);
    }
    const { id, expiresAt } = proposal;
    let published = false;
    try {
      if (!actions.preview(id, null)) return stateToolError('denied', notApplied);
      const row = { type: 1 as const, components: viewButton(id) };
      if (!v2) await card.edit({ content: stubText(requesterId, expiresAt), allowedMentions, components: [row] });
      else {
        try {
          await card.edit({ ...stub(requesterId, expiresAt, id), allowedMentions });
        } catch (error) {
          if (!rejectedPayload(error)) throw error;
          // A V2 message cannot turn back into a text message: show the plain stub and its button inside it, keeping the
          // same message and binding.
          await card.edit({ components: [new TextDisplayBuilder().setContent(stubText(requesterId, expiresAt)).toJSON(), row], allowedMentions });
        }
      }
      published = canCommit();
      if (published) {
        const timer = setTimeout(() => {
          expirations.delete(id);
          if (actions.finish(id, 'pending', 'expired') === 'expired') void settleStub(card, 'Đề xuất đổi lịch đã hết hạn.');
        }, Math.max(0, expiresAt - now()));
        expirations.set(id, timer.unref());
      }
      return published ? { confirmation_required: true as const } : stateToolError('denied', notApplied);
    } finally {
      if (!published) actions.finish(id, 'pending', 'cancelled');
    }
  }

  type Row = NonNullable<ReturnType<DiscordActionStore['getHeartbeat']>>;
  /** The same checks for every click: requester, admin, channel, and the exact proposal message. */
  function eligible(event: ButtonInteraction, row: Row, viaStub: boolean): event is ButtonInteraction<'cached'> {
    if (!event.inCachedGuild() || event.guildId !== row.guildId || event.channelId !== row.channelId ||
      event.user.id !== row.actorId || !isAdmin(event.user.id) || !channels.has(row.guildId, row.channelId)) return false;
    // The stub (or a card made before stubs) is the proposal message itself; the private card was opened from it.
    const onProposal = event.message.id === row.cardMessageId && event.message.reference?.messageId === row.sourceId;
    const fromStub = event.message.flags.has(MessageFlags.Ephemeral) &&
      event.message.interactionMetadata?.interactedMessageId === row.cardMessageId;
    return viaStub ? onProposal : onProposal || fromStub;
  }

  async function view(event: ButtonInteraction, row: Row) {
    // Expiry is enforced by the store when confirming and by the stub timer; opening only needs a pending proposal.
    if (row.status !== 'pending') {
      await event.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
      return;
    }
    const { title = 'Đổi lịch', body } = JSON.parse(row.heartbeatPayload) as Payload;
    const approval = { title, ...body ? { body } : {}, requesterId: row.actorId, expiresAt: row.expiresAt, buttons: { prefix, id: row.id } };
    try {
      const card = approvalCard(approval);
      await event.reply({ ...card, flags: card.flags | MessageFlags.Ephemeral });
    } catch (error) {
      if (!rejectedPayload(error)) throw error;
      await event.reply({ content: [`**${title}**`, body, `Xác nhận trước ${timestamp(row.expiresAt, 't')}.`].filter(Boolean).join('\n'),
        components: actionConfirmationButtons(prefix, row.id), allowedMentions, flags: MessageFlags.Ephemeral });
    }
  }

  async function confirm(event: ButtonInteraction, signal: AbortSignal) {
    const match = button.exec(event.customId);
    const row = match && actions.getHeartbeat(match[2]!);
    if (!match || !row || !eligible(event, row, match[1] === 'view')) {
      await event.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
      return;
    }
    if (match[1] === 'view') return view(event, row);
    await event.deferUpdate();
    let result = 'unavailable';
    if (match[1] === 'cancel') {
      result = actions.finish(row.id, 'pending', 'cancelled');
    } else if (row.status === 'pending') {
      const [member, channel] = await Promise.all([
        event.guild.members.fetch({ user: row.actorId, force: true, cache: false }).catch(() => null),
        event.guild.channels.fetch(row.channelId, { force: true }).catch(() => null),
      ]);
      const { input, revision } = JSON.parse(row.heartbeatPayload) as Payload;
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
    clearTimeout(expirations.get(row.id));
    expirations.delete(row.id);
    const content = result === 'succeeded' ? 'Đã thực hiện thay đổi lịch.' : result === 'cancelled' ? 'Đã hủy thay đổi lịch.'
      : result === 'expired' ? 'Yêu cầu đổi lịch đã hết hạn.' : notApplied;
    // Cards made before this change are text cards and keep the text outcome.
    await event.editReply(isComponentsV2(event.message) ? { ...approvalOutcome(content), allowedMentions }
      : { content, allowedMentions, components: [] });
    // Opened from a stub: the outcome is public there, without the private details.
    if (event.message.id !== row.cardMessageId) {
      const { title = 'Đổi lịch' } = JSON.parse(row.heartbeatPayload) as Payload;
      const publicText = result === 'succeeded' ? `**${title}**: đã thực hiện theo xác nhận của <@${row.actorId}>.`
        : result === 'cancelled' ? 'Đề xuất đổi lịch đã được hủy.' : result === 'expired' ? 'Đề xuất đổi lịch đã hết hạn.' : notApplied;
      await settleStub(await event.channel?.messages.fetch(row.cardMessageId).catch(() => null), publicText);
    }
  }

  return {
    propose,
    handle: (event: ButtonInteraction, signal: AbortSignal) => event.customId.startsWith(prefix) ? confirm(event, signal) : undefined,
  };
}
