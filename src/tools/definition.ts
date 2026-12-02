import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import { z } from 'zod';
import type { ToolExecutionContext, ToolFailure, ToolMetadata } from './contracts.js';

type PreparedTool =
  | { status: 'ok'; key: string; run: (context: ToolExecutionContext) => unknown }
  | ({ status: 'error' } & ToolFailure);

type ToolOptions = Omit<ToolMetadata, 'availability'> & Partial<Pick<ToolMetadata, 'availability'>>;

export type ChatTool = {
  readonly definition: ChatCompletionFunctionTool;
  readonly schema: z.ZodType;
  readonly metadata: ToolMetadata;
  readonly execute: (args: string) => Promise<string>;
  readonly prepare: (args: string) => PreparedTool;
};

export function defineTool<Schema extends z.ZodType>(
  name: string,
  description: string,
  schema: Schema,
  options: ToolOptions,
  run: (args: z.output<Schema>, context: ToolExecutionContext) => unknown,
): ChatTool {
  const parameters = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  delete parameters.$schema;
  function prepare(args: string): PreparedTool {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      return { status: 'error', code: 'invalid_args', message: 'Tham số phải là JSON hợp lệ.' };
    }
    const validated = schema.safeParse(parsed);
    if (!validated.success) return { status: 'error', code: 'invalid_args', message: 'Tham số không đúng schema.' };
    return { status: 'ok', key: JSON.stringify(validated.data), run: context => run(validated.data, context) };
  }
  return {
    definition: { type: 'function', function: { name, description, parameters } },
    schema,
    metadata: { ...options, availability: options.availability ?? { status: 'available' } },
    prepare,
    async execute(args) {
      try {
        const prepared = prepare(args);
        if (prepared.status === 'error') return JSON.stringify({ error: prepared.message });
        return JSON.stringify(await prepared.run({ signal: new AbortController().signal, isAllowed: () => true }));
      } catch {
        console.warn(`Lỗi công cụ ${name}.`);
        return JSON.stringify({ error: 'Công cụ không lấy được kết quả.' });
      }
    },
  };
}
