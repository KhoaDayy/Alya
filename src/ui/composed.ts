// Model-composed cards: an inline ```alya-ui block in the reply, written in a small line language, that the backend parses,
// validates and renders from a fixed catalog. The model chooses structure only; it never sees custom_ids, styles beyond an
// accent whitelist, or URLs other than this turn's sources (referenced as S#).
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags,
  SectionBuilder, SeparatorBuilder, SeparatorSpacingSize, TextDisplayBuilder, ThumbnailBuilder,
} from 'discord.js';
import type { MessageReplyOptions } from 'discord.js';
import { uiCustomId } from './render.js';
import { secondPerson } from './reply-directive.js';

export type ComposedSource = { url: string; title: string; image?: string };
export type ComposedNode =
  | { t: 'text'; md: string }
  | { t: 'section'; md: string; link?: string }
  | { t: 'sep' }
  | { t: 'gallery'; src: string[] }
  | { t: 'next'; label: string };
export type Composed = { accent?: Accent; nodes: ComposedNode[]; dropped: string[] };
type Accent = keyof typeof accents;

const accents = { blue: 0x5865f2, green: 0x57f287, red: 0xed4245, yellow: 0xfee75c, gray: 0x99aab5 } as const;
const limits = { components: 36, textChars: 4_000, label: 80, followUps: 3, gallery: 10 } as const;
/** Separates the block's text segments while they pass through the reply pipeline as plain text. */
export const segmentBreak = '\n⁣\n';

/**
 * The last complete ```alya-ui block that is not inside another code fence. Text before and after it stays part of the
 * reply. An unclosed block is not interpreted.
 */
