import { toolError } from '../llm/tool-dispatch.js';
import { listExternalSkills, type ExternalSkills, type ExternalSkillScope } from '../skills/external-catalog.js';
import type { ToolDispatchEvent, ToolResultFormatter } from '../tools/contracts.js';
import { formatToolResult } from '../tools/result-budget.js';
import { defineSkillViewTool } from '../tools/skill-view.js';

export function asksForChannelRecap(text: string): boolean {
  return /(?:tóm tắt|tổng kết|điểm lại|recap|summarize).{0,45}(?:kênh|server|channel|chat gần đây|tin nhắn (?:gần đây|hôm nay|hôm qua))/iu.test(text);
}

export function createTurnSkills(input: {
  config: ExternalSkills; scope: ExternalSkillScope; text: string; replyText?: string; toolAvailable: (name: string) => boolean;
}) {
  const { config, scope, text, replyText, toolAvailable } = input;
  const candidates = listExternalSkills(config, scope, { text, replyText }, toolAvailable)
    .sort((a, b) => a.category.localeCompare(b.category) || a.alias.localeCompare(b.alias));
  if (!candidates.length) return;

  const byName = new Map(candidates.map(skill => [skill.alias, skill]));
  const categories = new Map<string, string[]>();
  for (const { category, alias, description } of candidates) {
    const entries = categories.get(category) ?? [];
    entries.push(`- ${alias}: ${description}`);
    categories.set(category, entries);
  }
  const index = ['## Skills', '<available_skills>', ...[...categories].flatMap(([category, entries]) =>
    [`${category}:`, ...entries]), '</available_skills>'].join('\n');

  let selected: typeof candidates[number] | undefined;
  const delivered = new Set<string>();
  const verified = new Set<string>();
  const opened = () => delivered.has('SKILL.md');

  const format: ToolResultFormatter = input => {
    if (input.toolName !== 'skill_view' || input.result.status !== 'ok' || !selected) return formatToolResult(input);
    const content = JSON.stringify(input.result);
    const bytes = Buffer.byteLength(content);
    const failure = !selected.isActive() ? toolError('unavailable') :
      bytes > Math.min(input.resultLimitBytes, input.remainingTurnBytes) ? toolError('result_budget_exceeded') : undefined;
    if (failure) return { ...formatToolResult({ ...input, result: failure }), failure };
    const { data } = input.result;
    const path = data && typeof data === 'object' && 'file_path' in data ? data.file_path : undefined;
    delivered.add(typeof path === 'string' ? path : 'SKILL.md');
    return { content, bytes, truncated: false };
  };

  return {
    index,
    tool: defineSkillViewTool([...byName.keys()], (name, filePath) => {
      const skill = byName.get(name);
      if (!skill || (selected && selected !== skill) || delivered.has(filePath ?? 'SKILL.md') ||
          (filePath !== undefined && (!opened() || !skill.references.includes(filePath)))) return toolError('denied');
      if (!skill.isActive()) return toolError('unavailable');
      selected = skill;
      try {
        const content = skill.read(filePath);
        if (content === undefined || !skill.isActive()) return toolError('unavailable');
        return {
          status: 'ok',
          data: {
            name, file_path: filePath, content,
            instructions: filePath === undefined ? skill.instructions : undefined,
            references: filePath === undefined && skill.references.length ? skill.references : undefined,
          },
        };
      } catch {
        return toolError('blocked');
      }
    }),
    get selectedDigest() { return selected?.rawManifestSha256; },
    isActive: () => selected?.isActive() ?? true,
    isToolAllowed: (name: string) => !selected || name === 'skill_view' ||
      (opened() && selected.allowedTools.has(name) && toolAvailable(name)),
    format,
    onDispatch(event: ToolDispatchEvent) {
      if (selected && event.toolName && event.status !== 'error') verified.add(event.toolName);
    },
    canAnswer: () => !selected || (opened() && [...selected.requiredTools].every(name => verified.has(name))),
  };
}
