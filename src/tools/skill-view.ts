import { z } from 'zod';
import type { Skill } from '../skills/catalog.js';
import { defineTool } from './definition.js';

export function defineSkillViewTool(skills: readonly Skill[]) {
  const names = skills.map(skill => skill.name);
  return defineTool('skill_view', 'Nạp hướng dẫn của một skill trong danh mục cho lượt hiện tại.',
    z.strictObject({ name: z.enum(names) }), {
      turns: ['discord'],
      permissions: [],
      effects: ['read'],
      resultLimitBytes: 16 * 1024,
    },
    ({ name }) => {
      const skill = skills.find(skill => skill.name === name)!;
      return { name: skill.name, description: skill.description, content: skill.body };
    });
}
