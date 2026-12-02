import type { SkillPackage } from '../package-manifest.js';
import { readGitHubSkill } from './github.js';
import type { SkillSourceClient } from './http.js';
import { packSkill } from './metadata.js';

export async function resolveHermesSkill(client: SkillSourceClient, id: string, commit: string): Promise<SkillPackage> {
  if (!/^(?:optional\/)?[a-z\d][a-z\d_-]*\/[a-z\d][a-z\d_-]*$/.test(id)) throw new Error('Invalid Hermes skill ID');
  const repo = 'NousResearch/hermes-agent';
  const directory = id.startsWith('optional/') ? `optional-skills/${id.slice('optional/'.length)}` : `skills/${id}`;
  const git = await readGitHubSkill(client, { repo, commit }, { directory });
  return packSkill({
    source: 'hermes', canonicalId: `hermes:${id}`, repo, commit, subdir: git.subdir,
    resolvedVersion: git.resolvedVersion, checkedLicense: git.checkedLicense, noticePaths: git.noticePaths,
    author: git.author, artifactSha256: null, registryVerdict: null,
  }, git.files);
}
