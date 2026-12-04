import { z } from 'zod';
import { numberedOptions } from '../ui/schema.js';
import { defineTool } from './definition.js';

const clarifyArgs = z.strictObject({
  question: z.string().trim().min(3).max(300),
  options: z.array(z.string().trim().min(1).max(100)).min(2).max(4).optional(),
});

/** `save` receives the reply text and, when given, the options so the reply can offer them as buttons. */
export const defineClarifyTool = (save: (question: string, options?: readonly string[]) => void) => defineTool(
  'clarify', 'Hỏi một câu khi thiếu dữ kiện thiết yếu để thực hiện yêu cầu. Có thể kèm 2 đến 4 lựa chọn. Sau đó chờ người dùng trả lời.',
  clarifyArgs, {
    turns: ['discord'],
    permissions: [],
    effects: ['write'],
    resultLimitBytes: 1024,
  }, ({ question, options }) => {
    save(options?.length ? `${question}\n${numberedOptions(options)}` : question, options);
    return { asked: true };
  },
);
