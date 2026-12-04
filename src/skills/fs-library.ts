import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join, relative, resolve, sep } from 'node:path';
import { describeSkill } from './external-store.js';
import type { LibrarySkill, SkillLibrary } from './library.js';

export const skillFileLimits = Object.freeze({ fileBytes: 1024 * 1024, files: 256, depth: 4 });

/** The runtime skills directory, the source of truth like ~/.hermes/skills. */
export function skillsDir(configured = process.env.ALYA_SKILLS_DIR): string {
  return resolve(configured?.trim() || 'data/skills');
}

/** Extra read-only skill directories, separated like PATH. The local directory wins on a name conflict. */
export function externalSkillDirs(configured = process.env.ALYA_SKILLS_EXTERNAL_DIRS): string[] {
  return (configured ?? '').split(delimiter).map(entry => entry.trim()).filter(Boolean).map(entry => resolve(entry));
}

const hidden = (name: string) => name.startsWith('.') || name === 'node_modules';
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Read a text file. Missing, oversized and binary files read as undefined. */
export function readSkillText(path: string): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > skillFileLimits.fileBytes) return;
    const text = decoder.decode(readFileSync(path));
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Relative POSIX paths of the regular files inside a skill directory, skipping hidden entries and links. */
export function listSkillFiles(directory: string): string[] {
  const files: string[] = [];
  const walk = (current: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (hidden(entry.name) || files.length >= skillFileLimits.files) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory() && depth < skillFileLimits.depth) walk(path, depth + 1);
      else if (entry.isFile()) files.push(relative(directory, path).split(sep).join('/'));
    }
  };
  walk(directory, 0);
  return files;
}

/** Find skill directories: <root>/<category>/<name>/SKILL.md, or <root>/<name>/SKILL.md for the general category. */
export function findSkillDirectories(root: string): { directory: string; category: string }[] {
  const found: { directory: string; category: string }[] = [];
  const children = (directory: string) => {
    try {
      return readdirSync(directory, { withFileTypes: true })
        .filter(entry => !hidden(entry.name) && (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(join(directory, entry.name)))))
        .map(entry => entry.name).sort();
    } catch {
      return [];
    }
  };
  for (const first of children(root)) {
    const directory = join(root, first);
    if (existsSync(join(directory, 'SKILL.md'))) {
      found.push({ directory, category: 'general' });
      continue;
    }
    for (const second of children(directory)) {
      if (existsSync(join(directory, second, 'SKILL.md'))) found.push({ directory: join(directory, second), category: first });
    }
  }
  return found;
}

function isDirectory(path: string) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const categoryName = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/u;

/** Load one skill directory. Returns undefined when SKILL.md is missing or its frontmatter is invalid. */
export function loadSkillDirectory(directory: string, category: string): LibrarySkill | undefined {
  const entry = readSkillText(join(directory, 'SKILL.md'));
  if (entry === undefined) return;
  let described: { name: string; description: string };
  try {
    described = describeSkill(entry);
  } catch {
    return;
  }
  const files = listSkillFiles(directory).filter(path => path !== 'SKILL.md');
  return {
    ...described,
    category: categoryName.test(category) ? category : 'general',
    digest: createHash('sha256').update(entry).digest('hex'),
    files,
    read(path: string) {
      if (path !== 'SKILL.md' && !files.includes(path)) return;
      const target = resolve(directory, path);
      if (!target.startsWith(resolve(directory) + sep)) return;
      // Never follow a link out of the skill directory.
      try {
        if (lstatSync(target).isSymbolicLink()) return;
      } catch {
        return;
      }
      return path === 'SKILL.md' ? readSkillText(target) ?? entry : readSkillText(target);
    },
  };
}

/** Every skill in the local directory, then the external directories. The first directory to define a name wins. */
export function openFileSkills(options: { dir?: string; external?: readonly string[] } = {}): SkillLibrary & { dirs: string[] } {
  const dirs = [options.dir ?? skillsDir(), ...(options.external ?? externalSkillDirs())];
  return {
    dirs,
    list() {
      const byName = new Map<string, LibrarySkill>();
      for (const root of dirs) {
        for (const { directory, category } of findSkillDirectories(root)) {
          const skill = loadSkillDirectory(directory, category);
          if (skill && !byName.has(skill.name)) byName.set(skill.name, skill);
        }
      }
      return [...byName.values()];
    },
  };
}
