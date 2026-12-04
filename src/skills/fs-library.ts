import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { describeSkill } from './library.js';
import type { LibrarySkill, SkillLibrary } from './library.js';
import { parseHubLock, readHubLockText } from './hub-lock.js';
import type { HubLock } from './hub-lock.js';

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

/** Runtime linked files, skipping hidden entries and links and limiting discovery depth. */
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
        for (const skill of discoverSkills(root, dirs)) {
          if (!byName.has(skill.name)) byName.set(skill.name, skill);
        }
      }
      return [...byName.values()];
    },
  };
}

const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const relativeSkillPath = (root: string, dir: string) => pathKey(relative(root, dir).split(sep).join('/'));

function installedNames(lock: HubLock): Map<string, string> {
  return new Map(Object.entries(lock.installed).map(([name, entry]) => [pathKey(entry.install_path), name]));
}

function sameLock(root: string, snapshot: string | undefined): boolean {
  try {
    return readHubLockText(root) === snapshot;
  } catch {
    return false;
  }
}

function matchesInstall(owner: string, path: string, canonical: string, relativePath: string) {
  const key = pathKey(path);
  if (relativePath === key || relativePath.startsWith(`${key}/`)) return true;
  try {
    const target = pathKey(realpathSync(join(owner, path)));
    return canonical === target || canonical.startsWith(target + sep);
  } catch {
    return false;
  }
}

function provenance(root: string, roots: readonly string[], directory: string, snapshot: string | undefined, lock: HubLock) {
  try {
    const canonical = realpathSync(directory);
    const canonicalKey = pathKey(canonical);
    const owners = new Set(roots.map(owner => resolve(owner)));
    for (let parent = dirname(canonical); ; parent = dirname(parent)) {
      owners.add(parent);
      if (dirname(parent) === parent) break;
    }
    const snapshots = new Map([[root, snapshot]]);
    let installedName: string | undefined;
    for (const owner of owners) {
      const local = owner === resolve(root);
      const text = local ? snapshot : readHubLockText(owner);
      const ownerLock = local ? lock : parseHubLock(text);
      snapshots.set(owner, text);
      const path = relativeSkillPath(owner, local ? directory : canonical);
      if (Object.keys(ownerLock.publishing).some(target => matchesInstall(owner, target, canonicalKey, path))) return;
      for (const [name, entry] of Object.entries(ownerLock.installed)) {
        if (!matchesInstall(owner, entry.install_path, canonicalKey, path)) continue;
        // Only the installed entrypoint is a skill, even when discovery starts inside the package.
        if (path !== pathKey(entry.install_path) && canonicalKey !== pathKey(realpathSync(join(owner, entry.install_path)))) return;
        installedName ??= name;
      }
    }
    return { canonical, installedName, unchanged: () => [...snapshots].every(([owner, text]) => sameLock(owner, text)) };
  } catch {
    return undefined;
  }
}

/** Every writer changes the lock revision before publishing hub files, and again after committing their provenance. */
function discoverSkills(root: string, roots: readonly string[]): LibrarySkill[] {
  let snapshot: string | undefined;
  let lock: HubLock;
  try {
    snapshot = readHubLockText(root);
    lock = parseHubLock(snapshot);
  } catch {
    return [];
  }
  const bundled = bundledNamesIn(join(root, '.bundled_manifest'));
  const skills: LibrarySkill[] = [];
  for (const { directory, category } of findSkillDirectories(root)) {
    const origin = provenance(root, roots, directory, snapshot, lock);
    if (!origin) continue;
    const { canonical, installedName, unchanged } = origin;
    const source = installedName ? 'hub' : bundled.has(directory.split(sep).at(-1)!) ? 'bundled' : 'local';
    const skill = loadSkillDirectory(canonical, category, source);
    if (!skill || !unchanged()) continue;
    skills.push({ ...skill, name: installedName ?? skill.name, read(path) {
      const content = skill.read(path);
      return unchanged() ? content : undefined;
    } });
  }
  return sameLock(root, snapshot) ? skills : [];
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
  const lock = parseHubLock(readHubLockText(root));
  const hubNames = installedNames(lock);
  const pending = new Set(Object.keys(lock.publishing).map(pathKey));
  return findSkillDirectories(root).find(({ directory, category }) => {
    const path = relativeSkillPath(root, directory);
    if (pending.has(path)) return false;
    const installedName = hubNames.get(path);
    return (installedName ?? loadSkillDirectory(directory, category)?.name) === name;
  })?.directory;
}
