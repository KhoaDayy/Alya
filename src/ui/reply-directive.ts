// The reply directive: one optional line the model may end a reply with, in the same generation, to say what the content
// is and what the user may want to ask next. The model names meaning only; layout, validation and rendering stay here.
import { replyKinds, uiLimits, validateUi } from './schema.js';
import type { ReplyKind, UiBlock, UiMessage } from './schema.js';

export type ReplyDirective = { kind?: ReplyKind; next: string[] };

const directiveLine = /^[ \t]*\[\[ui\b([^\]\r\n]*)\]\][ \t]*(?:\r?\n|$)/gimu;
const isReplyKind = (value: string | undefined): value is ReplyKind => replyKinds.some(kind => kind === value);

/** Removes every `[[ui …]]` line from a reply, valid or not, and parses the last one. */
export function takeReplyDirective(content: string): { content: string; directive?: ReplyDirective } {
  let body: string | undefined;
  const stripped = content.replace(directiveLine, (_line, found: string) => {
    body = found;
    return '';
  });
  if (body === undefined) return { content };
  const kind = /(?:^|\s)kind=([a-z_]+)/iu.exec(body)?.[1]?.toLowerCase();
  const seen = new Set<string>();
  const next = (/(?:^|\s)next=(.+)$/iu.exec(body)?.[1] ?? '').split('|')
    .map(label => label.trim().replace(/^["'“”]+|["'“”]+$/gu, '').trim())
    .filter(label => {
      const key = label.toLocaleLowerCase();
      if (!label || label.length > uiLimits.followUpLabel || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, uiLimits.maxFollowUps);
  return { content: stripped.trimEnd(), directive: { kind: isReplyKind(kind) ? kind : undefined, next } };
}

const heading = /^#{1,3} \S/u;
const checklistItem = /^([ \t]*)[-*] \[([ xX])\] (.+)$/u;
const maxSections = 8;

/** The fixed layout for each kind. Returns undefined when the text does not have the structure the kind implies. */
function kindBlocks(kind: ReplyKind, text: string): UiBlock[] | undefined {
  // Splitting could cut a code block in two; such replies stay plain text.
  if (text.includes('```')) return;
  const lines = text.split('\n');
  switch (kind) {
    case 'comparison': {
      const starts = lines.flatMap((line, index) => heading.test(line) ? [index] : []);
      if (starts.length < 2 || starts.length > maxSections) return;
      const parts = [lines.slice(0, starts[0]), ...starts.map((start, index) => lines.slice(start, starts[index + 1]))]
        .map(part => part.join('\n').trim());
      const [intro, ...sections] = parts;
      return [...intro ? [{ kind: 'text' as const, text: intro }] : [],
        ...sections.flatMap((section, index) => [
          ...index || intro ? [{ kind: 'divider' as const }] : [], { kind: 'text' as const, text: section },
        ])];
    }
    case 'checklist': {
      let items = 0;
      const rendered = lines.map(line => {
        const item = checklistItem.exec(line);
        if (!item) return line;
        items++;
        return `${item[1]}${item[2] === ' ' ? '☐' : '☑'} ${item[3]}`;
      });
      return items >= 2 ? [{ kind: 'text', text: rendered.join('\n').trim() }] : undefined;
    }
    case 'summary': {
      const [lead, ...rest] = text.trim().split(/\n[ \t]*\n/u);
      const body = rest.join('\n\n').trim();
      return lead && body ? [{ kind: 'text', text: lead.trim() }, { kind: 'divider' }, { kind: 'text', text: body }] : undefined;
    }
  }
}

/**
 * Lays out a screened reply that carried a directive. A kind card is used when the whole reply is one message and has the
 * structure its kind implies; follow-ups go on the last message. Returns undefined when nothing applies, and the reply
 * is then sent exactly as plain text.
 */
export function replyUi(chunks: readonly string[], directive: ReplyDirective | undefined): UiMessage | undefined {
  if (!directive || !chunks.length) return;
  const last = chunks.at(-1)!;
  const choices = directive.next.length ? [{ kind: 'choices' as const, options: directive.next }] : [];
  const layout = directive.kind && chunks.length === 1 ? kindBlocks(directive.kind, last) : undefined;
  const card = layout && validateUi({ kind: directive.kind, blocks: [...layout, ...choices] });
  if (card) return card;
  return choices.length ? validateUi({ kind: 'followups', blocks: [{ kind: 'text', text: last }, ...choices] }) : undefined;
}
