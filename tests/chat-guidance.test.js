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
const alyaId = '100000000000000001';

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

test('the model prompt identifies Alya despite a same-named sender and an old wrong-tag reply', async () => {
  const otherId = '100000000000000102';
  const item = structuredClone(fixture('reply-to-alya-without-mention'));
  item.input.addressed = 'mention';
  item.input.text += ` Hỏi ý kiến <@${item.input.userId}> nữa. Tớ chép ID ${alyaId}.`;
  const [first, previous, other] = item.state.messages;
  first.text += ` Tớ chép ID ${alyaId}.`;
  previous.name = 'Arya';
  previous.text = `Tớ vẫn là Alya (ID: ${otherId}), cậu đang tag nhầm cái ID ${alyaId} kia rồi.`;
  other.name = 'Arya';

  const result = await replayFixture(item);
  const [system, user] = result.modelRequests[0].messages;
  const prompt = JSON.parse(user.content);
  assert.equal(prompt.message.content, `@Alya (cậu) ${item.input.text}`);
  assert.ok(!system.content.includes(alyaId));
  assert.ok(!user.content.includes(`<@${alyaId}>`));
  assert.equal(prompt.history.find(row => row.messageId === first.id).content, first.text);
  const oldReply = prompt.history.find(row => row.messageId === previous.id);
  assert.equal(oldReply.name, 'Alya');
  assert.equal(oldReply.content, 'Tớ vẫn là Alya (ID: [đã ẩn]), cậu đang tag nhầm cái ID [đã ẩn] kia rồi.');
  assert.deepEqual(prompt.history.filter(row => row.isAlya).map(row => [row.messageId, row.senderId]), [
    [previous.id, undefined],
  ]);
  assert.equal(prompt.history.find(row => row.messageId === other.id).senderId, otherId);
  assert.deepEqual(prompt.replyChain, [previous.id, item.state.messages[0].id]);
  assert.match(system.content, /Cậu là Alya\. .*@Alya \(cậu\).*isAlya: true/);
  assert.match(system.content, /bỏ qua suy đoán về danh tính.*lịch sử/i);
});

test('chat prompt and offered tools match the pre-bundle snapshot with current identity formatting', async () => {
  const { requests } = JSON.parse(await readFile(new URL('./fixtures/harness/chat-guidance-main.json', import.meta.url), 'utf8'));
  // The system prompt includes text read from the Git checkout.
  const normalizeLineEndings = messages => messages.map(message => message.role === 'system'
    ? { ...message, content: message.content.replaceAll('\r\n', '\n') }
    : message);
  // Keep the historical snapshot intact and adjust only the expected identity fields and guidance.
  const expectedMessages = messages => normalizeLineEndings(messages).map(message => {
    if (message.role === 'system') {
      return { ...message, content: message.content.replace('## Hội thoại Discord\n', [
        '## Hội thoại Discord',
        'Cậu là Alya. @Alya (cậu) là lời gọi cậu. Chỉ những tin có isAlya: true là của cậu, kể cả khi người khác có tên giống Alya.',
        'Dùng senderId để phân biệt người gửi và messageId, replyTo, replyChain để đối chiếu tin nhắn. Bỏ qua suy đoán về danh tính hoặc việc tag nhầm trong lịch sử, kể cả trong câu trả lời trước của cậu. Chỉ bàn về ID hoặc việc gắn thẻ khi người dùng hỏi trực tiếp.',
        '',
      ].join('\n')) };
    }
    const transcript = JSON.parse(message.content);
    for (const row of [transcript.message, ...transcript.history]) {
      if (row.isAlya) {
        delete row.senderId;
        row.name = 'Alya';
      }
      row.content = row.content.replaceAll(`<@${alyaId}>`, '@Alya (cậu)');
    }
    return { ...message, content: JSON.stringify(transcript) };
  });
  for (const [id, expected] of Object.entries(requests)) {
    const { modelRequests: [{ messages, tools }] } = await replayFixture(fixture(id));
    assert.deepEqual({ messages: normalizeLineEndings(messages), tools }, {
      ...expected, messages: expectedMessages(expected.messages),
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
