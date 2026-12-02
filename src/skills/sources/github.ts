import { createHash } from 'node:crypto';
import { z } from 'zod';
import { decodePackageText, normalizePackagePath, PACKAGE_LIMITS } from '../package-manifest.js';
import type { PackageFile } from '../package-manifest.js';
import type { SkillSourceClient } from './http.js';
import { declaredSkillMetadata, detectLicense, licenseId, licenseName, noticeName } from './metadata.js';

export const gitCommitPattern = /^[a-f0-9]{40}$/;
export const gitRepoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const gitSha = z.string().regex(gitCommitPattern);
const commitSchema = z.object({ sha: gitSha, tree: z.object({ sha: gitSha }) });
const treeEntry = z.object({
  path: z.string(),
  type: z.enum(['blob', 'tree', 'commit']),
  mode: z.string(),
  sha: gitSha,
  size: z.number().int().nonnegative().optional(),
});
const treeSchema = z.object({ sha: gitSha, truncated: z.boolean(), tree: z.array(treeEntry).max(100_000) });
const gitPolicy = { hosts: ['api.github.com'], accept: 'application/vnd.github+json', maxBytes: 16 * 1024 * 1024 };
type TreeEntry = z.infer<typeof treeEntry>;
type GitPin = { readonly repo: string; readonly commit: string };
type Selection = { readonly directory: string } | { readonly slug: string };

/**
 * skills.sh listing slugs normally match the skill's directory basename.
 * Resolve that basename inside the pinned tree and reject ambiguity.
 */
function selectDirectory(tree: readonly TreeEntry[], selection: Selection): string {
  if ('directory' in selection) return selection.directory;
  const matches = tree.flatMap(({ path }) => {
    const parts = path.split('/');
    if (parts.pop() !== 'SKILL.md' || parts.at(-1)?.toLowerCase() !== selection.slug) return [];
    return [parts.join('/')];
  });
  if (matches.length === 1) return matches[0]!;
  if (!matches.length && tree.some(entry => entry.path === 'SKILL.md')) {
    // Root-level skills use the declared name as their listing slug.
    return '.';
  }
  throw new Error('Unable to uniquely resolve skills.sh listing at the pinned commit');
}

function selectEntries(tree: readonly TreeEntry[], subdir: string) {
  const entries = new Map<string, TreeEntry>();
  for (const entry of tree) {
    if (entries.has(entry.path)) throw new Error('Duplicate GitHub tree entry');
    entries.set(entry.path, entry);
  }
  const prefix = subdir === '.' ? '' : `${subdir}/`;
  if (prefix) {
    const parts = subdir.split('/');
    for (let count = 1; count <= parts.length; count++) {
      const parent = entries.get(parts.slice(0, count).join('/'));
      if (parent?.type !== 'tree' || parent.mode !== '040000') throw new Error('Invalid pinned Git skill directory');
    }
  }
  const selected = tree.filter(entry => entry.path.startsWith(prefix));
  const files: { path: string; entry: TreeEntry; inFolder: boolean }[] = [];
  for (const entry of selected) {
    const path = entry.path.slice(prefix.length);
    normalizePackagePath(path);
    if (entry.type === 'tree' && entry.mode === '040000') continue;
    files.push({ path, entry, inFolder: true });
  }
  if (!files.some(file => file.path === 'SKILL.md')) throw new Error('Missing SKILL.md in pinned Git skill');

  if (!files.some(file => licenseName.test(file.path)) && subdir !== '.') {
    const parents = subdir.split('/');
    while (parents.length) {
      parents.pop();
      const parent = parents.length ? `${parents.join('/')}/` : '';
      const notices = tree.filter(entry => entry.path.startsWith(parent) && noticeName.test(entry.path.slice(parent.length)));
      if (!notices.some(entry => licenseName.test(entry.path.slice(parent.length)))) continue;
      for (const entry of notices) {
        const path = entry.path.slice(parent.length);
        if (!files.some(file => file.path.toUpperCase() === path.toUpperCase())) files.push({ path, entry, inFolder: false });
      }
      break;
    }
  }
  if (files.length > PACKAGE_LIMITS.fileCount) throw new Error('Too many pinned Git skill files');
  let total = 0;
  for (const { entry } of files) {
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || entry.size === undefined) {
      throw new Error('GitHub skill contains a link, submodule or special entry');
    }
    total += entry.size;
    if (entry.size > PACKAGE_LIMITS.fileBytes || total > PACKAGE_LIMITS.totalBytes) throw new Error('Pinned Git skill exceeds size limits');
  }
  return files;
}

