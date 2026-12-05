// Sends interactive reply cards and turns a pick into the user's next chat turn. A pick never runs a tool or an action by
// itself: it re-enters the normal chat pipeline, so input screening, tool permissions and approvals all still apply.
import { Collection, DiscordAPIError, MessageFlags, MessageType, PermissionFlagsBits } from 'discord.js';
import type { ButtonInteraction, Message, MessageReplyOptions } from 'discord.js';
import { errorSummary } from '../logging.js';
import { parseUiCustomId, renderChosen, renderUiReply, uiCustomIdPrefix } from '../ui/render.js';
import { choicesOf } from '../ui/schema.js';
import type { UiMessage } from '../ui/schema.js';
import type { UiBinding, UiStateStore, UiTrust } from '../ui/state.js';
import { buildDiscordReply } from './reply-presentation.js';

const unavailable = 'Lựa chọn này không còn dùng được. Cậu trả lời bằng tin nhắn nhé.';
const notYours = 'Chỉ người vừa hỏi mới chọn được phương án này.';
const busy = 'Tớ đang bận một chút, cậu thử lại sau vài giây nhé.';
const ephemeral = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } } as const;
/** Permissions needed to take part in the conversation where the card is: threads use their own send permission. */
const postPermissions = (channel: { isThread(): boolean }) => [PermissionFlagsBits.ViewChannel,
  channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages];

/**
 * Sends `ui` as a card with buttons backed by `store`. If Discord rejects the card, the same reply is sent as `fallback`
 * text so the user still gets an answer they can reply to.
 */
export async function sendUiCard(
  store: UiStateStore,
  ui: UiMessage,
  binding: UiBinding,
  trust: UiTrust,
  fallback: string,
  deliver: (body: MessageReplyOptions) => Promise<Message>,
): Promise<Message> {
  const choices = choicesOf(ui);
  const id = choices && store.create(binding, choices.options.map(text => ({ kind: 'reply' as const, text })), trust);
  try {
    const card = await deliver(renderUiReply(ui, id));
    if (id && card?.id) store.bind(id, card.id);
    else if (id) store.discard(id);
    return card;
  } catch (error) {
    if (id) store.discard(id);
    // 400 means Discord refused the payload itself; other failures, such as a deleted source message, stay errors.
    if (!(error instanceof DiscordAPIError) || error.status !== 400) throw error;
    console.warn('Discord từ chối thẻ lựa chọn, gửi dạng văn bản:', errorSummary(error));
    return deliver(buildDiscordReply(fallback));
  }
}

/** A turn started from a pick; see ChatTurnRequest.picked. */
export type PickedTurn = { readonly untrusted: boolean };
/**
 * Sends a composed card. Its follow-ups, if any, get server-side state like any other card; a card Discord refuses is sent
 * as the reply's plain text instead.
 */
export async function sendComposedCard(
  store: UiStateStore,
  render: (stateId?: string) => MessageReplyOptions,
  labels: readonly string[],
  binding: UiBinding,
  trust: UiTrust,
  fallback: string,
  deliver: (body: MessageReplyOptions) => Promise<Message>,
): Promise<Message> {
  const id = labels.length ? store.create(binding, labels.map(text => ({ kind: 'reply' as const, text })), trust) : undefined;
  try {
    const card = await deliver(render(id));
    if (id && card?.id) store.bind(id, card.id);
    else if (id) store.discard(id);
    return card;
  } catch (error) {
    if (id) store.discard(id);
    if (!(error instanceof DiscordAPIError) || error.status !== 400) throw error;
    console.warn('Discord từ chối thẻ tự soạn, gửi dạng văn bản:', errorSummary(error));
    return deliver(buildDiscordReply(fallback));
  }
}

type Respond = (
  message: Message<true>, alyaId: string, parent: Message<true>, channelAllowed: () => boolean, request: { picked: PickedTurn },
) => Promise<void>;
type Submit = (turn: { userId: string; channelId: string; messageId: string; replyToAlyaId: string }, task: () => Promise<void>) => boolean;

