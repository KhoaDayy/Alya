import { toolError } from '../llm/tool-dispatch.js';
import { selectExternalSkill, type ExternalSkills, type ExternalSkillScope } from '../skills/external-catalog.js';
import type { ToolDispatchEvent, ToolResultFormatter } from '../tools/contracts.js';
import { formatToolResult } from '../tools/result-budget.js';
import { defineSkillViewTool } from '../tools/skill-view.js';

export function asksForChannelRecap(text: string): boolean {
  return /(?:tóm tắt|tổng kết|điểm lại|recap|summarize).{0,45}(?:kênh|server|channel|chat gần đây|tin nhắn (?:gần đây|hôm nay|hôm qua))/iu.test(text);
}

function requestText(text: string) {
  return text.normalize('NFKC').trim().replace(/^(?:(?:alya|hãy|nhờ|cậu|please)[\s,]+)+/iu, '');
}

const explicitSkill = /^(?:dùng|nạp|áp dụng|use|load) (?:skill|kỹ năng)\s+`?([\p{L}\p{N}-]+)/iu;

export function createTurnSkills(input: {
  config: ExternalSkills; scope: ExternalSkillScope; text: string; toolAvailable: (name: string) => boolean;
}) {
  const { config, scope, text, toolAvailable } = input;
  const normalized = requestText(text);
  const explicit = explicitSkill.exec(normalized);
  if (explicit && /^[^`\s:,.!?]/u.test(normalized.slice(explicit[0].length))) return;
  const intent = explicit ? normalized.slice(explicit[0].length).replace(/^[`\s:,.]+/u, '') : normalized;
  const skill = selectExternalSkill(config, scope, intent, explicit?.[1]?.toLowerCase(), toolAvailable);
  if (!skill) return;
  const delivered = new Set<string>();
  const verified = new Set<string>();
  const opened = () => delivered.has('SKILL.md');
  const format: ToolResultFormatter = input => {
    if (input.toolName !== 'skill_view' || input.result.status !== 'ok') return formatToolResult(input);
    const content = JSON.stringify(input.result);
    const bytes = Buffer.byteLength(content);
    const failure = !skill.isActive() ? toolError('unavailable') :
      bytes > Math.min(input.resultLimitBytes, input.remainingTurnBytes) ? toolError('result_budget_exceeded') : undefined;
    if (failure) return { ...formatToolResult({ ...input, result: failure }), failure };
    const { data } = input.result;
    const path = data && typeof data === 'object' && 'file_path' in data ? data.file_path : undefined;
    delivered.add(typeof path === 'string' ? path : 'SKILL.md');
    return { content, bytes, truncated: false };
  };
  return {
    index: `## Skills\n- ${skill.alias}: ${skill.description}`,
    tool: defineSkillViewTool({
      name: skill.alias,
      open(filePath) {
        if (!skill.isActive()) return toolError('unavailable');
        if (delivered.has(filePath ?? 'SKILL.md') || (filePath !== undefined && (!opened() || !skill.canReadReference(filePath)))) {
          return toolError('denied');
        }
        try {
          const content = skill.read(filePath);
          if (content === undefined || !skill.isActive()) return toolError('unavailable');
          return { status: 'ok', data: { name: skill.alias, file_path: filePath, content } };
        } catch {
          return toolError('blocked');
        }
      },
    }),
    external: {
      alias: skill.alias,
      digest: skill.rawManifestSha256,
      instructions: skill.instructions,
      isActive: skill.isActive,
      allowsTool: (name: string) => skill.allowedTools.has(name),
      isToolAllowed: (name: string) => name === 'skill_view' || (opened() && skill.allowedTools.has(name) && toolAvailable(name)),
      format,
      onDispatch(event: ToolDispatchEvent) {
        if (event.toolName && event.status !== 'error') verified.add(event.toolName);
      },
      canAnswer: () => opened() && [...skill.requiredTools].every(name => verified.has(name)),
    },
  };
}
