// What a reply is and what the user may ask next. The kind is derived from the reply's own structure, or named by an
// optional `[[ui …]]` directive the model may write in the same generation. Layout, validation and rendering stay here.
import { replyKinds, uiLimits, validateUi } from './schema.js';
import type { ReplyKind, UiBlock, UiMessage } from './schema.js';

export type ReplyDirective = { kind?: ReplyKind; next: string[] };
/** none: no marker; valid: one directive interpreted; invalid: a candidate failed the grammar or came from input; stripped: markers that could not be a directive. */
export type DirectiveStatus = 'none' | 'valid' | 'invalid' | 'stripped';

const isReplyKind = (value: string | undefined): value is ReplyKind => replyKinds.some(kind => kind === value);

/** One marker: up to the first `]]` on its line, or to the end of the line when it is never closed. */
const marker = String.raw`\[\[[ \t]*ui\b(?:[^\]\r\n]|\](?!\]))*(?:\]\])?`;
const markerLine = new RegExp(String.raw`^[ \t]*${marker}[ \t]*(?:\r?\n|$)`, 'gimu');
const inlineMarker = new RegExp(String.raw`[ \t]*${marker}[ \t]*`, 'gimu');
const anyMarker = new RegExp(marker, 'giu');
const fence = /^[ \t]{0,3}(`{3,}|~{3,})/u;
const quoteBefore = /["“‘'`«]\s*$/u;
const trailing = /^[\s.!?…。,;:)\]]*$/u;
/** A label that addresses the user is a question from Alya, not something the user would ask. */
export const secondPerson = /^(?:cậu|bạn|anh|chị|em|you)(?=[\s,.:;!?…]|$)/iu;

/** Removes the reserved `[[ui` marker in every form, without interpreting any of it. */
export function stripReservedMarkers(text: string): string {
  // A line that is only a marker goes; inside prose only the marker span goes, leaving one space between words.
  const stripped = text.replace(markerLine, '').replace(inlineMarker, (found: string, offset: number, line: string) => {
    const atStart = offset === 0 || line[offset - 1] === '\n';
    const after = line[offset + found.length];
    return atStart || after === undefined || after === '\n' || after === '\r' ? '' : ' ';
  });
  return stripped === text ? text : stripped.trimEnd();
}

const normalizeMarker = (value: string) => value.toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
const markerBody = (value: string) => value.replace(/^\[\[[ \t]*ui\b/iu, '').replace(/\]\]$/u, '');
/** Compares markers by meaning, so `kind:` and `kind=`, spacing, case and quotes do not hide a copy. */
function markerKey(value: string): string {
  const parsed = parseBody(markerBody(value));
  return parsed ? `kind=${parsed.kind ?? ''};next=${parsed.next.map(item => item.toLocaleLowerCase()).join('|')}` : normalizeMarker(value);
}
/** Markers found in text the model did not write: the user's message, history, preloaded skills or tool results. */
export const reservedMarkers = (text: string): string[] => [...text.matchAll(anyMarker)].map(match => markerKey(match[0]));

function stringValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringValues) : [];
}
/**
 * Markers in tool results or preloaded content, which may be JSON: its string values are decoded too, so a label
 * quoted inside JSON matches the same label the model echoes as plain text.
 */
export function inputMarkers(text: string): string[] {
  let decoded: string[] = [];
  try {
    decoded = stringValues(JSON.parse(text));
  } catch {
    // Not JSON: the raw text is all there is.
  }
  return [text, ...decoded].flatMap(reservedMarkers);
}

/** A fenced code block, opened with three or more backticks or tildes. */
export const hasCodeFence = (text: string) => text.split('\n').some(line => fence.test(line));

