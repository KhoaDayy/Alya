// The reply directive: one optional line the model may end a reply with, in the same generation, to say what the content
// is and what the user may want to ask next. The model names meaning only; layout, validation and rendering stay here.
import { replyKinds, uiLimits, validateUi } from './schema.js';
import type { ReplyKind, UiBlock, UiMessage } from './schema.js';

export type ReplyDirective = { kind?: ReplyKind; next: string[] };

const isReplyKind = (value: string | undefined): value is ReplyKind => replyKinds.some(kind => kind === value);

/** Every form of the reserved marker: whole lines, inline echoes, fenced copies and unclosed or truncated markers. */
/** One marker: up to the first `]]` on its line, or to the end of the line when it is never closed. */
const marker = String.raw`\[\[[ \t]*ui\b(?:[^\]\r\n]|\](?!\]))*(?:\]\])?`;
const markerLine = new RegExp(String.raw`^[ \t]*${marker}[ \t]*(?:\r?\n|$)`, 'gimu');
const inlineMarker = new RegExp(String.raw`[ \t]*${marker}[ \t]*`, 'gimu');
/** The only form that is interpreted: the whole final line, a known kind and/or 1 to 3 short labels without brackets. */
const label = String.raw`[^|\[\]\r\n]{1,${uiLimits.followUpLabel}}`;
const directiveGrammar = new RegExp(String.raw`^\[\[ui(?: kind=(${replyKinds.join('|')}))?(?: next=(${label}(?:\|${label}){0,${uiLimits.maxFollowUps - 1}}))?\]\]$`, 'u');
const fence = /^[ \t]{0,3}(?:```|~~~)/u;

/** Removes the reserved `[[ui` marker in every form, without interpreting any of it. */
export function stripReservedMarkers(text: string): string {
  // A line that is only a marker goes; inside prose only the marker span goes, leaving one space between words.
  const stripped = text.replace(markerLine, '').replace(inlineMarker, (marker: string, offset: number, line: string) => {
    const atStart = offset === 0 || line[offset - 1] === '\n';
    const after = line[offset + marker.length];
    return atStart || after === undefined || after === '\n' || after === '\r' ? '' : ' ';
  });
  return stripped === text ? text : stripped.trimEnd();
}

function parseDirective(content: string): ReplyDirective | undefined {
  const lines = content.trimEnd().split(/\r?\n/u);
  const last = lines.at(-1)?.trim() ?? '';
  // A directive quoted inside a code block is content, not an instruction.
  if (lines.slice(0, -1).filter(line => fence.test(line)).length % 2) return;
  const match = directiveGrammar.exec(last);
  if (!match || (!match[1] && !match[2])) return;
  const next = match[2]?.split('|').map(item => item.trim()) ?? [];
  if (next.some(item => !item) || new Set(next.map(item => item.toLocaleLowerCase())).size !== next.length) return;
  return { kind: isReplyKind(match[1]) ? match[1] : undefined, next };
}

/**
 * Strips the reserved marker from a reply in every form and interprets only a single valid directive on its final
 * line, outside code blocks. Anything else, including invalid metadata, gives no directive: the reply is plain text.
 */
export function takeReplyDirective(content: string): { content: string; directive?: ReplyDirective } {
  const directive = parseDirective(content);
  const stripped = stripReservedMarkers(content);
  return directive ? { content: stripped, directive } : { content: stripped };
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
