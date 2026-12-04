import { createHash } from 'node:crypto';
import { z } from 'zod';

export const PACKAGE_LIMITS = Object.freeze({
  archiveBytes: 8 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
  fileBytes: 2 * 1024 * 1024,
  fileCount: 256,
  expansionRatio: 100,
});

export type PackageFile = {
  readonly path: string;
  readonly bytes: Uint8Array;
};

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const commitHex = z.string().regex(/^[a-f0-9]{40}$/);
const displayText = z.string().min(1).max(256).refine(value => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) && value.trim() === value);
const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][A-Za-z0-9-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][A-Za-z0-9-]*))*)?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;
const repoName = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_][a-z\d_.-]{0,99}$/i;
const sourceFields = {
  source: z.enum(['clawhub', 'skills-sh', 'hermes']),
  canonicalId: z.string().max(256),
  resolvedVersion: displayText.nullable(),
  repo: z.string().regex(repoName).nullable(),
  commit: commitHex.nullable(),
  subdir: z.string().nullable(),
  artifactSha256: sha256Hex.nullable(),
  author: displayText.nullable(),
  checkedLicense: displayText,
  noticePaths: z.array(z.string()).max(PACKAGE_LIMITS.fileCount).readonly(),
  registryVerdict: displayText.nullable(),
};
const provenanceSchema = z.strictObject(sourceFields);

export type PackageProvenance = Readonly<z.infer<typeof provenanceSchema>>;

const fileEntrySchema = z.strictObject({
  path: z.string(),
  byteLength: z.number().int().min(0).max(PACKAGE_LIMITS.fileBytes),
  sha256: sha256Hex,
});
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  ...sourceFields,
  rawManifestSha256: sha256Hex,
  skillSha256: sha256Hex,
  files: z.array(fileEntrySchema).min(1).max(PACKAGE_LIMITS.fileCount).readonly(),
});

export type PackageFileEntry = Readonly<z.infer<typeof fileEntrySchema>>;
export type PackageManifest = Readonly<z.infer<typeof manifestSchema>>;
export type SkillPackage = { readonly manifest: PackageManifest; readonly files: readonly PackageFile[] };

// Policy belongs to the operator's lock. Runtime resolves intentProfile against its trusted configuration.
export type PackageLock = PackageManifest & {
  readonly scannerVersion: string;
  readonly verdict: 'clean' | 'suspicious' | 'blocked' | 'failed';
  readonly allowedCapabilities: readonly string[];
  readonly intentProfile: string;
};

