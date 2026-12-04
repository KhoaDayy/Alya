import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createChatQueue } from '../dist/discord/chat-queue.js';

test('chat queue runs two jobs at a time and applies a five second cooldown per user', async () => {
  let now = 0;
  const queue = createChatQueue(() => now);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [];
  function submit(userId, label, wait) {
    return queue.submit({ userId, channelId: 'channel', messageId: '1' }, async () => {
      started.push(label);
      await wait;
    });
  }

  assert.equal(submit('a', 'first', first.promise), true);
  assert.equal(submit('b', 'second', second.promise), true);
  assert.equal(submit('c', 'queued'), true);
  assert.equal(submit('a', 'duplicate'), false);
  await setImmediate();
  assert.deepEqual(started, ['first', 'second']);

  first.resolve();
  await setImmediate();
  assert.deepEqual(started, ['first', 'second', 'queued']);
  now = 4_999;
  assert.equal(submit('a', 'too-early'), false);
  now = 5_000;
  assert.equal(submit('a', 'after-cooldown'), true);
  second.resolve();
  await queue.close();
  assert.deepEqual(started, ['first', 'second', 'queued', 'after-cooldown']);
  assert.equal(submit('a', 'closed'), false);
});

test('closing the queue cleans up accepted turns that never start', async () => {
  const queue = createChatQueue();
  const active = Promise.withResolvers();
  const submit = (userId, task, onCancel) => queue.submit({ userId, channelId: 'channel', messageId: '1' }, task, onCancel);
  submit('first', () => active.promise);
  submit('second', () => active.promise);
  let cancelled = 0;
  assert.equal(submit('queued', async () => assert.fail('queued turn started after shutdown'), () => { cancelled++; }), true);
  const closed = queue.close();
  active.resolve();
  await closed;
  assert.equal(cancelled, 1);
});

test('a fresh Alya reference advances the turn once within the same channel', async () => {
  let now = 0;
  const queue = createChatQueue(() => now);
  const task = async () => {};
  const submit = (messageId, replyToAlyaId, channelId = 'one', userId = 'a') =>
    queue.submit({ userId, channelId, messageId, replyToAlyaId }, task);

  assert.equal(submit('10'), true);
  assert.equal(submit('11', undefined, 'one', 'b'), true);
  now = 1_000;
  assert.equal(submit('30', '25', 'two'), false);
  assert.equal(submit('30', '9'), false);
  assert.equal(submit('30', '25'), true);
  assert.equal(submit('31', '25'), false);
  now = 5_000;
  assert.equal(submit('40'), false);
  assert.equal(submit('41', undefined, 'one', 'b'), true);
  now = 6_000;
  assert.equal(submit('42'), true);
  await queue.close();
});
