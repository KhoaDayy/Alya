import type { ToolEffect, ToolPermission, ToolTurnKind } from './contracts.js';
import type { ChatTool } from './definition.js';

const allowedEffects: Record<ToolTurnKind, readonly ToolEffect[]> = {
  discord: ['read', 'write', 'billable'],
  heartbeat: ['read'],
};

type RegistrationStatus = 'available' | 'unavailable' | 'denied' | 'wrong_turn';
type Registration = Pick<ChatTool, 'schema' | 'metadata'> & { readonly status: RegistrationStatus };

export function createToolRegistry(
  kind: ToolTurnKind,
  tools: readonly ChatTool[],
  permissions: ReadonlySet<ToolPermission> = new Set(),
) {
  const entries = new Map<string, Registration>();
  const available = new Map<string, ChatTool>();

  function statusOf(metadata: ChatTool['metadata']): RegistrationStatus {
    if (!metadata.turns.includes(kind) || !metadata.effects.every(effect => allowedEffects[kind].includes(effect))) {
      return 'wrong_turn';
    }
    if (!metadata.permissions.every(permission => permissions.has(permission))) return 'denied';
    return metadata.availability.status;
  }

  function register(tool: ChatTool): void {
    const { name } = tool.definition.function;
    const { metadata } = tool;
    if (entries.has(name)) throw new Error(`Công cụ đã tồn tại: ${name}`);

    const status = statusOf(metadata);
    entries.set(name, { schema: tool.schema, metadata, status });
    if (status === 'available') available.set(name, tool);
  }

  for (const tool of tools) register(tool);
  return {
    kind,
    register,
    entry: (name: string) => entries.get(name),
    status: (name: string) => {
      const entry = entries.get(name);
      return entry && statusOf(entry.metadata);
    },
    get: (name: string) => available.get(name),
    names: (): ReadonlySet<string> => new Set(available.keys()),
    get definitions() { return [...available.values()].map(tool => tool.definition); },
  };
}

export type ToolRegistry = ReturnType<typeof createToolRegistry>;