/** Reads `kind=… next=A|B`, tolerating `:` for `=`, commas between attributes and quoted labels. */
function parseBody(body: string): ReplyDirective | undefined {
  let rest = body;
  const kindMatch = /(?:^|[\s,;])kind\s*[=:]\s*([\p{L}_-]+)/iu.exec(rest);
  if (kindMatch) rest = rest.replace(kindMatch[0], ' ');
  const nextMatch = /(?:^|[\s,;])next\s*[=:]\s*(.+?)\s*$/iu.exec(rest);
  if (nextMatch) rest = rest.replace(nextMatch[0], ' ');
  if (rest.replace(/[\s,;]/gu, '')) return;
  const kind = kindMatch?.[1]?.toLowerCase();
  if (kind !== undefined && !isReplyKind(kind)) return;
  const labels = nextMatch ? nextMatch[1]!.split('|').map(item => item.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/gu, '').trim()) : [];
  // Labels are what the user taps to ask next, and a tap sends the label as the user's message. Each unusable label is
  // dropped on its own: empty, too long for a button (never truncated, which would garble the message), duplicated,
  // bracketed, or a question back to the user. A valid kind still lays out the reply when no label is left.
  const seen = new Set<string>();
  const next = labels.filter(item => {
    const key = item.toLocaleLowerCase();
    if (!item || item.length > uiLimits.followUpLabel || /[[\]|]/u.test(item) || secondPerson.test(item) || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, uiLimits.maxFollowUps);
  if (!kind && !next.length) return;
  return { kind, next };
}

/**
 * Character ranges that are quoted content: fenced code (closed only by the same fence character, at least as long),
 * inline code, block-quote lines, and Discord's `>>>` quote, which runs to the end of the message.
 */
function quotedRanges(content: string): [number, number][] {
  const ranges: [number, number][] = [];
  let offset = 0;
  let open: { start: number; char: string; length: number } | undefined;
  for (const line of content.split('\n')) {
    const end = offset + line.length;
    const marker = fence.exec(line)?.[1];
    if (open) {
      if (marker && marker[0] === open.char && marker.length >= open.length && !line.slice(line.indexOf(marker) + marker.length).trim()) {
        ranges.push([open.start, end]);
        open = undefined;
      }
    } else if (marker) {
      open = { start: offset, char: marker[0]!, length: marker.length };
    } else if (/^[ \t]{0,3}>>>(?:[ \t]|$)/u.test(line)) {
      ranges.push([offset, content.length]);
      break;
    } else if (/^[ \t]{0,3}>/u.test(line)) ranges.push([offset, end]);
    offset = end + 1;
  }
  if (open) ranges.push([open.start, content.length]);
  for (const match of content.matchAll(/(`+)[^`\n]+?\1/gu)) ranges.push([match.index, match.index + match[0].length]);
  return ranges;
}

/**
 * Strips the reserved marker in every form and interprets at most one directive: the last marker of the reply, when
 * only whitespace or punctuation follows it, outside code, block quotes and quotation marks, and not copied from
 * `external` input. Anything else gives no directive, and an invalid candidate gives no UI at all.
 */
export function takeReplyDirective(content: string, external: ReadonlySet<string> = new Set()):
  { content: string; directive?: ReplyDirective; status: DirectiveStatus } {
  const found = [...content.matchAll(anyMarker)];
  if (!found.length) return { content, status: 'none' };
  const last = found.at(-1)!;
  const start = last.index;
  const end = start + last[0].length;
  const quoted = quotedRanges(content).some(([from, to]) => start >= from && start < to) || quoteBefore.test(content.slice(0, start));
  const closed = last[0].endsWith(']]') && !quoted;
  const after = content.slice(end);
  const atEnd = closed && trailing.test(after);
  // A marker alone on its line may still be followed by one short closing line, such as a sign-off.
  const [restOfLine = '', ...following] = after.split('\n');
  const tail = following.filter(line => line.trim());
  const nearEnd = closed && !atEnd && /(?:^|\n)[ \t]*$/u.test(content.slice(0, start)) && trailing.test(restOfLine) &&
    tail.length === 1 && tail[0]!.length <= 200 && !fence.test(tail[0]!) && !/^[ \t]{0,3}>/u.test(tail[0]!);
  // A marker that ends the reply goes together with the punctuation after it.
  const stripped = atEnd ? stripReservedMarkers(content.slice(0, start)).trimEnd() : stripReservedMarkers(content);
  if (!atEnd && !nearEnd) return { content: stripped, status: 'stripped' };
  if (external.has(markerKey(last[0]))) return { content: stripped, status: 'invalid' };
  const directive = parseBody(markerBody(last[0]));
  return directive ? { content: stripped, directive, status: 'valid' } : { content: stripped, status: 'invalid' };
}

const heading = /^#{1,3} \S/u;
const boldLabel = /^(?:[-*•] |\d+[.)] )?\*\*[^*\n]+\*\*/u;
const taskItem = /^([ \t]*)[-*•] \[([ xX])\] (.+)$/u;
const listItem = /^([ \t]*)(?:[-*•]|(\d+)[.)]) (.+)$/u;
const maxSections = 8;
/** Replies shorter than this are ordinary chat and stay plain. */
export const minStructuredLength = 120;
const comparisonIntent = /so sánh|khác nhau|khác gì|hay là|\bhay\b|\bvs\.?\b|versus|nên chọn|nên mua|nên dùng|chọn [^?.!\n]{0,30}(?:gì|nào)|phương án nào|cái nào|ưu nhược|ưu và nhược|compare|difference/iu;
/** Task intent only: a plain list of songs or names is not a checklist. */
const checklistIntent = /chuẩn bị|các bước|từng bước|\bbước\b|checklist|cần làm|việc cần|hướng dẫn|cách cài|cài đặt|mang theo|to-?do|steps?\b/iu;
/** Section labels that describe an aspect, not an option being compared. */
const aspectLabel = /^(?:(?:ưu điểm|nhược điểm|điểm mạnh|điểm yếu|kết luận|tóm lại|tổng kết|lưu ý|ghi chú|chi phí|hiệu năng|tốc độ|ví dụ|pros?|cons?|conclusion|summary|notes?)(?:\s.*)?|ưu|nhược|giá)$/iu;
const sectionLabel = (line: string) =>
  (/^#{1,3} (.+)$/u.exec(line)?.[1] ?? /\*\*([^*\n]+)\*\*/u.exec(line)?.[1] ?? '').replace(/[:：]\s*$/u, '').trim();
/** A comparison compares at least two named options, not aspects of one thing. */
const comparesOptions = (lines: string[], starts: number[]) =>
  new Set(starts.map(index => sectionLabel(lines[index]!).toLocaleLowerCase()).filter(label => label && !aspectLabel.test(label))).size >= 2;

function sections(lines: string[], starts: number[]): UiBlock[] | undefined {
  if (starts.length < 2 || starts.length > maxSections) return;
  const [intro, ...parts] = [lines.slice(0, starts[0]), ...starts.map((start, index) => lines.slice(start, starts[index + 1]))]
    .map(part => part.join('\n').trim());
  return [...intro ? [{ kind: 'text' as const, text: intro }] : [],
    ...parts.flatMap((part, index) => [...index || intro ? [{ kind: 'divider' as const }] : [], { kind: 'text' as const, text: part }])];
}

/** The fixed layout for each kind. Returns undefined when the text does not have the structure the kind implies. */
function kindBlocks(kind: ReplyKind, text: string): UiBlock[] | undefined {
  // Splitting could cut a code block in two; such replies stay plain text.
  if (hasCodeFence(text)) return;
  const lines = text.split('\n');
  switch (kind) {
    case 'comparison': {
      const headings = lines.flatMap((line, index) => heading.test(line) ? [index] : []);
      if (headings.length >= 2) return comparesOptions(lines, headings) ? sections(lines, headings) : undefined;
      const labels = lines.flatMap((line, index) => boldLabel.test(line) ? [index] : []);
      if (!comparesOptions(lines, labels)) return;
      // After labelled options, the first unindented line that is not a list item starts the conclusion.
      const conclusion = labels.length ? lines.findIndex((line, index) =>
        index > labels.at(-1)! && /^\S/u.test(line) && !listItem.test(line)) : -1;
      return sections(lines, conclusion > 0 ? [...labels, conclusion] : labels);
    }
    case 'checklist': {
      let tasks = 0;
      let items = 0;
      const rendered = lines.map(line => {
        const task = taskItem.exec(line);
        if (task) {
          tasks++;
          return `${task[1]}${task[2] === ' ' ? '☐' : '☑'} ${task[3]}`;
        }
        const item = listItem.exec(line);
        if (!item) return line;
        items++;
        return `${item[1]}☐ ${item[2] ? `${item[2]}. ` : ''}${item[3]}`;
      });
      return tasks >= 2 || tasks + items >= 3 ? [{ kind: 'text', text: rendered.join('\n').trim() }] : undefined;
    }
    case 'summary': {
      const [lead, ...rest] = text.trim().split(/\n[ \t]*\n/u);
      const body = rest.join('\n\n').trim();
      return lead && body ? [{ kind: 'text', text: lead.trim() }, { kind: 'divider' }, { kind: 'text', text: body }] : undefined;
    }
  }
}

/**
 * The kind a reply's own structure shows, with no directive: a comparison the question asked for, a checklist of
 * tasks or steps, or a summary of this turn's research sources. Short replies and small talk get none.
 */
export function deriveKind(text: string, question: string, hasSources: boolean): ReplyKind | undefined {
  if (text.length < minStructuredLength || hasCodeFence(text)) return;
  if (comparisonIntent.test(question) && kindBlocks('comparison', text)) return 'comparison';
  const tasks = text.split('\n').filter(line => taskItem.test(line)).length;
  if ((tasks >= 2 || checklistIntent.test(question)) && kindBlocks('checklist', text)) return 'checklist';
  if (hasSources && kindBlocks('summary', text)) return 'summary';
}

export type ReplyUiPlan = { ui?: UiMessage; kindSource: 'directive' | 'derived' | 'none'; rendered: string };

/**
 * Lays out a screened reply. A kind card, named by the directive or derived from the text, is used when the whole reply
 * is one message with the structure its kind implies; follow-ups go on the last message. Otherwise the reply is sent
 * exactly as plain text.
 */
export function planReplyUi(
  chunks: readonly string[], directive: ReplyDirective | undefined, derived?: ReplyKind, body?: string,
): ReplyUiPlan {
  const choices = directive?.next.length ? [{ kind: 'choices' as const, options: directive.next }] : [];
  if (!chunks.length || (!directive?.kind && !derived && !choices.length)) return { kindSource: 'none', rendered: 'plain' };
  // The same gates for every path, directive or derived, card or follow-ups: short replies and code stay plain. They judge
  // the answer itself (`body`), not a source footer appended after it.
  const whole = body ?? chunks.join('\n');
  if (whole.length < minStructuredLength) return { kindSource: 'none', rendered: 'plain:short' };
  if (hasCodeFence(whole)) return { kindSource: 'none', rendered: 'plain:code' };
  const last = chunks.at(-1)!;
  const single = chunks.length === 1;
  for (const [kind, source] of [[directive?.kind, 'directive'], [derived, 'derived']] as const) {
    const layout = kind && single ? kindBlocks(kind, last) : undefined;
    const card = layout && validateUi({ kind, blocks: [...layout, ...choices] });
    if (card) return { ui: card, kindSource: source, rendered: `card:${kind}` };
  }
  const followups = choices.length ? validateUi({ kind: 'followups', blocks: [{ kind: 'text', text: last }, ...choices] }) : undefined;
  if (followups) return { ui: followups, kindSource: 'none', rendered: 'followups' };
  const reason = directive?.kind || derived ? single ? 'layout' : 'multi-message' : undefined;
  return { kindSource: 'none', rendered: reason ? `plain:${reason}` : 'plain' };
}

/** Kept for callers that only need the card. */
export const replyUi = (chunks: readonly string[], directive: ReplyDirective | undefined, derived?: ReplyKind) =>
  planReplyUi(chunks, directive, derived).ui;
