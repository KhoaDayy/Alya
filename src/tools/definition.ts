import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions';
import { z } from 'zod';
import type { ToolExecutionContext, ToolFailure, ToolMetadata } from './contracts.js';

type PreparedTool =
  | { status: 'ok'; args: unknown; run: (context?: ToolExecutionContext) => unknown }
  | ({ status: 'error' } & ToolFailure);

type ToolOptions = Omit<ToolMetadata, 'availability'> & Partial<Pick<ToolMetadata, 'availability'>>;

export type ChatTool = {
  readonly definition: ChatCompletionFunctionTool;
  readonly schema: z.ZodType;
  readonly metadata: ToolMetadata;
  readonly execute: (args: string) => Promise<string>;
  readonly prepare: (args: string) => PreparedTool;
};

export function withToolDescription(tool: ChatCompletionFunctionTool, description: string | undefined): ChatCompletionFunctionTool {
  return description === undefined ? tool : { ...tool, function: { ...tool.function, description } };
}

export function defineTool<Schema extends z.ZodType>(
  name: string,
  description: string,
  schema: Schema,
  options: ToolOptions,
  run: (args: z.output<Schema>, context?: ToolExecutionContext) => unknown,
): ChatTool {
  const parameters = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  delete parameters.$schema;
  // Arguments are validated with the zod schema. Long regex patterns only add prompt tokens for the model.
  stripPatterns(parameters);
  function prepare(args: string): PreparedTool {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      return { status: 'error', code: 'invalid_args', message: 'Tham số phải là JSON hợp lệ.' };
    }
    const validated = schema.safeParse(parsed);
    if (!validated.success) {
      const fields = [...new Set(validated.error.issues
        .map(issue => issue.path[0])
        .filter((field): field is string => typeof field === 'string' && Object.hasOwn(parameters.properties ?? {}, field)))]
        .slice(0, 4);
      const message = fields.length ? `Tham số không đúng schema. Kiểm tra ${fields.join(', ')}.` : 'Tham số không đúng schema.';
      return { status: 'error', code: 'invalid_args', message };
    }
    return { status: 'ok', args: validated.data, run: context => run(validated.data, context) };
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
        return JSON.stringify(await prepared.run());
      } catch {
        console.warn(`Lỗi công cụ ${name}.`);
        return JSON.stringify({ error: 'Công cụ không lấy được kết quả.' });
      }
    },
  };
}

function stripPatterns(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) stripPatterns(item);
  } else if (value && typeof value === 'object') {
    const node = value as Record<string, unknown>;
    if (typeof node.pattern === 'string' && node.pattern.length > 40) delete node.pattern;
    for (const child of Object.values(node)) stripPatterns(child);
  }
}
