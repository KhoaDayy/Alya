import { lstatSync, readdirSync, readFileSync } from 'node:fs';

const root = new URL('../../skills/', import.meta.url);
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export type Skill = { name: string; description: string; body: string; requires?: string };
export const catalog = new Map<string, Skill>();

for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!entry.isDirectory() || !slug.test(entry.name)) continue;
  const file = new URL(`${entry.name}/SKILL.md`, root);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
  const parsed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(readFileSync(file, 'utf8'));
  const [, frontmatter, content] = parsed ?? [];
  if (!frontmatter || !content) continue;
  const name = /^name: (.+)$/m.exec(frontmatter)?.[1]?.trim();
  const description = /^description: (.+)$/m.exec(frontmatter)?.[1]?.trim();
  const requires = /^requires_tool: (.+)$/m.exec(frontmatter)?.[1]?.trim();
  const body = content.trim();
  if (name !== entry.name || !description || !body) continue;
  catalog.set(name, { name, description, body, requires });
}