export function extractComposed(content: string): { before: string; block: string; after: string } | undefined {
  const lines = content.split('\n');
  let found: { open: number; close: number } | undefined;
  let fence: string | undefined;
  let open: number | undefined;
  lines.forEach((line, index) => {
    if (open !== undefined) {
      if (/^[ \t]{0,3}`{3,}[ \t]*\r?$/u.test(line)) {
        found = { open, close: index };
        open = undefined;
      }
      return;
    }
    const marker = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!marker) return;
    if (fence) {
      if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
    } else if (/^alya-ui[ \t]*\r?$/iu.test(marker[2]!) && marker[1] === '```') open = index;
    else fence = marker[1]!;
  });
  if (!found) return;
  return {
    before: lines.slice(0, found.open).join('\n').trim(),
    block: lines.slice(found.open + 1, found.close).join('\n'),
    after: lines.slice(found.close + 1).join('\n').trim(),
  };
}

/** Reads the line language. Untagged lines continue the text before them, or start a new text. */
export function parseComposed(block: string): Composed {
  const nodes: ComposedNode[] = [];
  const dropped: string[] = [];
  let accent: Accent | undefined;
  for (const raw of block.split(/\r?\n/u)) {
    const line = raw.trim();
    const last = nodes.at(-1);
    const continues = last && (last.t === 'text' || last.t === 'section');
    if (!line) {
      if (continues) last.md += '\n';
      continue;
    }
    let match: RegExpExecArray | null;
    if ((match = /^card(?:\s+(\w+))?$/iu.exec(line))) {
      const name = match[1]?.toLowerCase();
      if (nodes.length) dropped.push('card_not_first');
      else if (name && !(name in accents)) dropped.push('bad_accent');
      else accent = (name ?? 'gray') as Accent;
    } else if (/^-{3,}$/u.test(line)) nodes.push({ t: 'sep' });
    else if ((match = /^text\s*:\s?(.*)$/iu.exec(line))) nodes.push({ t: 'text', md: match[1]! });
    else if ((match = /^section(?:\s+link\s*=\s*(S\d+))?\s*:\s?(.*)$/iu.exec(line))) {
      nodes.push({ t: 'section', md: match[2]!, ...match[1] ? { link: match[1].toUpperCase() } : {} });
    } else if ((match = /^gallery\s*:\s*(.+)$/iu.exec(line))) {
      nodes.push({ t: 'gallery', src: match[1]!.split(/[\s,]+/u).filter(Boolean).map(id => id.toUpperCase()) });
    } else if ((match = /^next\s*:\s*(.+)$/iu.exec(line))) nodes.push({ t: 'next', label: match[1]! });
    else if (/^open\s+S\d+\s*:/iu.test(line)) dropped.push('unsupported_open');
    else if (continues) last.md += `\n${raw}`;
    else nodes.push({ t: 'text', md: raw });
  }
  return { ...accent ? { accent } : {}, nodes, dropped };
}

const textLength = (nodes: readonly ComposedNode[]) =>
  nodes.reduce((sum, node) => sum + (node.t === 'text' || node.t === 'section' ? node.md.length : 0), 0);
function componentCount(composed: Composed) {
  const buttons = composed.nodes.filter(node => node.t === 'next').length;
  return (composed.accent ? 1 : 0) + (buttons ? 1 + buttons : 0) + composed.nodes.reduce((sum, node) =>
    sum + (node.t === 'section' ? 3 : node.t === 'gallery' ? 1 + node.src.length : node.t === 'next' ? 0 : 1), 0);
}

/**
 * Keeps what can be rendered and records why the rest was dropped. Links and images come only from this turn's sources;
 * a bad element is dropped on its own, never the whole card. Consecutive texts merge, and separators only sit between
 * content.
 */
export function validateComposed(parsed: Composed, sources: ReadonlyMap<string, ComposedSource>): Composed {
  const dropped = [...parsed.dropped];
  const nodes: ComposedNode[] = [];
  const labels = new Set<string>();
  for (const node of parsed.nodes) {
    if (node.t === 'text' || node.t === 'section') {
      const md = node.md.trim();
      if (!md) continue;
      let link = node.t === 'section' ? node.link : undefined;
      if (link && !sources.has(link)) {
        dropped.push('unknown_source');
        link = undefined;
      }
      const last = nodes.at(-1);
      if (!link && last?.t === 'text') last.md += `\n${md}`;
      else nodes.push(link ? { t: 'section', md, link } : { t: 'text', md });
    } else if (node.t === 'sep') {
      if (nodes.length && nodes.at(-1)!.t !== 'sep') nodes.push(node);
    } else if (node.t === 'gallery') {
      const src = node.src.filter(id => {
        if (sources.get(id)?.image) return true;
        dropped.push(sources.has(id) ? 'source_without_image' : 'unknown_source');
        return false;
      }).slice(0, limits.gallery);
      if (src.length) nodes.push({ t: 'gallery', src });
    } else {
      const label = node.label.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/gu, '').trim();
      const key = label.toLocaleLowerCase();
      if (!label || label.length > limits.label || /[[\]|]/u.test(label) || secondPerson.test(label) || labels.has(key)) {
        dropped.push('bad_label');
      } else if (labels.size >= limits.followUps) dropped.push('too_many_followups');
      else {
        labels.add(key);
        nodes.push({ t: 'next', label });
      }
    }
  }
  while (nodes.at(-1)?.t === 'sep') nodes.pop();
  const result: Composed = { ...parsed.accent ? { accent: parsed.accent } : {}, nodes, dropped };
  // Over the limits, drop content from the end until the card fits, keeping the follow-ups.
  while ((textLength(result.nodes) > limits.textChars || componentCount(result) > limits.components) &&
    result.nodes.some(node => node.t !== 'next')) {
    const index = result.nodes.map(node => node.t !== 'next').lastIndexOf(true);
    result.nodes.splice(index, 1);
    dropped.push('over_limits');
  }
  // Trimming can leave a separator as the last content; it only belongs between content.
  for (let index = result.nodes.map(node => node.t !== 'next').lastIndexOf(true); result.nodes[index]?.t === 'sep';
    index = result.nodes.map(node => node.t !== 'next').lastIndexOf(true)) result.nodes.splice(index, 1);
  return result;
}

/** Text of each text or section node, in order, as it passes through the reply pipeline. */
export const composedSegments = (composed: Composed) =>
  composed.nodes.flatMap(node => node.t === 'text' || node.t === 'section' ? [node.md] : []);
export const composedLabels = (composed: Composed) => composed.nodes.flatMap(node => node.t === 'next' ? [node.label] : []);
export const hasContent = (composed: Composed) => composed.nodes.some(node => node.t === 'text' || node.t === 'section');

const sourceLine = ({ url, title }: ComposedSource) =>
  `-# [${title.replace(/[[\]\\`<>\n\r]/gu, ' ')}](${url.replace(/[()]/gu, char => char === '(' ? '%28' : '%29')})`;

/**
 * Renders the card. `segments` are the pipeline's final texts for the text and section nodes, in order; `footer` is the
 * source footer. Follow-ups need `stateId`, which names the server-side state that gives the buttons meaning.
 */
export function renderComposed(
  composed: Composed, segments: readonly string[], footer: string | undefined, sources: ReadonlyMap<string, ComposedSource>,
  stateId?: string,
): MessageReplyOptions {
  let segment = 0;
  type Part = TextDisplayBuilder | SectionBuilder | SeparatorBuilder | MediaGalleryBuilder | ActionRowBuilder<ButtonBuilder>;
  const parts: Part[] = [];
  for (const node of composed.nodes) {
    if (node.t === 'text') parts.push(new TextDisplayBuilder().setContent(segments[segment++]!));
    else if (node.t === 'section') {
      const source = sources.get(node.link!)!;
      const text = segments[segment++]!;
      const section = new SectionBuilder();
      if (source.image) {
        // With an image, the source shows as a thumbnail and its link moves into the text.
        section.addTextDisplayComponents(new TextDisplayBuilder().setContent(`${text}\n${sourceLine(source)}`))
          .setThumbnailAccessory(new ThumbnailBuilder().setURL(source.image).setDescription(source.title.slice(0, 1_024)));
      } else {
        section.addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
          .setButtonAccessory(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(source.url).setLabel('Mở nguồn'));
      }
      parts.push(section);
    } else if (node.t === 'sep') parts.push(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
    else if (node.t === 'gallery') {
      parts.push(new MediaGalleryBuilder().addItems(node.src.map(id => new MediaGalleryItemBuilder()
        .setURL(sources.get(id)!.image!).setDescription(sources.get(id)!.title.slice(0, 1_024)))));
    }
  }
  if (footer) parts.push(new TextDisplayBuilder().setContent(footer));
  const labels = composedLabels(composed);
  if (labels.length) {
    if (!stateId) throw new Error('Follow-ups need interaction state');
    parts.push(new ActionRowBuilder<ButtonBuilder>().addComponents(labels.map((label, index) =>
      new ButtonBuilder().setCustomId(uiCustomId(stateId, index)).setLabel(label).setStyle(ButtonStyle.Secondary))));
  }
  const components = composed.accent
    ? [new ContainerBuilder().setAccentColor(accents[composed.accent]).spliceComponents(0, 0, ...parts)]
    : parts;
  return { flags: MessageFlags.IsComponentsV2, components, allowedMentions: { parse: [] } };
}
