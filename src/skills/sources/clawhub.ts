import { z } from 'zod';
import { decodePackageText, normalizePackagePath, PACKAGE_LIMITS, sha256 } from '../package-manifest.js';
import type { PackageFile, SkillPackage } from '../package-manifest.js';
import { gitCommitPattern, gitRepoPattern, readGitHubSkill } from './github.js';
import type { SkillSourceClient } from './http.js';
import { declaredSkillMetadata, detectLicense, licenseId, licenseName, noticeName, packSkill } from './metadata.js';
import { isZip, readSkillZip } from './zip.js';

const hash = z.string().regex(/^[a-f\d]{64}$/);
const identity = z.object({ slug: z.string(), canonicalSlug: z.string().nullish() });
const publisher = z.object({ handle: z.string(), userId: z.string().min(1).nullish() });
const detailsSchema = z.object({ skill: identity, owner: publisher });
const fileEntry = z.object({
  path: z.string(),
  size: z.number().int().nonnegative().max(PACKAGE_LIMITS.fileBytes),
  sha256: hash.nullish(),
});
const versionSchema = z.object({
  skill: identity,
  owner: publisher.nullish(),
  version: z.object({
    version: z.string(),
    license: z.string().nullish(),
    files: z.array(fileEntry).max(PACKAGE_LIMITS.fileCount).nullish(),
    zipSha256: hash.nullish(),
    artifactSha256: hash.nullish(),
    sha256hash: hash.nullish(),
    artifact: z.object({ sha256: hash }).nullish(),
    security: z.object({ status: z.string().regex(/^[a-z][a-z_-]{0,31}$/) }).nullish(),
  }),
});
const zipMetadataSchema = z.object({ slug: z.string(), version: z.string(), ownerId: z.string().min(1) });
const handoffSchema = z.strictObject({
  sourceRef: z.literal('public-github'),
  repo: z.string().regex(gitRepoPattern),
  commit: z.string().regex(gitCommitPattern),
  path: z.string(),
  contentHash: hash,
  archiveUrl: z.string(),
});
const clawPolicy = { hosts: ['clawhub.ai'], accept: 'application/json', maxBytes: 512 * 1024 };

function skillUrl(endpoint: string, ownerHandle: string): URL {
  const url = new URL(endpoint, 'https://clawhub.ai/api/v1/');
  url.searchParams.set('ownerHandle', ownerHandle);
  return url;
}

function checkIdentity(skill: z.infer<typeof identity>, slug: string): void {
  if (skill.slug !== slug || (skill.canonicalSlug && skill.canonicalSlug !== slug)) {
    throw new Error('ClawHub canonical slug does not match requested skill');
  }
}

function checkFileList(files: readonly PackageFile[], expected: readonly z.infer<typeof fileEntry>[]): void {
  const byPath = new Map(files.map(file => [normalizePackagePath(file.path), file]));
  if (files.length !== expected.length) throw new Error('ClawHub package file list mismatch');
  for (const entry of expected) {
    const path = normalizePackagePath(entry.path);
    const actual = byPath.get(path);
    if (!actual || actual.bytes.byteLength !== entry.size || (entry.sha256 && entry.sha256 !== sha256(actual.bytes))) {
      throw new Error('ClawHub package file checksum or size mismatch');
    }
    byPath.delete(path);
  }
  if (byPath.size) throw new Error('ClawHub package file list mismatch');
}

function handoffContentHash(files: readonly PackageFile[], subdir: string): string {
  // ClawHub hashes sorted relative paths, sizes and per-file SHA-256 values for its Git scan.
  const lines = files
    .filter(file => subdir !== '.' || !file.path.includes('/'))
    .sort((a, b) => a.path.localeCompare(b.path, 'en-US'))
    .map(({ path, bytes }) => `${path}\0${bytes.byteLength}\0${sha256(bytes)}`);
  return sha256(Buffer.from(lines.join('\n')));
}

function checkZipball(handoff: z.infer<typeof handoffSchema>): void {
  const url = new URL(handoff.archiveUrl);
  const expected = `https://api.github.com/repos/${handoff.repo}/zipball/${handoff.commit}`;
  if (url.href !== expected) throw new Error('ClawHub handoff archive URL does not match Git pin');
}