export function createUiInteractions({ store, respond, submit, isAllowed, onError }: {
  store: UiStateStore;
  respond: Respond;
  submit: Submit;
  isAllowed: (guildId: string, channelId: string) => boolean;
  onError?: (scope: { guildId: string; channelId: string }) => void;
}) {
  async function pick(interaction: ButtonInteraction, alyaId: string): Promise<void> {
    const parsed = parseUiCustomId(interaction.customId);
    const card = interaction.message;
    // Re-check at click time: the channel may have been disabled, or the user may have lost access, since the card was sent.
    if (!parsed || !interaction.inGuild() || !card.inGuild() || card.author.id !== alyaId ||
      !isAllowed(interaction.guildId, interaction.channelId) ||
      !interaction.memberPermissions?.has(postPermissions(card.channel))) {
      await interaction.reply({ ...ephemeral, content: unavailable });
      return;
    }
    const { guildId, channelId } = interaction;
    const channelAllowed = () => isAllowed(guildId, channelId);
    const claim = store.claim(parsed.stateId, parsed.index, {
      guildId, channelId, userId: interaction.user.id, messageId: card.id,
    });
    if (claim.status !== 'ok') {
      await interaction.reply({ ...ephemeral, content: claim.status === 'foreign_user' ? notYours : unavailable });
      return;
    }
    let acknowledge!: (done: boolean) => void;
    const acknowledged = new Promise<boolean>(resolve => { acknowledge = resolve; });
    const accepted = submit({ userId: interaction.user.id, channelId, messageId: card.id, replyToAlyaId: card.id }, async () => {
      if (!await acknowledged) return;
      try {
        // The turn may have waited in the queue: re-check access with fresh member data right before it runs.
        const member = await card.guild.members.fetch({ user: interaction.user.id, force: true }).catch(() => null);
        if (!member || !channelAllowed() || !card.channel.permissionsFor(member)?.has(postPermissions(card.channel))) return;
        // The pick becomes the user's message at click time, in reply to the card: history and the current time come from
        // the click, and the answer threads under the card. It keeps the card's trust, so a label built from web or
        // hub-skill content never turns into a trusted request, and it carries no approval or remember rights.
        const trigger: Message<true> = Object.create(card, {
          id: { value: interaction.id },
          createdTimestamp: { value: interaction.createdTimestamp },
          author: { value: interaction.user }, member: { value: member }, content: { value: claim.action.text },
          type: { value: MessageType.Reply },
          reference: { value: { messageId: card.id, channelId: card.channelId, guildId: card.guildId } },
          attachments: { value: new Collection() },
          reply: { value: card.reply.bind(card) },
        });
        await respond(trigger, alyaId, card, channelAllowed, { picked: { untrusted: claim.trust === 'untrusted' } });
      } catch (error) {
        onError?.({ guildId, channelId });
        throw error;
      }
    });
    if (!accepted) {
      store.release(parsed.stateId);
      await interaction.reply({ ...ephemeral, content: busy });
      return;
    }
    try {
      // Acknowledge within Discord's 3 s window, and record the pick on the card so the channel history shows it.
      await interaction.update({ ...renderChosen(card.components, claim.action.text), allowedMentions: { parse: [] } });
      acknowledge(true);
    } catch (error) {
      acknowledge(false);
      throw error;
    }
  }

  return {
    owns: (interaction: ButtonInteraction) => interaction.customId.startsWith(uiCustomIdPrefix),
    async handle(interaction: ButtonInteraction, alyaId: string): Promise<void> {
      try {
        await pick(interaction, alyaId);
      } catch (error) {
        if (interaction.inGuild() && interaction.channelId) onError?.({ guildId: interaction.guildId, channelId: interaction.channelId });
        console.error('Lỗi xử lý lựa chọn trong thẻ Alya:', errorSummary(error));
      }
    },
  };
}
