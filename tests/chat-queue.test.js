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
  function submit(user, label, wait) {
    return queue.submit(user, async () => {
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
