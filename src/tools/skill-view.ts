import { z } from 'zod';
import type { Skill } from '../skills/catalog.js';
import { defineTool } from './definition.js';

export function defineSkillViewTool(skills: readonly Skill[]) {
  const byName = new Map(skills.map(skill => [skill.name, skill]));
  return defineTool('skill_view', 'Nạp hướng dẫn của một skill trong danh mục cho lượt hiện tại.',
    z.strictObject({ name: z.enum([...byName.keys()]) }), {
      turns: ['discord'],
      permissions: [],
      effects: ['read'],
      // The bundled Translate instructions are about 28 KiB before JSON serialization.
      resultLimitBytes: 48 * 1024,
    },
    ({ name }) => {
      const skill = byName.get(name)!;
      return { name: skill.name, description: skill.description, content: skill.body };
    });
}
