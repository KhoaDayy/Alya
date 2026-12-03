import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadFixtureSuite } from '../dist/harness/fixtures.js';
import { replayFixture } from '../dist/harness/replay.js';

const directory = fileURLToPath(new URL('./fixtures/harness/pilot-v1/', import.meta.url));
const { tune, holdout } = await loadFixtureSuite(directory);
const fixtures = [...tune, ...holdout];
const fixture = id => fixtures.find(item => item.id === id);

test('chat prompt and offered tool definitions match the pre-bundle main snapshot', async () => {
  const { requests } = JSON.parse(await readFile(new URL('./fixtures/harness/chat-guidance-main.json', import.meta.url), 'utf8'));
  for (const [id, expected] of Object.entries(requests)) {
    const { modelRequests: [{ messages, tools }] } = await replayFixture(fixture(id));
    assert.deepEqual({ messages, tools }, expected, id);
  }
});
