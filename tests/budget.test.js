import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createUsageLedger } from '../dist/budget/ledger.js';
import { deepInfraChatRoute, geminiVisionRoute, monthlyLimitPicos, reservationPicos } from '../dist/budget/pricing.js';
import { openDatabase } from '../dist/db/database.js';
import { completeChat } from '../dist/llm/completion.js';

test('SQLite reserves across connections, charges actual cache usage and resets at local month start', () => {
  const directory = mkdtempSync(join(tmpdir(), 'alya-budget-'));
  const path = join(directory, 'usage.sqlite');
  const first = openDatabase(path);
  const second = openDatabase(path);
  try {
    let time = new Date('2026-12-31T16:59:59.999Z');
    const a = createUsageLedger(first, () => time);
    const b = createUsageLedger(second, () => time);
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

test('missing usage retains its reservation and an unexpected model blocks further chat', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const first = ledger.reserveChat('guild', 'member');
  const second = ledger.reserveChat('guild', 'member');
  assert.equal(ledger.settleChat(first.id, 'deepinfra/tencent/Hy4-flash', undefined), 'reserved');
  assert.equal(ledger.summary().reserved, 2 * reservationPicos);
  assert.equal(ledger.settleChat(second.id, 'unexpected/model', {}), 'unpriced');
  assert.equal(ledger.summary().unpriced, 1);
  assert.equal(ledger.reserveChat('guild', 'member').status, 'unpriced');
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

test('completion reserves the requested output and settles actual usage above 512 tokens', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const ledger = createUsageLedger(db);
  const request = { model: deepInfraChatRoute, guildId: 'guild', userId: 'member', messages: [] };
  for (const [options, maxTokens, output] of [
    [{ probe: true }, 32, 2],
    [{}, 512, 40],
    [{ userReply: true }, 131_072, 600],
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
