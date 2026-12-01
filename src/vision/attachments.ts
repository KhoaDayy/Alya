import { createHash } from 'node:crypto';
import type { Message } from 'discord.js';

const extensions = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
]);
const supportedTypes = new Set(extensions.values());
const discordOrigins = new Set(['https://cdn.discordapp.com', 'https://media.discordapp.net']);

export type DiscordImage = {
  name: string;
  input?: { url: string; key: string };
};

export function imagesIn(message: Message<true>): DiscordImage[] {
  const images: DiscordImage[] = [];
  for (const attachment of message.attachments.values()) {
    const extension = attachment.name.split('.').at(-1)?.toLowerCase() ?? '';
    const declaredType = attachment.contentType?.split(';')[0]?.trim().toLowerCase();
    const mimeType = declaredType?.startsWith('image/') ? declaredType : extensions.get(extension);
    if (!mimeType) continue;

    const url = URL.canParse(attachment.url) ? new URL(attachment.url) : undefined;
    const usable = supportedTypes.has(mimeType) && url && discordOrigins.has(url.origin) &&
      !url.username && !url.password && url.pathname.startsWith('/attachments/');
    images.push({
      name: attachment.name,
      input: usable ? {
        url: url.href,
        // Discord renews the CDN signature without changing the attachment path.
        key: createHash('sha256').update(url.origin + url.pathname).digest('hex'),
      } : undefined,
    });
  }
  return images;
}
