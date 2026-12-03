import { isPackageVersion } from '../package-manifest.js';
import type { SkillPackage } from '../package-manifest.js';
import { resolveClawHubSkill } from './clawhub.js';
import { gitCommitPattern, gitRepoPattern, readGitHubSkill } from './github.js';
import { resolveHermesSkill } from './hermes.js';
import { createSkillSourceClient } from './http.js';
import type { SkillSourceOptions } from './http.js';
import { packSkill } from './metadata.js';

export type SkillPackageRequest = {
  readonly id: string;
  readonly version?: string;
  readonly commit?: string;
};
export type { SkillSourceOptions } from './http.js';
export { SkillSourceHttpError } from './http.js';

function skillsShListing(id: string): { repo: string; slug: string } {
  const listing = /^(?:skills-sh:|https:\/\/skills\.sh\/)([a-z\d-]+)\/([a-z\d_.-]+)\/([a-z\d][a-z\d_-]*)\/?$/i.exec(id);
  if (!listing) throw new Error('Invalid skills.sh listing or unsupported skill source');
  const repo = `${listing[1]}/${listing[2]}`.toLowerCase();
  if (!gitRepoPattern.test(repo)) throw new Error('Invalid skills.sh listing repository');
  return { repo, slug: listing[3]!.toLowerCase() };
}

export async function resolveSkillPackage(request: SkillPackageRequest, options?: SkillSourceOptions): Promise<SkillPackage> {
  const { id, version, commit } = request;
  if (id.length > 256 || id.trim() !== id) throw new Error('Invalid skill source ID');
  const client = createSkillSourceClient(options);
  const claw = /^clawhub:([a-z\d][a-z\d-]*)\/([a-z\d][a-z\d-]*)$/i.exec(id);
  if (claw) {
    if (!version || !isPackageVersion(version) || commit !== undefined) throw new Error('ClawHub skill requires an explicit semantic version');
    return resolveClawHubSkill(client, claw[1]!.toLowerCase(), claw[2]!.toLowerCase(), version);
  }
  if (!commit || !gitCommitPattern.test(commit) || version !== undefined) throw new Error('Git skill requires a full commit SHA');
  if (id.startsWith('hermes:')) return resolveHermesSkill(client, id.slice('hermes:'.length), commit);

  const { repo, slug } = skillsShListing(id);
  const git = await readGitHubSkill(client, { repo, commit }, { slug });
  return packSkill({
    source: 'skills-sh', canonicalId: `skills-sh:${repo}/${slug}`, repo, commit, subdir: git.subdir,
    resolvedVersion: git.resolvedVersion, checkedLicense: git.checkedLicense, noticePaths: git.noticePaths,
    author: git.author, artifactSha256: null, registryVerdict: null,
  }, git.files);
}
