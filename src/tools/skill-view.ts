import { z } from 'zod';
import { loadSkillInstructions, type Skill } from '../skills/catalog.js';
import { defineTool } from './definition.js';

export function defineSkillViewTool(skills: readonly Skill[]) {
  const byName = new Map(skills.map(skill => [skill.name, skill]));
  return defineTool('skill_view', 'Nạp hướng dẫn của một skill trong danh mục cho lượt hiện tại.',
    z.strictObject({ name: z.enum([...byName.keys()]) }), {
      turns: ['discord'],
      permissions: [],
      effects: ['read'],
      // Leave room for the largest supported Markdown file and its JSON envelope.
      resultLimitBytes: 48 * 1024,
    },
    async ({ name }, context) => {
      const skill = byName.get(name)!;
      return { name: skill.name, description: skill.description, content: await loadSkillInstructions(skill, context?.signal) };
    });
}
