import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { APIConnectionTimeoutError } from 'openai';
import { createHarnessUsageLedger, createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute, internalChatOutputTokens, picosPerUsd, rateForRoute,
  reservationPicos, reserveAtRate } from '../dist/budget/pricing.js';
import { openDatabase } from '../dist/db/database.js';
import { completeChat, userReplyRequestTokens } from '../dist/llm/completion.js';
import { createTurnTimer, withTurnTimer } from '../dist/llm/turn-timing.js';

const harnessReservationPicos = reserveAtRate(rateForRoute(deepInfraChatRoute), internalChatOutputTokens);
const monthlyLimitPicos = 5 * picosPerUsd;

test('SQLite reserves across connections, charges actual cache usage and resets at local month start', () => {
  const directory = mkdtempSync(join(tmpdir(), 'alya-budget-'));
  const path = join(directory, 'usage.sqlite');
  const first = openDatabase(path);
  const second = openDatabase(path);
  try {
    let time = new Date('2026-12-31T16:59:59.999Z');
    const a = createUsageLedger(first, () => time, monthlyLimitPicos);
    const b = createUsageLedger(second, () => time, monthlyLimitPicos);
    const possible = Math.floor(monthlyLimitPicos / reservationPicos);
    const reservations = Array.from({ length: possible }, () => a.reserveChat('guild', 'member'));
    assert.ok(reservations.every((entry) => entry.status === 'reserved'));
    assert.equal(b.reserveChat('another-guild', 'member').status, 'limit');
    assert.equal(b.summary().reserved, possible * reservationPicos);

    const usage = {
      prompt_tokens: 1_000,
      prompt_tokens_details: { cached_tokens: 700 },
      completion_tokens: 40,
    };
    const firstId = reservations[0].id;
    b.settleChat(firstId, 'tencent/Hy4-flash', usage);
    b.settleChat(firstId, 'tencent/Hy4-flash', usage);
    assert.equal(a.summary().spent, 34_340_000);
    assert.equal(a.summary().reserved, (possible - 1) * reservationPicos);
    assert.equal(b.reserveChat('another-guild', 'member').status, 'reserved');
    assert.equal(a.summary().month, '2026-12');

    time = new Date('2026-12-31T17:00:00.000Z');
    assert.deepEqual(a.summary(), {
      month: '2027-01', spent: 0, reserved: 0, unpriced: 0, limit: monthlyLimitPicos,
    });
    assert.equal(b.reserveChat(null, null).status, 'reserved');
  } finally {
    second.close();
    first.close();
    rmSync(path, { force: true });
    rmdirSync(directory);
  }
});

test('missing usage retains its reservation and an unexpected model does not block further chat', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const first = ledger.reserveChat('guild', 'member');
  const second = ledger.reserveChat('guild', 'member');
  assert.equal(ledger.settleChat(first.id, 'deepinfra/tencent/Hy4-flash', undefined), 'reserved');
  assert.equal(ledger.summary().reserved, 2 * reservationPicos);
  assert.equal(ledger.settleChat(second.id, 'unexpected/model', {}), 'unpriced');
  assert.equal(ledger.summary().unpriced, 1);
  assert.equal(ledger.summary().reserved, reservationPicos);
  assert.equal(ledger.reserveChat('guild', 'member').status, 'reserved');
});

test('uncapped chat accepts unlisted routes and records unknown costs and reported usage', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  assert.equal(ledger.summary().limit, null);
  db.prepare("INSERT INTO usage_ledger (month, created_at, status, cost_picos) VALUES (?, 0, 'settled', ?)")
    .run(ledger.summary().month, 6 * picosPerUsd);
  const router = { chat: { completions: { async create(body) {
    assert.equal(body.max_tokens, 4_096);
    return { model: 'new/model', usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: { content: 'OK' } }] };
  } } } };
  for (const model of ['custom-route', deepInfraChatRoute]) {
    const reply = await completeChat(router, ledger, { model, guildId: 'guild', userId: 'member', messages: [], userReply: true });
    assert.equal(reply.content, 'OK');
  }
  assert.equal(ledger.summary().spent, 6 * picosPerUsd);
  assert.equal(ledger.summary().unpriced, 2);
  assert.deepEqual(db.prepare("SELECT completion_tokens FROM usage_ledger WHERE status = 'unpriced' ORDER BY id").pluck().all(), [20, 20]);
});

test('vision reserves at the Gemini rate and accepts the documented successor under the same rate', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const reservation = ledger.reserveChat('guild', 'member', geminiVisionRoute, 512);
  assert.equal(ledger.summary().reserved, 315_852_800_000);
  assert.equal(ledger.settleChat(reservation.id, 'gemini-3.5-flash-lite', {
    prompt_tokens: 1_000, completion_tokens: 40,
    prompt_tokens_details: { cached_tokens: 700 },
  }), 'settled');
  assert.equal(ledger.summary().spent, 211_000_000);
  assert.equal(ledger.summary().reserved, 0);
});

test('harness reservations survive reopening and rollover under the original run cap', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-harness-budget-'));
  const path = join(dir, 'run.sqlite');
  const first = new Database(path);
  const second = new Database(path);
  t.after(() => {
    second.close();
    if (first.open) first.close();
    rmSync(dir, { recursive: true });
  });
  const limit = harnessReservationPicos;
  const january = createHarnessUsageLedger(first, limit, () => new Date('2027-01-31T16:59:59.999Z'));
  const february = createHarnessUsageLedger(second, limit, () => new Date('2027-01-31T17:00:00.000Z'));
  const held = january.reserveChat(deepInfraChatRoute);
  assert.equal(held.status, 'reserved');
  first.close();
  assert.equal(february.reserveChat(deepInfraChatRoute).status, 'limit');
  assert.throws(() => createHarnessUsageLedger(second, limit * 2), /differs from the saved run/);
  assert.equal(february.settleChat(held.id, 'tencent/Hy4-flash', { prompt_tokens: 1, completion_tokens: 0 }), 'settled');
  assert.equal(february.summary().spent, 70_000);
  assert.equal(february.summary().reserved, 0);
  assert.equal(february.reserveChat(deepInfraChatRoute).status, 'limit');
});

