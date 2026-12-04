import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { describeSkill } from './library.js';
import { findSkillByName } from './fs-library.js';
import { directoryDigest, readHubLock, SkillHubError, withHubMutation, writeHubLock } from './hub.js';
import { decodePackageText, parsePackageManifest, verifyPackageManifest } from './package-manifest.js';
import type { PackageFile } from './package-manifest.js';

type StoredSkill = { lock: Record<string, unknown> & { verdict?: string; category?: string }; files: ReadonlyMap<string, Uint8Array> };
type LegacyStore = { listActive(): readonly StoredSkill[]; close(): void };
export type OpenLegacyStore = (path: string, options: { readonly: true }) => LegacyStore;

export type MigratedSkill = {
  name: string;
  identifier: string;
  contentHash: string;
  status: 'written' | 'already-present' | 'already-exported' | 'kept-edited' | 'conflict' | 'invalid';
};

const markerSchema = z.object({ from: z.string(), migratedAt: z.string(), skills: z.array(z.unknown()) });
const exportedRow = z.object({ identifier: z.string(), status: z.enum(['written', 'already-present', 'already-exported', 'kept-edited']) });
export const migrationMarkerPath = (dir: string) => join(dir, '.hub', 'migrated-from-sqlite.json');

export function legacyStorePath(configured = process.env.ALYA_SKILLS_STORE): string {
  return resolve(configured?.trim() || 'data/skills-store.sqlite');
}

function readMigrationMarker(dir: string) {
  try {
    return markerSchema.parse(JSON.parse(readFileSync(migrationMarkerPath(dir), 'utf8')));
  } catch {
    return undefined;
  }
}

export function migrationDone(dir: string): boolean {
  return readMigrationMarker(dir) !== undefined;
}

async function loadLegacyStore(): Promise<OpenLegacyStore> {
  const { openSkillStore } = await import('./store.js') as { openSkillStore: OpenLegacyStore };
  return openSkillStore;
}

/**
 * Export every active skill from the legacy SQLite store into <dir>/<category>/<name>. Each bundle is verified against its
 * stored manifest digest before writing and again on disk. The SQLite file is opened read-only and kept as a backup.
 */
export async function migrateSkillStore(options: {
  dir: string; storePath?: string; openStore?: OpenLegacyStore; now?: () => Date; force?: boolean;
}): Promise<{ status: 'no-store' | 'already-migrated' | 'migrated' | 'incomplete'; skills: MigratedSkill[] }> {
  const { dir } = options;
  const storePath = options.storePath ?? legacyStorePath();
  if (!existsSync(storePath)) return { status: 'no-store', skills: [] };
  if (!options.force && readMigrationMarker(dir)?.from === storePath) return { status: 'already-migrated', skills: [] };
  const openStore = options.openStore ?? await loadLegacyStore();
  return withHubMutation(dir, install => {
    const marker = readMigrationMarker(dir);
    if (!options.force && marker?.from === storePath) return { status: 'already-migrated', skills: [] };
    const hub = readHubLock(dir);
    const exported = new Set(hub.migrated);
    for (const row of marker?.skills ?? []) {
      const parsed = exportedRow.safeParse(row);
      if (parsed.success) exported.add(parsed.data.identifier);
    }
    for (const entry of Object.values(hub.installed)) {
      if (entry.migrated_from) exported.add(entry.identifier);
    }
    if (exported.size !== new Set(hub.migrated).size) writeHubLock(dir, { ...hub, migrated: [...exported] });
    const store = openStore(storePath, { readonly: true });
    const skills: MigratedSkill[] = [];
    try {
      for (const { lock, files } of store.listActive()) {
        if (lock.verdict !== 'clean') continue;
        const { alias, category, scannerVersion: _scanner, verdict: _verdict, allowedCapabilities: _capabilities,
          intentProfile: _profile, ...fields } = lock;
        const packageFiles: PackageFile[] = [...files].map(([path, bytes]) => ({ path, bytes }));
        let identifier = String(fields.canonicalId ?? 'unknown');
        let skillName = identifier;
        try {
          const manifest = verifyPackageManifest(parsePackageManifest(fields), packageFiles);
          identifier = manifest.canonicalId;
          const upstreamName = describeSkill(decodePackageText(files.get('SKILL.md')!)).name;
          skillName = typeof alias === 'string' ? alias : upstreamName;
          const current = readHubLock(dir);
          const existing = current.installed[skillName];
          if (exported.has(identifier)) {
            const target = existing?.identifier === identifier ? join(dir, existing.install_path) : undefined;
            const edited = target && existsSync(target) && directoryDigest(target) !== existing?.content_hash;
            skills.push({ name: skillName, identifier, contentHash: manifest.rawManifestSha256,
              status: edited ? 'kept-edited' : 'already-exported' });
            continue;
          }
          const pin = manifest.commit ?? manifest.resolvedVersion;
          const sameSource = Object.values(current.installed).find(entry => entry.identifier === identifier);
          if (sameSource && (sameSource !== existing || sameSource.pin !== pin || sameSource.content_hash !== manifest.rawManifestSha256)) {
            skills.push({ name: skillName, identifier, contentHash: manifest.rawManifestSha256, status: 'conflict' });
            continue;
          }
          const local = existing ? undefined : findSkillByName(dir, skillName);
          const result = install({
            source: manifest.source, identifier, pin,
            files: packageFiles, installedName: skillName, category: typeof category === 'string' ? category : undefined,
            adoptPath: local === undefined ? undefined : relative(dir, local).split(sep).join('/'),
            license: manifest.checkedLicense,
            author: manifest.author, manifest, expectSha256: manifest.rawManifestSha256, migratedFrom: storePath, now: options.now,
          });
          exported.add(identifier);
          skills.push({ name: skillName, identifier, contentHash: result.entry.content_hash, status: result.changed ? 'written' : 'already-present' });
        } catch (error) {
          if (error instanceof SkillHubError && /already installed from|was edited after install/.test(error.message)) {
            skills.push({ name: skillName, identifier, contentHash: '', status: 'conflict' });
          } else {
            skills.push({ name: skillName, identifier, contentHash: '', status: 'invalid' });
          }
        }
      }
    } finally {
      store.close();
    }
    const complete = skills.every(skill => skill.status !== 'conflict' && skill.status !== 'invalid');
    if (complete) {
      writeFileSync(migrationMarkerPath(dir), `${JSON.stringify({
        from: storePath, migratedAt: (options.now ?? (() => new Date()))().toISOString(), skills,
      }, null, 2)}\n`);
    }
    return { status: complete ? 'migrated' : 'incomplete', skills };
  });
}
