import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import Database from 'better-sqlite3';
import { validateExternalSkillFrontmatter } from './catalog.js';
import { describeSkill } from './library.js';
import { findSkillByName, loadSkillDirectory } from './fs-library.js';
import { hubCategory, hubLockPath, hubName, parseHubLock, readHubLockText, writeHubLock } from './hub-lock.js';
import type { HubLock, HubLockEntry } from './hub-lock.js';
import { decodePackageText, normalizePackagePath, PACKAGE_LIMITS, packageContentDigest, sha256, verifyPackageManifest } from './package-manifest.js';
import type { PackageFile, PackageManifest, SkillPackage } from './package-manifest.js';
import { scanSkillPackage, scannerVersion, skillCapabilities } from './static-scan.js';
import type { ScanFinding } from './static-scan.js';

export class SkillHubError extends Error {
  constructor(message: string, readonly findings: readonly ScanFinding[] = []) {
    super(message);
  }
}

export { hubLockPath, writeHubLock } from './hub-lock.js';
export type { HubLock, HubLockEntry } from './hub-lock.js';

/** Read <skills dir>/.hub/lock.json. A missing lock is empty; a corrupt lock is an error. */
export function readHubLock(dir: string): HubLock {
  try {
    return parseHubLock(readHubLockText(dir));
  } catch {
    throw new SkillHubError(`The skill hub lock is invalid: ${hubLockPath(dir)}`);
  }
}

/** Read the package inventory independently of the runtime linked-file discovery limits. */
export function readSkillDirectory(directory: string): PackageFile[] {
  const files: PackageFile[] = [];
  let totalBytes = 0;
  function walk(current: string) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const target = join(current, entry.name);
      const path = normalizePackagePath(relative(directory, target).split(sep).join('/'));
      if (entry.isDirectory()) {
        walk(target);
        continue;
      }
      const size = statSync(target).size;
      if (files.length >= PACKAGE_LIMITS.fileCount || size > PACKAGE_LIMITS.fileBytes || totalBytes + size > PACKAGE_LIMITS.totalBytes) {
        throw new SkillHubError('Skill directory exceeds package limits.');
      }
      const bytes = readFileSync(target);
      totalBytes += bytes.byteLength;
      files.push({ path, bytes });
    }
  }
  walk(directory);
  return files;
}

export function directoryDigest(directory: string): string {
  return packageContentDigest(readSkillDirectory(directory));
}

function inside(root: string, path: string) {
  return resolve(path).startsWith(resolve(root) + sep);
}

