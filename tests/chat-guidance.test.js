import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadChatGuidance, parseChatGuidance } from '../dist/harness/chat-guidance.js';
import { loadFixtureSuite } from '../dist/harness/fixtures.js';
import { checkReplay, replayFixture, replayFixtures } from '../dist/harness/replay.js';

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
  // The system prompt includes text read from the Git checkout.
  const normalizeLineEndings = messages => messages.map(message => message.role === 'system'
    ? { ...message, content: message.content.replaceAll('\r\n', '\n') }
    : message);
  for (const [id, expected] of Object.entries(requests)) {
    const { modelRequests: [{ messages, tools }] } = await replayFixture(fixture(id));
    assert.deepEqual({ messages: normalizeLineEndings(messages), tools }, {
      ...expected, messages: normalizeLineEndings(expected.messages),
    }, id);
  }
});

test('replay uses candidate guidance only for admitted tools and keeps fixed instructions', async () => {
  const original = loadChatGuidance().guidance;
  const answer = 'Trả lời ngắn gọn câu hỏi hiện tại.';
  const web = 'Tra web để xác minh dữ kiện.';
  const history = 'Đọc các tin lân cận bằng mã anchor.';
  const { guidance } = parseChatGuidance({
    ...original,
    sections: { ...original.sections, answerCurrentMessage: answer },
    toolDescriptions: { ...original.toolDescriptions, web_search: web, search_history: history },
  });

  const items = [fixture('history-discord-beyond-preview'), fixture('history-archive-date-filter')];
  let count = 0;
  for await (const result of replayFixtures(items, undefined, guidance)) {
    const item = items[count++];
    const baseline = await replayFixture(item);
    assert.deepEqual(checkReplay(item, result), []);
    for (const [i, { messages, tools, offered }] of result.modelRequests.entries()) {
      const expected = baseline.modelRequests[i];
      assert.deepEqual(offered, expected.offered);
      assert.deepEqual(tools, expected.tools.map(tool => {
        if (tool.function.name === 'web_search') {
          return { ...tool, function: { ...tool.function, description: web } };
        }
        if (tool.function.name === 'search_history') {
          const description = tool.function.description.replace(original.toolDescriptions.search_history, history);
          assert.match(description, /đúng kênh hiện tại.*Khi dẫn tin, dùng URL do công cụ trả\./);
          return { ...tool, function: { ...tool.function, description } };
        }
        return tool;
      }));
      const [system] = messages;
      assert.ok(system.content.includes(answer));
      assert.ok(system.content.includes(`- web_search: ${web}`));
      assert.ok(system.content.includes('Dựa vào nguồn đã xác minh.'));
      assert.ok(system.content.includes('Gắn mã [S1], [S2] tương ứng ngay cạnh từng ý.'));
      if (item.id === 'history-discord-beyond-preview') {
        assert.ok(!offered.includes('search_history'));
        assert.ok(!system.content.includes(history));
      }
    }
  }
  assert.equal(count, items.length);
});
