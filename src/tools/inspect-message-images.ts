import { z } from 'zod';
import { defineTool } from './definition.js';

export function defineInspectImagesTool(inspectImages: (messageId: string) => unknown) {
  return defineTool(
    'inspect_message_images',
    'Đọc ảnh trong một tin cũ có attachments trong ngữ cảnh hiện tại.',
    z.strictObject({ message_id: z.string().regex(/^[1-9]\d{0,19}$/) }),
    ({ message_id }) => inspectImages(message_id),
  );
}
