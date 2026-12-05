// The shared approval card: what will happen, who asked, when it expires, and Xác nhận / Hủy. Rendering only; who may
// confirm, binding, expiry and audit stay with each flow's DiscordActionStore row and handler.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, DiscordAPIError, MessageFlags, TextDisplayBuilder } from 'discord.js';
import type { Message } from 'discord.js';
import type { actionConfirmationButtons } from './action-interactions.js';

export type Approval = {
  /** App-written title, e.g. "Ghim tin nhắn" or "Tạo lịch #3". */
  title: string;
  /** App-written details. Untrusted text inside must already be fenced or escaped by the caller. */
  body?: string;
  requesterId: string;
  expiresAt?: number;
  /** Custom ID prefix and proposal ID; the handlers parse `${prefix}confirm:${id}` / `${prefix}cancel:${id}`. */
  buttons?: { prefix: string; id: string };
};

export function approvalCard({ title, body, requesterId, expiresAt, buttons }: Approval) {
  const meta = [`Yêu cầu bởi <@${requesterId}>`, expiresAt ? `hết hạn <t:${Math.floor(expiresAt / 1_000)}:R>` : 'đang chuẩn bị xác nhận…'];
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: { parse: [] },
    components: [
      new TextDisplayBuilder().setContent([`### ${title}`, body].filter(Boolean).join('\n')).toJSON(),
      new TextDisplayBuilder().setContent(`-# ${meta.join(' · ')}`).toJSON(),
      ...buttons ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`${buttons.prefix}confirm:${buttons.id}`).setLabel('Xác nhận').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`${buttons.prefix}cancel:${buttons.id}`).setLabel('Hủy').setStyle(ButtonStyle.Secondary),
      ).toJSON()] : [],
    ],
  };
}

export const isComponentsV2 = (message: Pick<Message, 'flags'> | undefined) => Boolean(message?.flags?.has(MessageFlags.IsComponentsV2));

/** The final state of a V2 card. It cannot drop its flag, so the outcome is a text display; text cards keep their own edit. */
export const approvalOutcome = (text: string) =>
  ({ components: [new TextDisplayBuilder().setContent(text).toJSON()], allowedMentions: { parse: [] } });

/** The plain text card inside an existing V2 message: one text display and the original button rows. */
export const approvalTextCard = (text: string, rows: ReturnType<typeof actionConfirmationButtons>) =>
  ({ components: [new TextDisplayBuilder().setContent(text).toJSON(), ...rows], allowedMentions: { parse: [] } });

/** True when Discord refused the payload itself, so the caller should send the text card instead. */
export const rejectedPayload = (error: unknown) => error instanceof DiscordAPIError && error.status === 400;
