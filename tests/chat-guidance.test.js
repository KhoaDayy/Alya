import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadChatGuidance, parseChatGuidance } from '../dist/harness/chat-guidance.js';
import { loadFixtureSuite } from '../dist/harness/fixtures.js';
import { replayFixture } from '../dist/harness/replay.js';

const directory = fileURLToPath(new URL('./fixtures/harness/pilot-v1/', import.meta.url));
const { tune, holdout } = await loadFixtureSuite(directory);
const fixtures = [...tune, ...holdout];
const fixture = id => fixtures.find(item => item.id === id);

test('chat guidance validates the shipped bundle and pins its normalized digest', async t => {
  const { guidance, digest } = loadChatGuidance();
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(guidance) && Object.isFrozen(guidance.sections) && Object.isFrozen(guidance.toolDescriptions));
  const reverse = entries => Object.fromEntries(Object.entries(entries).reverse());
  const reordered = { toolDescriptions: reverse(guidance.toolDescriptions), sections: reverse(guidance.sections), schemaVersion: 1 };
  const path = await scratchBundle(t);
  await writeFile(path, JSON.stringify(reordered, null, 4));
  assert.deepEqual(loadChatGuidance(path, digest), { guidance, digest });
  reordered.sections.clarify += ' Hỏi bằng tiếng Việt.';
  await writeFile(path, JSON.stringify(reordered));
  assert.throws(() => loadChatGuidance(path, digest), /Chat guidance digest mismatch/);
});

test('chat guidance rejects invalid JSON and oversize files', async t => {
  const path = await scratchBundle(t);
  await writeFile(path, '{');
  assert.throws(() => loadChatGuidance(path), /Invalid chat guidance JSON/);
  await writeFile(path, ' '.repeat(64 * 1024 + 1));
  assert.throws(() => loadChatGuidance(path), /exceeds 64 KiB/);
});

test('chat guidance accepts only version 1, fixed keys, and bounded text', () => {
  const { guidance } = loadChatGuidance();
  const changed = (section, key, value) => ({ ...guidance, [section]: { ...guidance[section], [key]: value } });
  for (const invalid of [
    { ...guidance, schemaVersion: 2 },
    { ...guidance, soul: 'Persona' },
    changed('sections', 'privacy', 'Private rule'),
    changed('toolDescriptions', 'remember', 'Hidden tool'),
    changed('toolDescriptions', '__proto__', 'Unknown key'),
    changed('toolDescriptions', 'web_search', '  '),
    changed('sections', 'clarify', 'x'.repeat(1_001)),
    changed('sections', 'clarify', undefined),
  ]) assert.throws(() => parseChatGuidance(invalid), { name: 'ZodError' });
});

async function scratchBundle(t) {
  const directory = await mkdtemp(join(tmpdir(), 'alya-chat-guidance-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'chat-guidance.json');
}

test('chat prompt and offered tool definitions match the pre-bundle main snapshot', async () => {
  const { requests } = JSON.parse(await readFile(new URL('./fixtures/harness/chat-guidance-main.json', import.meta.url), 'utf8'));
  for (const [id, expected] of Object.entries(requests)) {
    const { modelRequests: [{ messages, tools }] } = await replayFixture(fixture(id));
    assert.deepEqual({ messages, tools }, expected, id);
  }
});
