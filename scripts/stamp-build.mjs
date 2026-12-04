import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
let commit = process.env.ALYA_BUILD_SHA;
if (commit === undefined) {
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: fileURLToPath(root), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // A source archive may be built without Git metadata.
    commit = null;
  }
}
if (commit !== null && !/^[a-f0-9]{40}$/.test(commit)) {
  throw new Error('Build requires a full Git commit SHA');
}
writeFileSync(new URL('dist/build-version.json', root), JSON.stringify({ commit, builtAt: new Date().toISOString() }) + '\n');
