// Renders semantic UI as Discord Components V2. Layout is fixed and minimal on purpose: text, then one row of neutral
// buttons. No containers, colors or emoji, so cards look like ordinary Alya messages.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  TextDisplayBuilder,
  escapeMarkdown,
} from 'discord.js';
import type { MessageReplyOptions, TopLevelComponent } from 'discord.js';
import { numberedOptions } from './schema.js';
import type { UiMessage } from './schema.js';

export const uiCustomIdPrefix = 'alya:ui:';
// The index addresses one of at most 25 buttons in a message.
const customIdPattern = /^alya:ui:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):(1?[0-9]|2[0-4])$/;

export const uiCustomId = (stateId: string, index: number) => `${uiCustomIdPrefix}${stateId}:${index}`;

/** Parses a custom_id produced by uiCustomId. Anything else, including forged or malformed ids, returns undefined. */
export function parseUiCustomId(customId: string): { stateId: string; index: number } | undefined {
  const match = customIdPattern.exec(customId);
  return match ? { stateId: match[1]!, index: Number(match[2]) } : undefined;
}

/** Plain-text form of the same UI, for when the card cannot be shown. */
export function renderUiText(ui: UiMessage): string {
  return ui.blocks.map(block => block.kind === 'text' ? block.text : numberedOptions(block.options)).join('\n\n');
}

/** Components V2 reply for a validated UI. `stateId` names the server-side state that gives the buttons meaning. */
export function renderUiReply(ui: UiMessage, stateId: string): MessageReplyOptions {
  const components = ui.blocks.map(block => block.kind === 'text'
    ? new TextDisplayBuilder().setContent(block.text)
    : new ActionRowBuilder<ButtonBuilder>().addComponents(block.options.map((option, index) =>
      new ButtonBuilder().setCustomId(uiCustomId(stateId, index)).setLabel(option).setStyle(ButtonStyle.Secondary))));
  return { flags: MessageFlags.IsComponentsV2, components };
}

/**
 * The card after a pick: the same text, the buttons removed, and a quiet line recording the choice. Sent with
 * interaction.update(), which keeps the message's Components V2 flag, so the payload does not repeat it.
 */
export function renderChosen(components: readonly TopLevelComponent[], choice: string) {
  return {
    components: [
      ...components.filter(component => component.type !== ComponentType.ActionRow).map(component => component.toJSON()),
      new TextDisplayBuilder().setContent(`-# Đã chọn: ${escapeMarkdown(choice)}`).toJSON(),
    ],
  };
}
