export type ClawHubSource = {
  readonly owner: string;
  readonly slug: string;
  readonly version: string;
};

const maxSkillBytes = 32 * 1024;

export function parseClawHubSource(source: string | undefined, version: unknown): ClawHubSource | undefined {
  const [, owner, slug] = /^https:\/\/clawhub\.ai\/([a-z0-9][a-z0-9._-]*)\/skills\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/i.exec(source ?? '') ?? [];
  if (!owner || !slug || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i.test(version)) return;
  return { owner: owner.toLowerCase(), slug: slug.toLowerCase(), version };
}

export async function fetchClawHubSkill({ owner, slug, version }: ClawHubSource, parent?: AbortSignal): Promise<string | undefined> {
  const url = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/file`, 'https://clawhub.ai');
  url.search = new URLSearchParams({ path: 'SKILL.md', version, ownerHandle: owner }).toString();
  const timeout = AbortSignal.timeout(3_000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let markdown = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return markdown + decoder.decode();
      size += value.byteLength;
      if (size > maxSkillBytes) return;
      markdown += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
