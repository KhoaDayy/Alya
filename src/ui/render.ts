// Renders semantic UI as Discord Components V2. Layout is fixed and minimal on purpose: text, then one row of neutral
// buttons. No containers, colors or emoji, so cards look like ordinary Alya messages.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  SeparatorBuilder,
  SeparatorSpacingSize,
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
  return ui.blocks.flatMap(block => block.kind === 'text' ? [block.text]
    : block.kind === 'choices' ? [numberedOptions(block.options)] : []).join('\n\n');
}

/**
 * Components V2 reply for a validated UI. `stateId` names the server-side state that gives the buttons meaning; a UI
 * with choices needs one.
 */
export function renderUiReply(ui: UiMessage, stateId?: string): MessageReplyOptions {
  const components = ui.blocks.map(block => {
    switch (block.kind) {
      case 'text': return new TextDisplayBuilder().setContent(block.text);
      case 'divider': return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
      case 'choices': {
        if (!stateId) throw new Error('Choices need interaction state');
        return new ActionRowBuilder<ButtonBuilder>().addComponents(block.options.map((option, index) =>
          new ButtonBuilder().setCustomId(uiCustomId(stateId, index)).setLabel(option).setStyle(ButtonStyle.Secondary)));
      }
    }
  });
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
