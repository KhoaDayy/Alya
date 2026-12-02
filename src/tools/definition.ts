import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import { z } from 'zod';
import { errorSummary } from '../logging.js';
import type { ToolMetadata } from './contracts.js';

type ToolOptions = Omit<ToolMetadata, 'availability'> & Partial<Pick<ToolMetadata, 'availability'>>;

export type ChatTool = {
  readonly definition: ChatCompletionFunctionTool;
  readonly schema: z.ZodType;
  readonly metadata: ToolMetadata;
  readonly execute: (args: string) => Promise<string>;
};

export function defineTool<Schema extends z.ZodType>(
  name: string,
  description: string,
  schema: Schema,
  options: ToolOptions,
  run: (args: z.output<Schema>) => unknown,
): ChatTool {
  const parameters = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  delete parameters.$schema;
  return {
    definition: { type: 'function', function: { name, description, parameters } },
    schema,
    metadata: { ...options, availability: options.availability ?? { status: 'available' } },
    async execute(args) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(args);
      } catch {
        return JSON.stringify({ error: 'Tham số phải là JSON hợp lệ.' });
      }
      const validated = schema.safeParse(parsed);
      if (!validated.success) return JSON.stringify({ error: 'Tham số không đúng schema.' });
      try {
        return JSON.stringify(await run(validated.data));
      } catch (error) {
        console.warn(`Lỗi công cụ ${name}:`, errorSummary(error));
        return JSON.stringify({ error: 'Công cụ không lấy được kết quả.' });
      }
    },
  };
}
