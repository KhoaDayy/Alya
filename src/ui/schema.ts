// Semantic UI that Alya may attach to a reply. It describes meaning, never Discord payloads: the renderer owns layout,
// styles and custom_ids, so neither the model nor tool data can choose them.
import { z } from 'zod';

/** Discord limits that apply to the blocks below. */
export const uiLimits = {
  /** Total characters across all text displays of one Components V2 message. */
  textChars: 4_000,
  /** Discord allows 80; shorter labels keep a row readable on mobile. */
  choiceLabel: 80,
  /** clarify asks with 2 to 4 options; one row holds up to 5 buttons. */
  minChoices: 2,
  maxChoices: 4,
} as const;

const visibleText = z.string().trim().min(1);

const textBlock = z.strictObject({ kind: z.literal('text'), text: visibleText });
/** Options the user can pick to continue the conversation. A pick becomes the user's next message, never an action. */
const choicesBlock = z.strictObject({
  kind: z.literal('choices'),
  options: z.array(visibleText.max(uiLimits.choiceLabel).refine(label => !/[\r\n]/.test(label), 'single line'))
    .min(uiLimits.minChoices).max(uiLimits.maxChoices)
    .refine(options => new Set(options.map(option => option.toLocaleLowerCase())).size === options.length, 'unique options'),
});

/**
 * What the content is, chosen from meaning rather than layout. The renderer and validator use it to pick a fixed layout.
 * Phase 1 has `clarify`; later kinds (`followups`, `comparison`, `checklist`, `search_results`, `selection`, `summary`)
 * are added here with their own validation.
 */
export const uiKinds = ['clarify'] as const;
export type UiKind = typeof uiKinds[number];

const uiMessage = z.strictObject({
  kind: z.enum(uiKinds),
  blocks: z.array(z.discriminatedUnion('kind', [textBlock, choicesBlock])).min(1).max(4),
}).refine(({ blocks }) => blocks.filter(block => block.kind === 'choices').length <= 1, 'one choices block')
  .refine(({ blocks }) => blocks.some(block => block.kind === 'text'), 'needs text')
  .refine(({ blocks }) => blocks.reduce((sum, block) => sum + (block.kind === 'text' ? block.text.length : 0), 0) <=
    uiLimits.textChars, 'text too long');

export type UiMessage = z.infer<typeof uiMessage>;
export type UiBlock = UiMessage['blocks'][number];
export type UiChoices = Extract<UiBlock, { kind: 'choices' }>;

/** Returns a validated copy, or undefined when the UI cannot be shown and the reply must fall back to text. */
export function validateUi(input: unknown): UiMessage | undefined {
  const parsed = uiMessage.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

export const choicesOf = (ui: UiMessage): UiChoices | undefined =>
  ui.blocks.find((block): block is UiChoices => block.kind === 'choices');

/** Numbered list used by clarify replies before Components V2; kept so the text fallback reads the same. */
export const numberedOptions = (options: readonly string[]) => options.map((option, index) => `${index + 1}. ${option}`).join('\n');

/**
 * Builds the card for a clarify reply. `content` is the screened reply text, which lists the options as numbered lines;
 * the card shows the same text without that list and the options as buttons. Returns undefined when the text does not
 * contain exactly that list, so any reply the app changed afterwards stays plain text.
 */
export function clarifyUi(content: string, options: readonly string[] | undefined): UiMessage | undefined {
  if (!options?.length) return;
  const listed = `\n${numberedOptions(options)}`;
  const at = content.indexOf(listed);
  if (at < 0 || content.indexOf(listed, at + 1) >= 0) return;
  const text = (content.slice(0, at) + content.slice(at + listed.length)).trim();
  return validateUi({ kind: 'clarify', blocks: [{ kind: 'text', text }, { kind: 'choices', options: [...options] }] });
}