test('harness usage failures keep their reservation and stop subsequent calls', () => {
  for (const [model, status] of [['tencent/Hy4-flash', 'missing-usage'], ['wrong/model', 'unpriced']]) {
    const db = new Database(':memory:');
    try {
      const ledger = createHarnessUsageLedger(db, harnessReservationPicos * 2);
      assert.equal(ledger.reserveChat('unknown/route').status, 'unpriced');
      const held = ledger.reserveChat(deepInfraChatRoute);
      assert.equal(held.status, 'reserved');
      assert.equal(ledger.settleChat(held.id, model, undefined), status);
      assert.equal(ledger.reserveChat(deepInfraChatRoute).status, status);
      assert.equal(ledger.summary().reserved, harnessReservationPicos);
      assert.equal(ledger.summary().requests, 1);
    } finally {
      db.close();
    }
  }
});

test('completion reserves the requested output and settles actual usage above 512 tokens', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const request = { model: deepInfraChatRoute, guildId: 'guild', userId: 'member', messages: [] };
  for (const [options, maxTokens, output] of [
    [{ probe: true }, 32, 2],
    [{}, 512, 40],
    [{ userReply: true }, 4_096, 600],
  ]) {
    const router = { chat: { completions: { async create(body) {
      assert.equal(body.max_tokens, maxTokens);
      assert.equal(ledger.summary().reserved, 1_048_576 * 70_000 + maxTokens * 281_000);
      return { model: request.model, usage: { prompt_tokens: 100, completion_tokens: output },
        choices: [{ message: { content: ' OK' }, finish_reason: 'stop' }] };
    } } } };
    const { spent } = ledger.summary();
    const result = await completeChat(router, ledger, { ...request, ...options });
    assert.equal(result.status, 'ok');
    assert.equal(result.finishReason, 'stop');
    assert.equal(ledger.summary().reserved, 0);
    assert.equal(ledger.summary().spent - spent, 100 * 70_000 + output * 281_000);
  }
});

test('reply-model dispatch is recorded before completion settles and only after budget approval', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const request = { model: deepInfraChatRoute, guildId: 'guild', userId: 'member', messages: [], userReply: true };
  const timer = createTurnTimer();
  const dispatched = Promise.withResolvers();
  const response = Promise.withResolvers();
  const router = { chat: { completions: { create() { dispatched.resolve(); return response.promise; } } } };
  const complete = ledger => withTurnTimer(timer, () => completeChat(router, ledger, request));

  assert.equal((await complete(createUsageLedger(db, undefined, 1))).status, 'limit');
  const modelStages = () => timer.stages.map(stage => stage.stage).filter(stage => stage.startsWith('model'));
  assert.deepEqual(modelStages(), []);
  const pending = complete(createUsageLedger(db));
  await dispatched.promise;
  try {
    assert.deepEqual(modelStages(), ['model_dispatch']);
  } finally {
    response.resolve({ model: request.model, usage: { prompt_tokens: 1, completion_tokens: 1 } });
    await pending;
  }
  assert.deepEqual(modelStages(), ['model_dispatch', 'model']);
});

test('user reply accounting settles dispatched requests at the estimate when usage is missing', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const request = { model: deepInfraChatRoute, guildId: 'guild', userId: 'member', messages: [], userReply: true };
  const cost = reserveAtRate(rateForRoute(deepInfraChatRoute), userReplyRequestTokens);
  const timeout = new APIConnectionTimeoutError();
  const create = t.mock.fn(async () => { throw timeout; });
  const router = { chat: { completions: { create } } };

  assert.deepEqual(await completeChat(router, ledger, { ...request, signal: AbortSignal.abort() }), { status: 'cancelled' });
  assert.equal(create.mock.callCount(), 0);
  assert.equal(ledger.summary().reserved, 0);
  await assert.rejects(completeChat(router, ledger, request), error => error === timeout);
  assert.equal(ledger.summary().spent, cost);
  assert.equal(ledger.summary().reserved, 0);

  const controller = new AbortController();
  create.mock.mockImplementationOnce(async (_body, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(completeChat(router, ledger, { ...request, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(ledger.summary().spent, 2 * cost);
  assert.equal(ledger.summary().reserved, 0);

  create.mock.mockImplementationOnce(async () => ({ model: request.model, choices: [{ message: { content: 'OK' } }] }));
  assert.equal((await completeChat(router, ledger, request)).status, 'ok');
  assert.equal(ledger.summary().spent, 3 * cost);

  const late = new AbortController();
  create.mock.mockImplementationOnce(async () => {
    late.abort();
    return { model: request.model, usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: { content: 'Late reply.' } }] };
  });
  assert.deepEqual(await completeChat(router, ledger, { ...request, signal: late.signal }), { status: 'cancelled' });
  assert.equal(ledger.summary().reserved, 0);
  assert.equal(ledger.summary().spent, 3 * cost + 12_620_000);
  assert.deepEqual(db.prepare('SELECT completion_tokens FROM usage_ledger ORDER BY id').pluck().all(), [null, null, null, 20]);
});
