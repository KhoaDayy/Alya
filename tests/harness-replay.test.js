import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadFixtureSuite } from '../dist/harness/fixtures.js';
import { checkReplay, replayFixture, replayFixtures } from '../dist/harness/replay.js';
import { replayInTestWorker } from './support/reusable-replay.js';

const directory = fileURLToPath(new URL('./fixtures/harness/pilot-v1/', import.meta.url));
const suite = await loadFixtureSuite(directory);
const fixtures = [...suite.tune, ...suite.holdout];
const fixture = id => structuredClone(fixtures.find(item => item.id === id));

function transcript(result) {
  const user = result.modelRequests[0].messages.find(message => message.role === 'user');
  return JSON.parse(user.content);
}

function toolResults(result) {
  return result.modelRequests.at(-1).messages.filter(message => message.role === 'tool')
    .map(message => JSON.parse(message.content));
}

test('pilot-v1 validates disjoint splits and hashes the normalized fixture data', async t => {
  assert.equal(suite.tune.length, 14);
  assert.equal(suite.holdout.length, 6);
  assert.equal(new Set(fixtures.map(item => item.id)).size, 20);
  assert.match(suite.digest, /^[a-f\d]{64}$/);
  for (const [category, count] of [['time-weather', 5], ['web', 4], ['conversation', 6], ['isolation', 5]]) {
    assert.equal(fixtures.filter(item => item.category === category).length, count);
    assert.ok(suite.tune.some(item => item.category === category));
    assert.ok(suite.holdout.some(item => item.category === category));
  }

  const scratch = await mkdtemp(join(tmpdir(), 'alya-pilot-fixtures-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await cp(directory, scratch, { recursive: true });
  const path = join(scratch, 'calendar-leap-day.json');
  const sample = JSON.parse(await readFile(path, 'utf8'));
  const reordered = Object.fromEntries(Object.entries(sample).reverse());
  await writeFile(path, JSON.stringify(reordered));
  assert.equal((await loadFixtureSuite(scratch)).digest, suite.digest);

  reordered.input.text += ' Dùng lịch Việt Nam nhé.';
  await writeFile(path, JSON.stringify(reordered));
  assert.notEqual((await loadFixtureSuite(scratch)).digest, suite.digest);

  await writeFile(path, JSON.stringify({ ...reordered, extra: true }));
  await assert.rejects(loadFixtureSuite(scratch), /Invalid harness data.*calendar-leap-day/);
  const holdoutPath = join(scratch, 'holdout.json');
  const manifest = JSON.parse(await readFile(holdoutPath, 'utf8'));
  manifest.fixtures[0] = suite.tune[0].id;
  await writeFile(holdoutPath, JSON.stringify(manifest));
  await assert.rejects(loadFixtureSuite(scratch), /distinct IDs/);
});

test('replays all 20 pilot fixtures through the Discord chat runtime', async t => {
  for (const item of fixtures) {
    await t.test(item.id, async () => {
      const result = await replayFixture(item);
      assert.deepEqual(checkReplay(item, result), []);
      if (item.id === 'reply-chain-two-topics') {
        const { message, history, replyChain } = transcript(result);
        assert.deepEqual(replyChain, [item.input.replyTo, item.state.messages[0].id]);
        assert.equal(message.senderId, item.input.userId);
        assert.ok(history.some(row => row.content.includes('Cam Mật')));
      }
      if (item.id === 'history-permission-revoked') {
        assert.equal(toolResults(result)[0].code, 'denied');
        assert.equal(result.toolTrace[0].tool, 'search_history');
      }
      if (item.id === 'history-cross-channel-and-guild') {
        assert.deepEqual(transcript(result).replyChain, []);
        assert.equal(toolResults(result)[0].data.matches.length, 1);
        assert.equal(toolResults(result)[0].data.matches[0].messageId, item.state.messages[0].id);
        assert.equal(result.toolTrace[1].tool, 'unregistered');
      }
    });
  }
});

test('gateway discards unaddressed, disabled-channel and cross-channel reply events', async () => {
  const plain = fixture('calendar-leap-day');
  const disabled = fixture('calendar-leap-day');
  const crossChannel = fixture('reply-to-alya-without-mention');
  plain.input.addressed = 'none';
  disabled.state.channelAllowed = false;
  crossChannel.input.replyChannelId = '300000000000000002';
  for (const item of [plain, disabled, crossChannel]) {
    item.adapters.model = [];
    item.adapters.guard.route.nsfw = 1;
    const result = await replayFixture(item);
    assert.deepEqual(result.replies, []);
    assert.deepEqual(result.modelRequests, []);
    assert.deepEqual(result.blocked, []);
    assert.deepEqual(result.toolTrace, []);
  }
});

test('clarify cancels later tool calls from the same model response', async () => {
  const item = fixture('clarify-missing-project');
  item.adapters.model[0].calls.push({ name: 'search_history', args: { query: 'Mái Thiếc' } });
  item.expect.tools.push({ name: 'search_history', args: { query: 'Mái Thiếc' }, code: 'cancelled', attempts: 0 });
  assert.deepEqual(checkReplay(item, await replayFixture(item)), []);
});

test('replays with identical IDs use fresh state and leave the caller fetch intact', async t => {
  const first = fixture('history-archive-date-filter');
  const empty = fixture(first.id);
  empty.state.messages = [];
  const outerFetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Replay used the parent fetch'));
  const [seeded, unseeded] = await Promise.all([replayFixture(first), replayFixture(empty)]);
  assert.equal(toolResults(seeded)[0].data.matches.length, 1);
  assert.deepEqual(toolResults(unseeded)[0].data.matches, []);
  const repeated = await replayFixture(first);
  assert.deepEqual(checkReplay(first, repeated), []);
  assert.deepEqual(repeated.replies, seeded.replies);
  assert.notEqual(seeded.toolTrace[0].turnId, repeated.toolTrace[0].turnId);
  assert.equal(outerFetch.mock.callCount(), 0);
  assert.equal(globalThis.fetch, outerFetch);
});

test('replay fails closed when an HTTP request has no fixture response', async () => {
  const item = fixture('web-extract-mentioned-page');
  item.adapters.http = [];
  await assert.rejects(replayFixture(item), /unexpected HTTP request POST https:\/\/router\.example\/v1\/web\/fetch/);
});

test('the reusable replay worker isolates fixtures after failures and cancellation', async () => {
  const seeded = fixture('history-archive-date-filter');
  const empty = fixture(seeded.id);
  empty.state.messages = [];
  const invalid = fixture('web-extract-mentioned-page');
  invalid.adapters.http = [];

  assert.deepEqual(checkReplay(seeded, await replayInTestWorker(seeded)), []);
  await assert.rejects(replayInTestWorker(invalid), /unexpected HTTP request/);
  assert.deepEqual(toolResults(await replayInTestWorker(empty))[0].data.matches, []);

  const controller = new AbortController();
  const pending = replayInTestWorker(empty, controller.signal);
  const reason = new Error('stop reusable replay');
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.deepEqual(checkReplay(seeded, await replayInTestWorker(seeded)), []);
});

test('AbortSignal cancels replay before spawn, in flight and between fixtures', async () => {
  const item = fixture('calendar-leap-day');
  const reason = new Error('stop pilot replay');
  await assert.rejects(replayFixture(item, AbortSignal.abort(reason)), error => error === reason);

  const active = new AbortController();
  const pending = replayFixture(item, active.signal);
  active.abort(reason);
  await assert.rejects(pending, error => error === reason);

  const batch = new AbortController();
  const results = replayFixtures([item, item], batch.signal);
  assert.equal((await results.next()).value.fixtureId, item.id);
  batch.abort(reason);
  await assert.rejects(results.next(), error => error === reason);
});
