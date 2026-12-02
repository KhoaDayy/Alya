import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Guard } from '../llm/guard.js';
import type { GeneratedImage, RouterTools } from '../providers/9router/tools.js';
import type { createVision } from '../vision/vision.js';
import type { ToolErrorCode } from './contracts.js';
import { defineTool } from './definition.js';
import { researchError, researchUnavailable, scopeForResearch } from './research-context.js';
import type { ResearchScope } from './research-context.js';

const imageArgs = z.strictObject({ prompt: z.string().trim().min(3).max(1_200) });
const imageError = (code: ToolErrorCode) => researchError({ code, message: researchUnavailable });

export function defineImageGenerateTool(options: {
  router: RouterTools;
  guard: Guard;
  vision: ReturnType<typeof createVision>;
  scope: ResearchScope;
  onBlocked: () => void;
  save: (image: GeneratedImage) => void;
}) {
  const { router, guard, vision, onBlocked, save } = options;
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
  async ({ prompt }, execution) => {
    const scope = scopeForResearch(options.scope, execution);
    if (!router.canGenerate || !vision.enabled) return imageError('unavailable');
    if (!scope.isAllowed()) return imageError('cancelled');
    if (imageAttempted) return imageError('denied');
    imageAttempted = true;
    const verdict = await guard.screenImagePrompt(prompt, scope);
    if (verdict === 'blocked') onBlocked();
    if (verdict !== 'safe') return imageError(verdict === 'limit' ? 'rate_limited' : verdict);
    if (!scope.isAllowed()) return imageError('cancelled');
    const result = await router.generate(prompt, scope);
    if (result.status === 'limit') return imageError('rate_limited');
    if (result.status === 'cancelled') return imageError('cancelled');
    if (result.status !== 'ok') return imageError(result.failure?.code ?? 'unavailable');
    if (!scope.isAllowed()) return imageError('cancelled');
    const { buffer, mime, name } = result.value;
    const input = { key: createHash('sha256').update(buffer).digest('hex'), url: `data:${mime};base64,${buffer.toString('base64')}` };
    const checked = await vision.prepare('generated', [{ input, name }], scope, false, true);
    if (checked.blocked) {
      onBlocked();
      return imageError('blocked');
    }
    if (!scope.isAllowed()) return imageError('cancelled');
    const caption = checked.images[0]?.caption;
    if (!caption) return imageError('unavailable');
    const captionVerdict = await guard.screen(caption, 'tool result', scope);
    if (captionVerdict === 'blocked') onBlocked();
    if (captionVerdict !== 'safe') return imageError(captionVerdict === 'limit' ? 'rate_limited' : captionVerdict);
    if (!scope.isAllowed()) return imageError('cancelled');
    save({ ...result.value, altText: caption });
    return { generated: true, filename: name };
  });
}