export function isPackageVersion(value: string): boolean {
  return value.length <= 256 && value.trim() === value && semver.test(value);
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function decodePackageText(bytes: Uint8Array): string {
  // ignoreBOM preserves a leading U+FEFF so encoding the text reproduces the original bytes.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function validPathSegment(segment: string): boolean {
  return segment.length > 0 && Buffer.byteLength(segment) <= 255 &&
    !/[<>:"/\\|?*\p{Cc}\p{Cf}\p{Cs}]/u.test(segment) && !/[. ]$/.test(segment) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(?: *\.|$)/i.test(segment);
}

export function normalizePackagePath(path: string): string {
  const normalized = path.normalize('NFC');
  if (Buffer.byteLength(normalized) > 1024 ||
    !normalized.split('/').every(segment => validPathSegment(segment) && validPathSegment(segment.normalize('NFKC')))) {
    throw new Error('Invalid skill package path');
  }
  return normalized;
}

function comparePaths(left: { path: string }, right: { path: string }): number {
  return Buffer.compare(Buffer.from(left.path), Buffer.from(right.path));
}

// Check directory prefixes too, so Foo/a and foo/b cannot alias on a case-insensitive filesystem.
function checkPathsAndSize(files: readonly Pick<PackageFileEntry, 'path' | 'byteLength'>[], canonical: boolean): void {
  if (files.length > PACKAGE_LIMITS.fileCount) throw new Error('Too many skill package files');
  const seen = new Map<string, { path: string; directory: boolean }>();
  let totalBytes = 0;
  for (const { path, byteLength } of files) {
    if (normalizePackagePath(path) !== path && canonical) throw new Error('Noncanonical skill package path');
    totalBytes += byteLength;
    if (byteLength > PACKAGE_LIMITS.fileBytes || totalBytes > PACKAGE_LIMITS.totalBytes) {
      throw new Error('Skill package exceeds size limits');
    }
    const parts = path.split('/');
    let prefix = '';
    for (const [index, part] of parts.entries()) {
      prefix = index === 0 ? part : `${prefix}/${part}`;
      const key = prefix.normalize('NFKC').toUpperCase();
      const directory = index < parts.length - 1;
      const previous = seen.get(key);
      if (previous && (!directory || !previous.directory || previous.path !== prefix)) {
        throw new Error('Conflicting skill package paths');
      }
      seen.set(key, { path: prefix, directory });
    }
  }
}

function checkProvenance(provenance: PackageProvenance): void {
  const { source, canonicalId, resolvedVersion, repo, commit, subdir, artifactSha256, registryVerdict } = provenance;
  const idPattern = {
    clawhub: /^clawhub:[a-z\d][a-z\d-]*\/[a-z\d][a-z\d-]*$/,
    'skills-sh': /^skills-sh:[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*\/[a-z\d][a-z\d_-]*$/,
    hermes: /^hermes:(?:optional\/)?[a-z\d][a-z\d_-]*\/[a-z\d][a-z\d_-]*$/,
  };
  // A Git package at the repository root has a pin with subdir '.', without using '.' as a file path.
  if (!idPattern[source].test(canonicalId) ||
    (subdir !== null && subdir !== '.' && normalizePackagePath(subdir) !== subdir)) {
    throw new Error('Invalid canonical skill package source');
  }
  const gitPin = repo !== null && commit !== null && subdir !== null;
  if (source === 'clawhub') {
    if (!resolvedVersion || !isPackageVersion(resolvedVersion) || !artifactSha256 ||
      (!gitPin && (repo !== null || commit !== null || subdir !== null))) {
      throw new Error('Invalid ClawHub skill package pin');
    }
  } else if (!gitPin || registryVerdict !== null) {
    throw new Error('Invalid Git skill package pin');
  } else if (source === 'skills-sh' && repo?.toLowerCase() !== canonicalId.slice('skills-sh:'.length).split('/').slice(0, 2).join('/')) {
    throw new Error('Skill package repo does not match listing');
  } else if (source === 'hermes') {
    const skill = canonicalId.slice('hermes:'.length);
    const path = skill.startsWith('optional/') ? `optional-skills/${skill.slice('optional/'.length)}` : `skills/${skill}`;
    if (repo !== 'NousResearch/hermes-agent' || subdir !== path) throw new Error('Invalid Hermes skill package source');
  }
}

export function parsePackageManifest(value: unknown): PackageManifest {
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid skill package manifest');
  const manifest = parsed.data;
  checkProvenance(manifest);
  checkPathsAndSize(manifest.files, true);
  let previous: PackageFileEntry | undefined;
  const paths = new Map<string, PackageFileEntry>();
  for (const file of manifest.files) {
    if (previous && comparePaths(previous, file) >= 0) throw new Error('Unsorted skill package manifest');
    paths.set(file.path, file);
    previous = file;
  }
  const skill = paths.get('SKILL.md');
  if (!skill?.byteLength || skill.sha256 !== manifest.skillSha256) throw new Error('Missing or invalid SKILL.md');
  const notices = new Set(manifest.noticePaths);
  if (notices.size !== manifest.noticePaths.length || [...notices].some(path => path === 'SKILL.md' || !paths.get(path)?.byteLength)) {
    throw new Error('Missing or invalid skill package notice');
  }
  return manifest;
}

function digestFiles(sorted: readonly PackageFile[]): string {
  const digest = createHash('sha256').update('alya-skill-package-v1\0');
  const lengths = Buffer.alloc(8);
  for (const { path, bytes } of sorted) {
    const name = Buffer.from(path, 'utf8');
    lengths.writeUInt32BE(name.byteLength, 0);
    lengths.writeUInt32BE(bytes.byteLength, 4);
    digest.update(lengths).update(name).update(bytes);
  }
  return digest.digest('hex');
}

/** The package digest depends only on file paths and bytes, so an installed directory can be checked against it. */
export function packageContentDigest(files: readonly PackageFile[]): string {
  return digestFiles(files.map(({ path, bytes }) => ({ path: normalizePackagePath(path), bytes })).sort(comparePaths));
}

export function buildPackageManifest(provenance: PackageProvenance, files: readonly PackageFile[]): PackageManifest {
  checkPathsAndSize(files.map(({ path, bytes }) => ({ path, byteLength: bytes.byteLength })), false);
  const sorted = files.map(({ path, bytes }) => ({ path: normalizePackagePath(path), bytes })).sort(comparePaths);
  const entries = sorted.map(({ path, bytes }) => {
    if (path === 'SKILL.md' || provenance.noticePaths.includes(path)) decodePackageText(bytes);
    return { path, byteLength: bytes.byteLength, sha256: sha256(bytes) };
  });
  return parsePackageManifest({
    ...provenance,
    schemaVersion: 1,
    rawManifestSha256: digestFiles(sorted),
    skillSha256: entries.find(file => file.path === 'SKILL.md')?.sha256,
    files: entries,
  });
}

export function verifyPackageFile(entry: PackageFileEntry, bytes: Uint8Array): void {
  if (bytes.byteLength !== entry.byteLength || sha256(bytes) !== entry.sha256) {
    throw new Error('Skill package file checksum mismatch');
  }
}

export function verifyPackageManifest(value: unknown, files: readonly PackageFile[]): PackageManifest {
  const manifest = parsePackageManifest(value);
  const { schemaVersion, rawManifestSha256, skillSha256, files: entries, ...provenance } = manifest;
  const restored = buildPackageManifest(provenance, files);
  if (restored.rawManifestSha256 !== rawManifestSha256 || entries.length !== restored.files.length ||
    entries.some((file, index) => {
      const actual = restored.files[index];
      return file.path !== actual?.path || file.sha256 !== actual.sha256 || file.byteLength !== actual.byteLength;
    })) {
    throw new Error('Skill package manifest checksum mismatch');
  }
  return manifest;
}
