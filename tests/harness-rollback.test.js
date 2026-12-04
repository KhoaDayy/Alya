import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadChatGuidance, parseChatGuidance } from '../dist/harness/chat-guidance.js';

const project = new URL('../', import.meta.url);
const loader = new URL('dist/harness/chat-guidance.js', project);
const baseline = loadChatGuidance().guidance;

function fakeRelease(root, name, answerCurrentMessage) {
  const cwd = join(root, name);
  const release = parseChatGuidance({
    ...baseline,
    sections: { ...baseline.sections, answerCurrentMessage },
  });
  mkdirSync(join(cwd, 'dist', 'harness'), { recursive: true });
  mkdirSync(join(cwd, 'harness'));
  copyFileSync(loader, join(cwd, 'dist', 'harness', 'chat-guidance.js'));
  writeFileSync(join(cwd, 'harness', 'chat-guidance.json'), JSON.stringify(release.guidance, null, 2));
  return { name, cwd, digest: release.digest, answerCurrentMessage };
}

function verifyAtStartup(release, expectedDigest) {
  // Use the same release-relative default bundle path as the bot and the runbook verifier.
  const script = `
    import { loadChatGuidance } from './dist/harness/chat-guidance.js';
    if (!/^[0-9a-f]{64}$/.test(process.argv[1] ?? '')) throw new Error('Missing bundle digest');
    const { digest, guidance } = loadChatGuidance(undefined, process.argv[1]);
    console.log(JSON.stringify({ digest, answerCurrentMessage: guidance.sections.answerCurrentMessage }));
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script, expectedDigest], {
    cwd: release.cwd, encoding: 'utf8', env: {},
  });
}

test('rollback to the release pinned by the previous chat guidance digest', async t => {
  const root = mkdtempSync(join(tmpdir(), 'alya-harness-rollback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  symlinkSync(realpathSync(new URL('node_modules/', project)), join(root, 'node_modules'), 'junction');
  const previous = fakeRelease(root, 'release-1', 'Trả lời câu hỏi hiện tại rồi hỏi lại nếu thiếu ngữ cảnh.');
  const current = fakeRelease(root, 'release-2', 'Tóm tắt yêu cầu hiện tại trước khi trả lời.');
  const releases = new Map([previous, current].map(release => [release.digest, release]));

  await t.test('a fresh process verifies the current release and the rollback target', t => {
    assert.notEqual(current.digest, previous.digest);
    for (const pin of [current.digest, previous.digest]) {
      const release = releases.get(pin);
      const boot = verifyAtStartup(release, pin);
      assert.equal(boot.status, 0, boot.error?.message ?? boot.stderr);
      assert.deepEqual(JSON.parse(boot.stdout), { digest: pin, answerCurrentMessage: release.answerCurrentMessage });
      t.diagnostic(`${release.name} ${pin}`);
    }
  });

  await t.test('the old digest rejects a deployment still pointing at the current release', () => {
    const boot = verifyAtStartup(current, previous.digest);
    assert.equal(boot.status, 1, boot.error?.message ?? boot.stderr);
    assert.match(boot.stderr, /Chat guidance digest mismatch/);
    assert.equal(boot.stdout, '');
  });
});
