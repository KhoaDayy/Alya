import type { ChatTool } from './definition.js';

export function createToolRegistry(tools: readonly ChatTool[]) {
  const registry = new Map<string, ChatTool>();
  for (const tool of tools) {
    const { name } = tool.definition.function;
    if (registry.has(name)) throw new Error(`Công cụ đã tồn tại: ${name}`);
    registry.set(name, tool);
  }

  return {
    definitions: [...registry.values()].map(tool => tool.definition),
    get: (name: string) => registry.get(name),
  };
}
