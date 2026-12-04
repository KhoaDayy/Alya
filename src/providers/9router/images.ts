import { z } from 'zod';
import { estimateImagePicos } from '../../budget/tool-pricing.js';
import type { RouterToolRequest, ToolScope } from './tool-request.js';

export type GeneratedImage = { buffer: Buffer; mime: 'image/png' | 'image/jpeg'; name: string; altText?: string };

const maxImageBytes = 6 * 1024 * 1024;
const images = z.object({ data: z.array(z.object({ b64_json: z.string() })) });

function decodingImage(value: string): GeneratedImage | undefined {
  if (!value || value.length > Math.ceil(maxImageBytes / 3) * 4 || !/^[a-z0-9+/]+={0,2}$/i.test(value)) return;
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length > maxImageBytes || buffer.length < 12) return;
  if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    if (buffer.length < 33 || buffer.toString('ascii', 12, 16) !== 'IHDR' ||
        buffer.readUInt32BE(16) > 1024 || buffer.readUInt32BE(20) > 1024) return;
    return { buffer, mime: 'image/png', name: 'alya.png' };
  }
  if (buffer.subarray(0, 3).toString('hex') === 'ffd8ff' && buffer.subarray(-2).toString('hex') === 'ffd9') {
    return { buffer, mime: 'image/jpeg', name: 'alya.jpg' };
  }
}

export function createRouterImageEndpoint(config: { imageModel?: string }, request: RouterToolRequest) {
  return function generate(prompt: string, scope: ToolScope) {
    return request('image', config.imageModel, scope, {
      prompt: `Create exactly one image. ${prompt}`, n: 1, size: '1024x1024', response_format: 'b64_json',
    }, (data, directModel) => {
      const parsed = images.safeParse(data);
      if (!parsed.success) return {};
      const count = parsed.data.data.filter(item => item.b64_json).length;
      const first = parsed.data.data[0];
      return { cost: directModel === undefined ? undefined : estimateImagePicos(count),
        value: count === 1 && first ? decodingImage(first.b64_json) : undefined };
    });
  };
}