export async function resolveClawHubSkill(client: SkillSourceClient, owner: string, slug: string, version: string): Promise<SkillPackage> {
  const endpoint = `skills/${slug}`;
  const details = detailsSchema.safeParse(await client.json(skillUrl(endpoint, owner), clawPolicy));
  if (!details.success || details.data.owner.handle.toLowerCase() !== owner) throw new Error('ClawHub owner does not match requested publisher');
  checkIdentity(details.data.skill, slug);
  const ownerId = details.data.owner.userId;
  const result = versionSchema.safeParse(await client.json(skillUrl(`${endpoint}/versions/${encodeURIComponent(version)}`, owner), clawPolicy));
  if (!result.success || result.data.version.version !== version ||
    (result.data.owner && result.data.owner.handle.toLowerCase() !== owner) ||
    (ownerId && result.data.owner?.userId && result.data.owner.userId !== ownerId)) {
    throw new Error('ClawHub metadata does not match requested owner and version');
  }
  checkIdentity(result.data.skill, slug);

  const download = skillUrl('download', owner);
  download.searchParams.set('slug', slug);
  download.searchParams.set('version', version);
  const { bytes, headers } = await client.get(download, {
    ...clawPolicy, maxBytes: PACKAGE_LIMITS.archiveBytes, accept: 'application/zip, application/json',
  });
  const metadata = result.data.version;
  const artifactSha256 = sha256(bytes);
  const advertised = [metadata.zipSha256, metadata.artifactSha256, metadata.sha256hash, metadata.artifact?.sha256,
    headers.get('x-clawhub-sha256'), headers.get('x-clawhub-artifact-sha256')];
  if (advertised.some(digest => digest !== undefined && digest !== null && digest !== artifactSha256)) {
    throw new Error('ClawHub package artifact checksum mismatch');
  }
  const provenance = {
    source: 'clawhub' as const,
    canonicalId: `clawhub:${owner}/${slug}`,
    resolvedVersion: version,
    artifactSha256,
    registryVerdict: metadata.security?.status ?? null,
  };

  if (isZip(bytes)) {
    if (!metadata.files?.length) throw new Error('ClawHub hosted version is missing its file list');
    const archived = await readSkillZip(bytes);
    const wrapper = archived.find(file => file.path === '_meta.json');
    const wrapperIsGenerated = wrapper && !metadata.files.some(file => file.path === wrapper.path);
    if (wrapperIsGenerated) {
      const parsed = zipMetadataSchema.safeParse(JSON.parse(decodePackageText(wrapper.bytes)));
      if (!parsed.success || parsed.data.slug !== slug || parsed.data.version !== version ||
        (ownerId && parsed.data.ownerId !== ownerId)) {
        throw new Error('ClawHub ZIP metadata does not match requested owner, skill and version');
      }
    }
    const files = wrapperIsGenerated ? archived.filter(file => file !== wrapper) : archived;
    checkFileList(files, metadata.files);
    const declared = declaredSkillMetadata(files);
    const checkedLicense = metadata.license || 'MIT-0';
    if (declared.version && declared.version !== version) throw new Error('ClawHub SKILL.md version does not match pin');
    if (declared.license && licenseId(declared.license) !== checkedLicense) throw new Error('Conflicting ClawHub skill license evidence');
    const noticePaths = files.filter(file => noticeName.test(file.path)).map(file => normalizePackagePath(file.path));
    for (const file of files.filter(file => licenseName.test(file.path))) {
      const detected = detectLicense(file.bytes);
      if (detected && detected !== checkedLicense) throw new Error('Conflicting ClawHub skill license evidence');
    }
    return packSkill({
      ...provenance, repo: null, commit: null, subdir: null,
      checkedLicense, noticePaths, author: declared.author ?? owner,
    }, files);
  }

  // The artifact for a handoff is the registry's descriptor. Git bytes are bound independently by commit and contentHash.
  if (bytes.length > clawPolicy.maxBytes) throw new Error('Invalid ClawHub ZIP or GitHub handoff');
  let descriptor: unknown;
  try {
    descriptor = JSON.parse(decodePackageText(bytes));
  } catch {
    throw new Error('Invalid ClawHub ZIP or GitHub handoff');
  }
  const handoff = handoffSchema.safeParse(descriptor);
  if (!handoff.success) throw new Error('Invalid ClawHub GitHub handoff');
  const { repo, commit, path, contentHash } = handoff.data;
  checkZipball(handoff.data);
  const git = await readGitHubSkill(client, { repo, commit }, { directory: path || '.' });
  if (contentHash !== handoffContentHash(git.folderFiles, git.subdir)) throw new Error('ClawHub handoff content checksum mismatch');
  if (metadata.files?.length) checkFileList(git.folderFiles, metadata.files);
  if (git.resolvedVersion && git.resolvedVersion !== version) throw new Error('ClawHub GitHub version does not match pin');
  if (metadata.license && licenseId(metadata.license) !== git.checkedLicense) throw new Error('Conflicting ClawHub handoff license evidence');
  return packSkill({
    ...provenance, repo, commit, subdir: git.subdir,
    checkedLicense: git.checkedLicense, noticePaths: git.noticePaths, author: git.author ?? owner,
  }, git.files);
}
