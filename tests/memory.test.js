import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { createChannelWhitelist } from '../dist/db/channel-whitelist.js';
import { openDatabase } from '../dist/db/database.js';
import { embedText } from '../dist/llm/embedding.js';
import { createArchive, idleMs } from '../dist/memory/archive.js';
import { createMemoryStore } from '../dist/memory/mem0.js';
import { createMemoryService } from '../dist/memory/memory.js';

const scope = { guildId: 'guild-a', channelId: 'channel-a', userId: 'user-a' };
const vector = Array.from({ length: 1024 }, (_, index) => index === 0 ? 1 : 0);

test('FTS5 scopes results, skips common sensitive data and applies edits, deletes and retention', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = Date.now();
  const archive = createArchive(db, () => now);
  const createdAt = now - 1;
  const message = { ...scope, messageId: '1', createdAt, content: 'Mua sen đá hôm nay' };
  archive.upsert(message);
  archive.upsert({ ...message, messageId: '2', channelId: 'channel-b' });
  archive.upsert({ ...message, messageId: '3', guildId: 'guild-b' });
  archive.upsert({ ...message, messageId: '4', content: 'Số điện thoại tớ là 0987 654 321' });
  assert.deepEqual(archive.search(scope, 'sen da', now).map(row => row.messageId), ['1']);
  assert.equal(archive.lookup('4'), undefined);
  archive.upsert({ ...message, content: 'Mua cây cảnh' });
  assert.deepEqual(archive.search(scope, 'sen da', now), []);
  assert.equal(archive.search(scope, 'cây cảnh', now)[0].content, 'Mua cây cảnh');

  archive.setEnabled(scope, false);
  assert.equal(archive.lookup('1'), undefined);
  archive.upsert({ ...message, messageId: '5', createdAt: now + 1 });
  archive.setEnabled(scope, true);
  assert.equal(archive.lookup('5'), undefined);
  archive.erase(['1', '2']);
  assert.equal(archive.lookup('1'), undefined);
  now += 91 * 86_400_000;
  archive.trim();
  assert.equal(archive.lookup('3'), undefined);
});

test('mem0 persists vectors across processes and restricts personal and shared recall by member and channel', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-mem0-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'memory.sqlite');
  const script = `
    import assert from 'node:assert/strict';
    import { createMemoryStore } from './dist/memory/mem0.js';
    const [path, command] = process.argv.slice(1);
    const scope = ${JSON.stringify(scope)};
    const embeddings = ${JSON.stringify(vector)};
    const ok = () => true;
    const store = await createMemoryStore(path, async () => embeddings);
    if (command === 'write') {
      assert.equal(await store.add(scope, 'personal', '1', 'tớ thích trồng sen đá', ok), true);
      assert.equal(await store.add(scope, 'personal', '2', 'tớ thích trồng sen đá', ok), true);
      assert.equal(await store.add(scope, 'shared', '3', 'nhóm gọi kênh này là vườn sen', ok), true);
    } else {
      const mine = await store.recall(scope, 'sen đá', ok);
      assert.equal(mine.personal[0].memory, 'tớ thích trồng sen đá');
      assert.equal(mine.shared[0].metadata.sourceAuthor, scope.userId);
      assert.equal((await store.recall({ ...scope, userId: 'user-b' }, 'sen đá', ok)).personal.length, 0);
      assert.equal((await store.recall({ ...scope, channelId: 'channel-b' }, 'sen đá', ok)).shared.length, 0);
      await store.eraseMessage('1');
      assert.equal((await store.list(scope)).length, 1);
      await store.forget(scope);
      assert.equal((await store.list(scope)).length, 0);
    }
  `;
  for (const command of ['write', 'read']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, path, command], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout);
  }
});

test('idle review saves only attributed safe quotes, and forgetting erases message and derived shared memory', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let now = Date.now();
  const archive = createArchive(db, () => now);
  const channels = createChannelWhitelist(db);
  channels.add(scope.guildId, scope.channelId);
  const ledger = createUsageLedger(db);
  const store = await createMemoryStore(':memory:', async () => vector);
  let prompts = 0;
  const router = { chat: { completions: { create: async request => {
    prompts++;
    const data = JSON.parse(request.messages[1].content);
    assert.equal(data.rows.length, 1);
    return {
      model: 'tencent/Hy4-flash',
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      choices: [{ message: { content: JSON.stringify({ facts: [
        { row: 0, scope: 'shared', quote: 'nhóm gọi kênh này là vườn sen' },
        { row: 0, scope: 'personal', quote: 'a fabricated quote' },
      ] }) } }],
    };
  } } } };
  const memory = createMemoryService({
    archive, store, channels, allowedGuildIds: new Set([scope.guildId]), router, ledger, model: 'deepinfra/tencent/Hy4-flash',
  });
  archive.upsert({ ...scope, messageId: '1', createdAt: now, content: 'nhóm gọi kênh này là vườn sen' });
  const other = { ...scope, userId: 'user-b' };
  archive.setEnabled(other, false);
  archive.upsert({ ...other, messageId: '2', createdAt: now, content: 'tớ thích đá bóng' });
  assert.deepEqual(archive.due(), []);
  archive.participated(scope, now, now);
  now += idleMs - 1;
  assert.deepEqual(archive.due(), []);
  now++;
  const [review] = archive.due();
  const notified = [];
  await memory.review(review, async id => { notified.push(id); });
  archive.finishReview(review);
  assert.deepEqual(notified, [scope.userId]);
  assert.equal(prompts, 1);
  assert.deepEqual((await memory.search(scope, 'vườn sen')).shared, ['nhóm gọi kênh này là vườn sen']);
  await memory.forget(scope);
  assert.equal(archive.lookup('1'), undefined);
  assert.deepEqual((await memory.search(scope, 'vườn sen')).shared, []);
  assert.equal(ledger.summary().reserved, 0);
});

test('embedding applies the configured BGE route and settles its usage in the shared ledger', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const router = { embeddings: { create: async request => {
    assert.equal(request.model, 'deepinfra/BAAI/bge-m3');
    assert.equal(request.input, 'sen đá');
    return { model: 'BAAI/bge-m3', usage: { prompt_tokens: 8, total_tokens: 8 }, data: [{ embedding: vector }] };
  } } };
  assert.deepEqual(await embedText(router, ledger, 'sen đá', { ...scope, isAllowed: () => true }), vector);
  assert.equal(ledger.summary().spent, 80_000);
  assert.equal(ledger.summary().reserved, 0);
});
