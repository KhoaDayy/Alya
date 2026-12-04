import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join, relative, resolve, sep } from 'node:path';
import { describeSkill } from './library.js';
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
/**
 * Relative POSIX paths of the regular files inside a skill directory, skipping links. The runtime hides dotfiles; digests
 * include them so an installed package that ships one still matches its manifest.
 */
export function listSkillFiles(directory: string, options: { includeHidden?: boolean } = {}): string[] {
  const files: string[] = [];
  const walk = (current: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if ((hidden(entry.name) && !(options.includeHidden && entry.name !== '.git')) || files.length >= skillFileLimits.files) continue;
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
export function loadSkillDirectory(
  directory: string, category: string, source: LibrarySkill['source'] = 'local',
): LibrarySkill | undefined {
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
    source,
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
        const hubNames = installedNames(root);
        const bundledNames = bundledNamesIn(join(root, '.bundled_manifest'));
        for (const { directory, category } of findSkillDirectories(root)) {
          const name = directory.split(sep).at(-1)!;
          const installedName = hubNames.get(relative(root, directory).split(sep).join('/'));
          const source = installedName ? 'hub' : bundledNames.has(name) ? 'bundled' : 'local';
          const skill = loadSkillDirectory(directory, category, source);
          if (!skill) continue;
          const visibleName = installedName ?? skill.name;
          if (!byName.has(visibleName)) byName.set(visibleName, { ...skill, name: visibleName });
        }
      }
      return [...byName.values()];
    },
  };
}

/** Map installed paths to hub names. Read leniently: a missing or unreadable lock lists nothing. */
function installedNames(root: string): Map<string, string> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(root, '.hub', 'lock.json'), 'utf8'));
    const installed = value && typeof value === 'object' && 'installed' in value ? (value as { installed: unknown }).installed : undefined;
    const names = new Map<string, string>();
    if (installed && typeof installed === 'object') {
      for (const [name, entry] of Object.entries(installed)) {
        if (entry && typeof entry.install_path === 'string') names.set(entry.install_path, name);
      }
    }
    return names;
  } catch {
    return new Map();
  }
}

function bundledNamesIn(path: string): Set<string> {
  try {
    return new Set(readFileSync(path, 'utf8').split(/\r?\n/).map(line => line.split(':')[0]!).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** The directory of a skill with this installed name or, for unmanaged skills, its frontmatter name. */
export function findSkillByName(root: string, name: string): string | undefined {
  const hubNames = installedNames(root);
  return findSkillDirectories(root).find(({ directory, category }) => {
    const installedName = hubNames.get(relative(root, directory).split(sep).join('/'));
    return (installedName ?? loadSkillDirectory(directory, category)?.name) === name;
  })?.directory;
}
