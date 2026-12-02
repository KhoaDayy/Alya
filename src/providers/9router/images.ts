import sharp from 'sharp';
import { z } from 'zod';
import { imageSize, toolRate } from '../../budget/tool-pricing.js';
import type { RouterToolRequest, ToolScope } from './tool-request.js';

export type GeneratedImage = { buffer: Buffer; mime: 'image/png' | 'image/jpeg'; name: string; altText?: string };

const maxImageBytes = 6 * 1024 * 1024;
const images = z.object({ data: z.array(z.object({ b64_json: z.string().min(1) })).length(1) });
const invalidImage = { status: 'unavailable', failure: { code: 'execution_failed', message: 'Ảnh trả về không hợp lệ.' } } as const;

async function decodeImage(value: string): Promise<GeneratedImage | undefined> {
  if (value.length > Math.ceil(maxImageBytes / 3) * 4 || !/^[a-z0-9+/]+={0,2}$/i.test(value)) return;
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length > maxImageBytes || buffer.toString('base64') !== value) return;
  const png = buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  const jpeg = buffer.subarray(0, 3).toString('hex') === 'ffd8ff' && buffer.subarray(-2).toString('hex') === 'ffd9';
  if (!png && !jpeg) return;
  try {
    const image = sharp(buffer, { failOn: 'warning', limitInputPixels: imageSize ** 2 });
    const { width, height, pages = 1 } = await image.metadata();
    if (!width || !height || width > imageSize || height > imageSize || pages !== 1) return;
    await image.raw().toBuffer();
    return png ? { buffer, mime: 'image/png', name: 'alya.png' } : { buffer, mime: 'image/jpeg', name: 'alya.jpg' };
  } catch {
    return;
  }
}

export function createRouterImageEndpoint(config: { imageModel?: string }, request: RouterToolRequest) {
  const { imageModel } = config;
  const cost = imageModel && toolRate('image', imageModel);
  return async function generate(prompt: string, scope: ToolScope) {
    const result = await request('image', imageModel, scope, {
      prompt, n: 1, size: `${imageSize}x${imageSize}`, response_format: 'b64_json',
    }, data => {
      const parsed = images.safeParse(data);
      const image = parsed.data?.data[0];
      return image && typeof cost === 'number' ? { cost, value: image.b64_json } : {};
    });
    if (result.status !== 'ok') return result;
    const value = await decodeImage(result.value);
    if (scope.signal?.aborted || !scope.isAllowed()) return { status: 'cancelled' } as const;
    return value ? { status: 'ok', value } as const : invalidImage;
  };
}