/** Write files into a staging directory, verify them on disk, then swap the staged copy into place. */
export function writeSkillDirectory(
  dir: string, target: string, files: readonly PackageFile[], expectedDigest: string,
  publication?: { before: () => void; backup: string },
): void {
  if (!inside(dir, target)) throw new SkillHubError('The skill path leaves the skills directory.');
  const staging = join(dir, '.hub', 'staging', randomUUID());
  try {
    for (const { path, bytes } of files) {
      const destination = join(staging, ...path.split('/'));
      if (!inside(staging, destination)) throw new SkillHubError('A skill file path leaves its directory.');
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, bytes);
    }
    if (directoryDigest(staging) !== expectedDigest) throw new SkillHubError('Written skill files do not match the verified digest.');
    mkdirSync(dirname(target), { recursive: true });
    publication?.before();
    const previous = existsSync(target) ? publication?.backup ?? `${staging}.old` : undefined;
    if (previous) renameSync(target, previous);
    try {
      renameSync(staging, target);
    } catch (error) {
      if (previous) renameSync(previous, target);
      throw error;
    }
    if (previous && !publication) rmSync(previous, { recursive: true, force: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function installationBackup(dir: string, installPath: string): string {
  return join(dir, '.hub', 'staging', `${sha256(Buffer.from(installPath))}.old`);
}

function packageName(files: readonly PackageFile[], directoryName?: string): string {
  const entry = files.find(file => file.path === 'SKILL.md');
  try {
    if (!entry) throw new Error('missing');
    const text = decodePackageText(entry.bytes);
    validateExternalSkillFrontmatter(text, directoryName);
    return describeSkill(text).name;
  } catch {
    throw new SkillHubError('Invalid Agent Skills frontmatter. SKILL.md needs a valid name matching the skill directory and a description.');
  }
}

/** Run the static scanner. Skills never grant tools, so declared tool needs are informational. */
export function scanSkillFiles(files: readonly PackageFile[], registryVerdict?: string | null) {
  const scan = scanSkillPackage(new Map(files.map(file => [file.path, file.bytes])), {
    allowedCapabilities: skillCapabilities, registryVerdict: registryVerdict ?? undefined,
  });
  if (scan.verdict !== 'passed') {
    throw new SkillHubError('The static scan quarantined this skill. Review the findings before installing it.', scan.findings);
  }
  return scan;
}

type InstallInput = {
  dir: string;
  source: string;
  identifier: string;
  pin: string | null;
  files: readonly PackageFile[];
  directoryName?: string;
  installedName?: string;
  category?: string;
  license?: string | null;
  author?: string | null;
  manifest?: PackageManifest;
  registryVerdict?: string | null;
  expectSha256?: string;
  migratedFrom?: string;
  adoptPath?: string;
  operation?: 'install' | 'update';
  /** Replace a hub skill whose files were edited since install. Without it the edit is kept and the install fails. */
  force?: boolean;
  now?: () => Date;
};

export class SkillModifiedError extends SkillHubError {}

/** SQLite supplies a cross-process writer lock that the OS releases if the process exits. Skill data stays in files. */
export function withHubMutation<T>(
  dir: string, run: (install: (input: Omit<InstallInput, 'dir'>) => ReturnType<typeof installLocked>) => T,
): T {
  const path = join(dir, '.hub', 'operations.sqlite');
  mkdirSync(dirname(path), { recursive: true });
  const mutex = new Database(path, { timeout: 5_000 });
  try {
    return mutex.transaction(() => run(input => installLocked({ ...input, dir }))).immediate();
  } finally {
    mutex.close();
  }
}

/** Install verified files into <dir>/<category>/<name> and record them in .hub/lock.json. */
export function installSkillFiles({ dir, ...input }: InstallInput) {
  return withHubMutation(dir, install => install(input));
}

function installLocked(input: InstallInput): { name: string; entry: HubLockEntry; changed: boolean } {
  const { dir, files } = input;
  const upstreamName = packageName(files, input.directoryName);
  const installedName = hubName.safeParse(input.installedName ?? upstreamName);
  if (!installedName.success) throw new SkillHubError('Invalid installed skill name.');
  const skillName = installedName.data;
  const contentHash = packageContentDigest(files);
  if (input.expectSha256 && input.expectSha256 !== contentHash) {
    throw new SkillHubError(`The fetched skill digest ${contentHash} does not match --expect-sha256.`);
  }
  scanSkillFiles(files, input.registryVerdict);
  const skillCategory = hubCategory.safeParse(input.category ?? 'general');
  if (!skillCategory.success) throw new SkillHubError('Invalid category name.');
  const lock = readHubLock(dir);
  const current = lock.installed[skillName];
  if (input.operation === 'update' && !current) throw new SkillHubError(`${input.identifier} is no longer installed.`);
  if (input.operation === 'install' && Object.values(lock.installed).some(entry => entry.identifier === input.identifier)) {
    throw new SkillHubError(`${input.identifier} is already installed. Use update to change its pin.`);
  }
  if (current && current.identifier !== input.identifier) {
    throw new SkillHubError(`Skill ${skillName} is already installed from ${current.identifier}.`);
  }
  const installPath = current?.install_path ?? input.adoptPath ?? `${skillCategory.data}/${skillName}`;
  const target = join(dir, ...installPath.split('/'));
  if (!inside(dir, target)) throw new SkillHubError('The skill path leaves the skills directory.');
  const parent = dirname(target);
  if (resolve(parent) !== resolve(dir) && existsSync(join(parent, 'SKILL.md'))) {
    throw new SkillHubError(`Skill ${skillName} is already installed from a directory layout that masks nested skills. Choose another category.`);
  }
  const pending = lock.publishing[installPath];
  if (pending && (pending.identifier !== input.identifier || pending.content_hash !== contentHash)) {
    throw new SkillHubError(`Skill ${skillName} has an unfinished install. Retry that package and pin first.`);
  }
  const existing = findSkillByName(dir, skillName);
  if (!current && existing && (!(pending || input.adoptPath) || resolve(existing) !== resolve(target))) {
    throw new SkillHubError(`A local skill named ${skillName} already exists. Remove or rename it before installing.`);
  }
  const onDisk = existsSync(target) ? directoryDigest(target) : undefined;
  if (input.adoptPath && (onDisk !== contentHash || realpathSync(target) !== join(realpathSync(dir), installPath))) {
    throw new SkillHubError(`Skill ${skillName} is already installed from another directory entry.`);
  }
  if (!current && onDisk !== undefined && onDisk !== contentHash && onDisk !== pending?.content_hash) {
    throw new SkillHubError(`Skill ${skillName} is already installed from another directory entry.`);
  }
  const changed = onDisk !== contentHash;
  if (changed && current && onDisk !== undefined && onDisk !== current.content_hash && onDisk !== pending?.content_hash && !input.force) {
    throw new SkillModifiedError(`Skill ${skillName} was edited after install. Keep the edit, or pass --force to replace it.`);
  }
  if (changed) {
    const backup = installationBackup(dir, installPath);
    if (!pending) rmSync(backup, { recursive: true, force: true });
    else if (onDisk !== undefined && existsSync(backup)) {
      throw new SkillHubError(`Skill ${skillName} changed during publication. Keep the backup and resolve the edited copy before retrying.`);
    }
    writeSkillDirectory(dir, target, files, contentHash, {
      backup,
      before: () => writeHubLock(dir, {
        ...lock, publishing: { ...lock.publishing, [installPath]: { identifier: input.identifier, content_hash: contentHash } },
      }),
    });
  }
  const now = (input.now ?? (() => new Date()))().toISOString();
  const entry: HubLockEntry = {
    source: input.source,
    identifier: input.identifier,
    pin: input.pin,
    category: current?.category ?? (input.adoptPath && !input.adoptPath.includes('/') ? 'general' : skillCategory.data),
    install_path: installPath,
    upstream_name: upstreamName,
    content_hash: contentHash,
    scan_verdict: 'clean',
    scanner: `alya-static-v${scannerVersion}`,
    license: input.license ?? null,
    author: input.author ?? null,
    installed_at: current?.installed_at ?? now,
    updated_at: changed || !current ? now : current.updated_at,
    ...(input.migratedFrom ?? current?.migrated_from ? { migrated_from: input.migratedFrom ?? current?.migrated_from } : {}),
    files: files.map(({ path, bytes }) => ({ path, byteLength: bytes.byteLength, sha256: sha256(bytes) }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    ...(input.manifest ? { manifest: input.manifest } : {}),
  };
  const migrated = input.migratedFrom ? [...lock.migrated, input.identifier] : lock.migrated;
  const { [installPath]: _published, ...publishing } = lock.publishing;
  const uninstalled = lock.uninstalled.filter(name => name !== skillName);
  writeHubLock(dir, { ...lock, installed: { ...lock.installed, [skillName]: entry }, migrated, publishing, uninstalled });
  rmSync(installationBackup(dir, installPath), { recursive: true, force: true });
  return { name: skillName, entry, changed };
}

/** Install a package fetched by a pinned source adapter. */
export function installSkillPackage(
  dir: string, pkg: SkillPackage,
  options: Pick<InstallInput, 'installedName' | 'category' | 'expectSha256' | 'force' | 'now' | 'operation'> = {},
) {
  const manifest = verifyPackageManifest(pkg.manifest, pkg.files);
  const directoryName = (manifest.subdir && manifest.subdir !== '.' ? manifest.subdir : manifest.canonicalId).split(/[/:]/).at(-1);
  return installSkillFiles({
    dir, source: manifest.source, identifier: manifest.canonicalId, pin: manifest.commit ?? manifest.resolvedVersion,
    ...options, files: pkg.files, directoryName,
    license: manifest.checkedLicense, author: manifest.author,
    manifest, registryVerdict: manifest.registryVerdict, expectSha256: options.expectSha256 ?? manifest.rawManifestSha256,
  });
}

/** Remove a hub-installed skill. Skills the operator wrote by hand are removed by deleting their folder. */
export function uninstallSkill(dir: string, skillName: string): HubLockEntry {
  return withHubMutation(dir, () => uninstallLocked(dir, skillName));
}

function uninstallLocked(dir: string, skillName: string): HubLockEntry {
  const lock = readHubLock(dir);
  const entry = lock.installed[skillName];
  if (!entry) throw new SkillHubError(`Skill ${skillName} was not installed from a hub. Delete its folder to remove it.`);
  const target = join(dir, ...entry.install_path.split('/'));
  if (!inside(dir, target)) throw new SkillHubError('The skill path leaves the skills directory.');
  const { [skillName]: _removed, ...installed } = lock.installed;
  const { [entry.install_path]: _publishing, ...publishing } = lock.publishing;
  const migrated = entry.migrated_from ? [...lock.migrated, entry.identifier] : lock.migrated;
  const upstreamName = entry.upstream_name ?? loadSkillDirectory(target, entry.category)?.name ?? skillName;
  const uninstalled = [...lock.uninstalled, skillName, upstreamName];
  writeHubLock(dir, { ...lock, migrated, uninstalled });
  rmSync(target, { recursive: true, force: true });
  writeHubLock(dir, { ...lock, installed, migrated, publishing, uninstalled });
  rmSync(installationBackup(dir, entry.install_path), { recursive: true, force: true });
  return entry;
}

/** Compare every hub-installed skill with the digest recorded at install time. */
export function checkHubSkills(dir: string) {
  return Object.entries(readHubLock(dir).installed).map(([skillName, entry]) => {
    const target = join(dir, ...entry.install_path.split('/'));
    const status = !existsSync(join(target, 'SKILL.md')) ? 'missing' as const
      : directoryDigest(target) === entry.content_hash ? 'ok' as const : 'modified' as const;
    return { name: skillName, identifier: entry.identifier, pin: entry.pin, content_hash: entry.content_hash, status };
  });
}

/** Copy an official optional skill from this repository, like `hermes skills install official/<category>/<name>`. */
export function installOfficialSkill(dir: string, optionalRoot: string, identifier: string, now?: () => Date) {
  const match = /^official\/([a-z0-9]+(?:[-_][a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(identifier);
  if (!match) throw new SkillHubError('Official skills use official/<category>/<name>.');
  const [, skillCategory, skillName] = match as unknown as [string, string, string];
  const source = join(optionalRoot, skillCategory, skillName);
  if (!existsSync(join(source, 'SKILL.md'))) throw new SkillHubError(`No official skill ${identifier}.`);
  return installSkillFiles({
    dir, source: 'official', identifier, pin: null, files: readSkillDirectory(source), directoryName: skillName,
    category: skillCategory, license: existsSync(join(source, 'LICENSE')) ? 'see LICENSE' : null, now,
  });
}
