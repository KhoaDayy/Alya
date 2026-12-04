import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Guard } from '../llm/guard.js';
import type { GeneratedImage, RouterTools } from '../providers/9router/tools.js';
import type { createVision } from '../vision/vision.js';
import { defineTool } from './definition.js';
import { researchUnavailable as unavailable } from './research-context.js';
import type { ResearchScope } from './research-context.js';

const imageArgs = z.strictObject({ prompt: z.string().trim().min(3).max(1_200) });

export function defineImageGenerateTool(options: {
  router: RouterTools;
  guard: Guard;
  vision: ReturnType<typeof createVision>;
  scope: ResearchScope;
  onBlocked: () => void;
  save: (image: GeneratedImage) => void;
}) {
  const { router, guard, vision, scope, onBlocked, save } = options;
  let imageAttempted = false;
  return defineTool('image_generate', 'Tạo một ảnh từ mô tả người gửi yêu cầu. Alya sẽ đính kèm ảnh khi công cụ báo thành công.', imageArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['write', 'billable'],
    resultLimitBytes: 1024,
    availability: !router.canGenerate
      ? { status: 'unavailable', reason: 'provider_not_configured' }
      : vision.enabled ? undefined : { status: 'unavailable', reason: 'vision_disabled' },
  },
  async ({ prompt }) => {
    if (imageAttempted) return { error: 'Lượt này đã thử tạo ảnh.' };
    imageAttempted = true;
    const verdict = await guard.screenImagePrompt(prompt, scope);
    if (verdict === 'blocked') onBlocked();
    if (verdict !== 'safe') return { error: unavailable };
    const result = await router.generate(prompt, scope);
    if (result.status !== 'ok') return { error: unavailable };
    const { buffer, mime, name } = result.value;
    const input = { key: createHash('sha256').update(buffer).digest('hex'), url: `data:${mime};base64,${buffer.toString('base64')}` };
    const checked = await vision.prepare('generated', [{ input, name }], scope, false, true);
    if (checked.blocked) onBlocked();
    const caption = checked.images[0]?.caption;
    if (!caption) return { error: unavailable };
    const captionVerdict = await guard.screen(caption, 'generated image caption', scope);
    if (captionVerdict === 'blocked') onBlocked();
    if (captionVerdict !== 'safe' || !scope.isAllowed()) return { error: unavailable };
    save({ ...result.value, altText: caption });
    return { generated: true, filename: name };
  });
}
