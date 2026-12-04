import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSkillDirectories, loadSkillDirectory } from './fs-library.js';
import { directoryDigest, readHubLock, readSkillDirectory, withHubMutation, writeSkillDirectory } from './hub.js';

/** Skills shipped with Alya and seeded into the runtime directory, like Hermes' bundled skills/. */
export const bundledSkillsRoot = fileURLToPath(new URL('../../skills/', import.meta.url));
/** Official skills that ship with the repository but install only on request. */
export const optionalSkillsRoot = fileURLToPath(new URL('../../optional-skills/', import.meta.url));

export const bundledManifestPath = (dir: string) => join(dir, '.bundled_manifest');
export const noBundledMarker = (dir: string) => join(dir, '.no-bundled-skills');

function readManifest(dir: string): Map<string, string> {
  try {
    return new Map(readFileSync(bundledManifestPath(dir), 'utf8').split(/\r?\n/).flatMap(line => {
      const [name, hash] = line.split(':');
      return name && hash && /^[a-f0-9]{64}$/.test(hash) ? [[name, hash] as const] : [];
    }));
  } catch {
    return new Map();
  }
}

export type BundledSync = { copied: string[]; updated: string[]; kept: string[]; skipped: boolean };

/**
 * Copy bundled skills into the runtime directory. A skill the operator deleted stays deleted, an edited copy is kept, and an
 * untouched copy follows the bundled version. Hub-installed skills and a .no-bundled-skills marker opt out.
 */
export function syncBundledSkills(dir: string, root = bundledSkillsRoot): BundledSync {
  if (existsSync(noBundledMarker(dir))) return { copied: [], updated: [], kept: [], skipped: true };
  return withHubMutation(dir, () => syncLocked(dir, root));
}

function syncLocked(dir: string, root: string): BundledSync {
  const result: BundledSync = { copied: [], updated: [], kept: [], skipped: false };
  if (existsSync(noBundledMarker(dir))) return { ...result, skipped: true };
  mkdirSync(dir, { recursive: true });
  const manifest = readManifest(dir);
  const { installed: hubInstalled, publishing, uninstalled } = readHubLock(dir);
  const hubPaths = new Set([
    ...Object.values(hubInstalled).map(entry => resolve(dir, entry.install_path)),
    ...Object.keys(publishing).map(path => resolve(dir, path)),
  ]);
  const removed = new Set(uninstalled);
  const present = new Map(findSkillDirectories(dir).flatMap(({ directory, category }) => {
    const skill = loadSkillDirectory(directory, category);
    return skill ? [[skill.name, directory] as const] : [];
  }));
  for (const { directory, category } of findSkillDirectories(root)) {
    const skill = loadSkillDirectory(directory, category);
    if (!skill || removed.has(skill.name)) continue;
    const bundledHash = directoryDigest(directory);
    const target = join(dir, category, directory.split(sep).at(-1)!);
    const current = present.get(skill.name);
    if (Object.hasOwn(hubInstalled, skill.name) || hubPaths.has(resolve(target)) ||
        (current && hubPaths.has(resolve(current)))) {
      // Hub-managed, but remember the name so an uninstall counts as a deletion and is not re-seeded.
      if (!manifest.has(skill.name)) manifest.set(skill.name, bundledHash);
      continue;
    }
    if (!current) {
      if (manifest.has(skill.name)) continue;
      if (existsSync(target)) {
        result.kept.push(skill.name);
        continue;
      }
      writeSkillDirectory(dir, target, readSkillDirectory(directory), bundledHash);
      manifest.set(skill.name, bundledHash);
      result.copied.push(skill.name);
      continue;
    }
    const currentHash = directoryDigest(current);
    if (currentHash === bundledHash) {
      manifest.set(skill.name, bundledHash);
    } else if (manifest.get(skill.name) === currentHash) {
      writeSkillDirectory(dir, current, readSkillDirectory(directory), bundledHash);
      manifest.set(skill.name, bundledHash);
      result.updated.push(skill.name);
    } else {
      result.kept.push(skill.name);
    }
  }
  writeFileSync(bundledManifestPath(dir), [...manifest].sort(([a], [b]) => a.localeCompare(b))
    .map(([name, hash]) => `${name}:${hash}\n`).join(''));
  return result;
}
