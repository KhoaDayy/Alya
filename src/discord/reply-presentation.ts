import {
  ComponentType,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  TextDisplayBuilder,
} from 'discord.js';
import type { MessageReplyOptions } from 'discord.js';
import type { GeneratedImage, WebSource } from '../providers/9router/tools.js';

export const sourceListIntro = 'Tớ tìm được các nguồn sau để cậu đối chiếu.';
export const isSourceList = (content: string) => content.startsWith(`${sourceListIntro}\n`);
export const sourceLink = ({ url, title }: WebSource) =>
  `[${title.replace(/[\[\]\\`<>\n\r]/g, ' ')}](${url.replace(/[()]/g, char => char === '(' ? '%28' : '%29')})`;
export function compactSourceLinks(content: string, sources: readonly WebSource[]): string {
  if (sources.length < 2 || isSourceList(content)) return content;
  return sources.reduce((body, source, index) => body.replaceAll(
    sourceLink(source), sourceLink({ ...source, title: `(${index + 1})` }),
  ), content);
}

export const discordMessageLimit = 2_000;
export const webUrlToken = String.raw`https?:\/\/(?:[^\s<>"\x60()\[\]]|\([^\s<>"\x60()]*\)|\[[^\s<>"\x60\[\]]*\])+`;
const linkToken = String.raw`!?\[[^\[\]\n]*\]\(<?${webUrlToken}>?\)`;
const inlineMarkdown = new RegExp(
  [linkToken, `<?${webUrlToken}>?`, String.raw`<[@#:][^<>\n]+>`,
    String.raw`(?<!\x60)(\x60+)(?!\x60)[^\n]+?(?<!\x60)\1(?!\x60)`,
    String.raw`(\*\*\*|\*\*|__|~~|\|\||\*|_)(?=\S)[^\n]+?\2`].join('|'), 'gi',
);
const fenceLine = /^( {0,3})(`{3,})([^`\r\n]*)(?:\r?\n|$)/gm;

export function splitDiscordReply(content: string): string[] {
  if (content.length <= discordMessageLimit) return content ? [content] : [];
  const protectedCuts = new Set<number>();
  function protect(start: number, length: number) {
    if (length > discordMessageLimit) return;
    for (let cut = start + 1; cut < start + length; cut++) protectedCuts.add(cut);
  }
  const fences: {
    start: number; end: number; closingStart: number; firstCode: number; codeEnd: number;
    opener: string; closer: string;
  }[] = [];
  let open: typeof fences[number] | undefined;
  for (const line of content.matchAll(fenceLine)) {
    const ticks = line[2] ?? '';
    if (open && (ticks.length < open.closer.length || line[3]?.trim())) continue;
    if (open) {
      const markerLength = (line[1]?.length ?? 0) + ticks.length;
      protect(line.index, markerLength);
      open.closingStart = line.index;
      open.end = line.index + markerLength - 1;
      open = undefined;
    } else if (line[0].length + ticks.length + 2 < discordMessageLimit) {
      protect(line.index, line[0].length);
      const start = line.index + line[0].length;
      open = { start, end: content.length, closingStart: content.length, firstCode: start, codeEnd: content.length,
        opener: line[0], closer: ticks };
      fences.push(open);
    }
  }
  for (const fence of fences) {
    const code = content.slice(fence.start, fence.closingStart);
    fence.firstCode = fence.start + code.length - code.trimStart().length;
    fence.codeEnd = fence.start + code.trimEnd().length;
  }
  function fenceAt(position: number) {
    let low = 0;
    let high = fences.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const fence = fences[middle]!;
      if (position < fence.start) high = middle;
      else if (position > fence.end) low = middle + 1;
      else return fence;
    }
  }
  for (const part of content.matchAll(inlineMarkdown)) {
    if (!fenceAt(part.index)) protect(part.index, part[0].length);
  }
  const sentenceCuts = new Set(Array.from(content.matchAll(/[.!?…]["”’»*_)\]]*(?=\s)/g), match => match.index + match[0].length));
  const chunks: string[] = [];
  let start = 0;
  while (start < content.length) {
    const prefix = fenceAt(start)?.opener ?? '';
    const max = Math.min(content.length, start + discordMessageLimit - prefix.length);
    const breaks = [0, 0, 0, 0];
    let fallback = 0;
    let hardFallback = 0;
    for (let cut = max; cut > start; cut--) {
      const last = content.charCodeAt(cut - 1);
      const next = content.charCodeAt(cut);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) continue;
      const fence = fenceAt(cut);
      const closer = fence?.closer;
      if (prefix.length + cut - start + (closer ? closer.length + 1 : 0) > discordMessageLimit) continue;
      hardFallback ||= cut;
      const splitsOffEmptyCode = fence && (cut <= fence.firstCode || (cut >= fence.codeEnd && cut < content.length));
      if (protectedCuts.has(cut) || splitsOffEmptyCode) continue;
      fallback ||= cut;
      if (cut === content.length) break;
      if (content.slice(cut - 2, cut) === '\n\n') { breaks[0] = cut; break; }
      if (content[cut - 1] === '\n' && !breaks[1]) {
        const nextNewline = content.indexOf('\n', cut);
        const nextLineEnd = nextNewline === -1 ? content.length : nextNewline;
        if (cut - start >= (max - start) / 2 || nextLineEnd - cut <= discordMessageLimit) breaks[1] = cut;
      }
      if (sentenceCuts.has(cut)) breaks[2] ||= cut;
      if (cut - start >= (max - start) / 2 && /\s/.test(content[cut - 1] ?? '')) breaks[3] ||= cut;
    }
    const end = (fallback === content.length ? fallback : breaks.find(Boolean) ?? fallback) || hardFallback || max;
    const closer = fenceAt(end)?.closer;
    const body = content.slice(start, end);
    chunks.push(prefix + body + (closer ? `${body.endsWith('\n') ? '' : '\n'}${closer}` : ''));
    start = end;
  }
  return chunks;
}

export function buildDiscordReply(content: string, image?: GeneratedImage): MessageReplyOptions {
  if (!image) {
    return /https?:\/\//i.test(content) ? { content, flags: MessageFlags.SuppressEmbeds } : { content };
  }
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [
      new TextDisplayBuilder().setContent(content),
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(`attachment://${image.name}`)
          .setDescription(image.altText?.slice(0, 1_024) || 'Ảnh Alya tạo theo yêu cầu'),
      ),
    ],
    files: [{ attachment: image.buffer, name: image.name }],
  };
}

type DisplayComponent = {
  type: ComponentType; content?: string; label?: string | null; components?: readonly DisplayComponent[];
};

/** Text of a Components V2 reply, including the labels of its buttons so a typed answer can refer to an option. */
export function componentReplyText(components: readonly DisplayComponent[]): string {
  return components.flatMap(component => {
    if (component.type === ComponentType.TextDisplay) return component.content ? [component.content] : [];
    if (component.type === ComponentType.ActionRow) {
      const labels = (component.components ?? []).flatMap(item => item.type === ComponentType.Button && item.label ? [item.label] : []);
      if (labels.length) return [`Lựa chọn: ${labels.join(' | ')}`];
    }
    return component.components ? [componentReplyText(component.components)] : [];
  }).filter(Boolean).join('\n\n');
}