async function readBlob(client: SkillSourceClient, base: URL, entry: TreeEntry): Promise<Buffer> {
  const content = await client.request(new URL(`git/blobs/${entry.sha}`, base), {
    ...gitPolicy,
    accept: 'application/vnd.github.raw+json',
    maxBytes: entry.size!,
  });
  const sha = createHash('sha1').update(`blob ${content.byteLength}\0`).update(content).digest('hex');
  if (content.byteLength !== entry.size || sha !== entry.sha) throw new Error('Pinned Git blob checksum mismatch');
  return content;
}

export async function readGitHubSkill(client: SkillSourceClient, pin: GitPin, selection: Selection) {
  if (!gitRepoPattern.test(pin.repo) || normalizePackagePath(pin.repo) !== pin.repo || !gitCommitPattern.test(pin.commit)) {
    throw new Error('Git skill requires a repository and full commit SHA');
  }
  const base = new URL(`https://api.github.com/repos/${pin.repo}/`);
  const commit = commitSchema.safeParse(await client.json(new URL(`git/commits/${pin.commit}`, base), gitPolicy));
  if (!commit.success || commit.data.sha !== pin.commit) throw new Error('GitHub commit does not match pin');
  const tree = treeSchema.safeParse(await client.json(new URL(`git/trees/${commit.data.tree.sha}?recursive=1`, base), gitPolicy));
  if (!tree.success || tree.data.truncated || tree.data.sha !== commit.data.tree.sha) throw new Error('Incomplete or invalid pinned GitHub tree');
  const subdir = selectDirectory(tree.data.tree, selection);
  if (subdir !== '.' && normalizePackagePath(subdir) !== subdir) throw new Error('Noncanonical Git skill directory');
  const selected = selectEntries(tree.data.tree, subdir);
  const files: PackageFile[] = [];
  const folderFiles: PackageFile[] = [];
  const noticePaths: string[] = [];
  const licenses = new Set<string>();
  for (const { path, entry, inFolder } of selected) {
    const bytes = await readBlob(client, base, entry);
    const file = { path, bytes };
    files.push(file);
    if (inFolder) folderFiles.push(file);
    if (noticeName.test(path)) {
      noticePaths.push(normalizePackagePath(path));
      const license = licenseName.test(path) && detectLicense(bytes);
      if (license) licenses.add(license);
    }
  }
  const declared = declaredSkillMetadata(files);
  if ('slug' in selection && subdir === '.') {
    const text = decodePackageText(files.find(file => file.path === 'SKILL.md')!.bytes);
    const name = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]?.match(/^name:[ \t]*['"]?([a-z\d_-]+)['"]?[ \t]*\r?$/mi)?.[1];
    if (name?.toLowerCase() !== selection.slug) throw new Error('Root skill name does not match skills.sh listing');
  }
  const declaredLicense = declared.license && licenseId(declared.license);
  if (licenses.size > 1 || (declaredLicense && licenses.size && !licenses.has(declaredLicense))) {
    throw new Error('Conflicting pinned Git skill license evidence');
  }
  const checkedLicense = licenses.values().next().value ?? declaredLicense;
  if (!checkedLicense) throw new Error('Pinned Git skill is missing license evidence');
  return { subdir, files, folderFiles, noticePaths, checkedLicense, author: declared.author, resolvedVersion: declared.version };
}
