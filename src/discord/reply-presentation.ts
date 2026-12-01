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
export const sourceLink = ({ url, title }: WebSource) =>
  `[${title.replace(/[\[\]\\`<>\n\r]/g, ' ')}](${url.replace(/[()]/g, char => char === '(' ? '%28' : '%29')})`;
export function compactSourceLinks(content: string, sources: readonly WebSource[]): string {
  if (sources.length < 2 || content.startsWith(`${sourceListIntro}\n`)) return content;
  return sources.reduce((body, source, index) => body.replaceAll(
    sourceLink(source), sourceLink({ ...source, title: `(${index + 1})` }),
  ), content);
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

type DisplayComponent = { type: ComponentType; content?: string; components?: readonly DisplayComponent[] };

export function componentReplyText(components: readonly DisplayComponent[]): string {
  return components.flatMap(component => component.type === ComponentType.TextDisplay && component.content
    ? [component.content]
    : component.components ? [componentReplyText(component.components)] : []).filter(Boolean).join('\n\n');
}
