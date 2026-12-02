import { z } from 'zod';
import { defineTool } from './definition.js';

export function defineInspectImagesTool(inspectImages: (messageId: string) => unknown, visionEnabled: boolean) {
  return defineTool(
    'inspect_message_images',
    'Đọc ảnh trong một tin cũ có attachments trong ngữ cảnh hiện tại.',
    z.strictObject({ message_id: z.string().regex(/^[1-9]\d{0,19}$/) }), {
      turns: ['discord'],
      permissions: [],
      effects: ['read', 'billable'],
      resultLimitBytes: 16 * 1024,
      availability: visionEnabled ? undefined : { status: 'unavailable', reason: 'vision_disabled' },
    },
    ({ message_id }) => inspectImages(message_id),
  );
}
