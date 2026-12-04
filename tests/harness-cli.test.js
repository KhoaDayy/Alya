import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { deepInfraChatRoute, internalChatOutputTokens, rateForRoute, reserveAtRate } from '../dist/budget/pricing.js';
import { loadChatGuidance } from '../dist/harness/chat-guidance.js';
import { runHarnessCli } from '../dist/harness/cli.js';
import { openHarnessRun } from '../dist/harness/run-store.js';
import { replayInTestWorker } from './support/reusable-replay.js';

const bundleUrl = new URL('../harness/chat-guidance.json', import.meta.url);
const cliEntry = fileURLToPath(new URL('../dist/harness/cli.js', import.meta.url));
const exec = promisify(execFile);
const stages = ['editor-inv', 'editor-dom', 'composer', 'reflector'];
const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
const harnessReservationPicos = reserveAtRate(rateForRoute(deepInfraChatRoute), internalChatOutputTokens);
const cost = 12 * 70_000 + 3 * 281_000;

function lab(t) {
  const path = mkdtempSync(join(tmpdir(), 'alya-harness-cli-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function cli(path, args, dependencies = {}) {
  let stdout = '';
  let stderr = '';
  const exit = await runHarnessCli([...args, '--store', path], {
    env: {}, replay: replayInTestWorker, ...dependencies,
    stdout: value => { stdout += value; },
    stderr: value => { stderr += value; dependencies.stderr?.(value); },
  });
  return { exit, report: stdout && JSON.parse(stdout), stderr };
}

async function router(t, reply) {
  const requests = [];
  const errors = [];
  const server = createServer(async (request, response) => {
    try {
      const parts = [];
      for await (const chunk of request) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts));
      requests.push(body);
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer offline-test-key');
      assert.equal(request.headers['x-9router-token-saver'], 'off');
      assert.equal(body.model, deepInfraChatRoute);
      assert.equal(body.max_tokens, 512);
      const result = reply(body, requests.length);
      if (!result) return;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ model: deepInfraChatRoute, usage, ...result }));
    } catch (error) {
      errors.push(error);
      response.writeHead(500).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(errors, []);
  });
  return { requests, env: {
    HARNESS_9ROUTER_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, HARNESS_9ROUTER_API_KEY: 'offline-test-key',
  } };
}

function completion(value) {
  return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] };
}

function assertDigests(report) {
  assert.match(report.runId, /^[a-f0-9-]{36}$/);
  assert.equal(report.digests.baseline, loadChatGuidance().digest);
  assert.match(report.digests.fixtureSuite, /^[a-f0-9]{64}$/);
  assert.match(report.digests.policy, /^[a-f0-9]{64}$/);
  for (const split of ['tune', 'holdout']) {
    const manifest = readFileSync(new URL(`./fixtures/harness/pilot-v1/${split}.json`, import.meta.url));
    assert.equal(report.digests.fixtureManifests[split], createHash('sha256').update(manifest).digest('hex'));
  }
}

test('parses operator commands strictly and requires a dedicated key for live mode', async t => {
  const path = lab(t);
  const calls = [
    ['run', '--suite', 'unknown'], ['run', '--max-usd', '1e-3'], ['run', '--max-usd', '0'],
    ['run', '--max-usd', '1\n'], ['run', '--live', '--live'], ['run', '--live=false'],
    ['resume', '../outside'], ['report', '11111111-1111-4111-8111-111111111111', '--live'], ['activate'],
  ];
  for (const args of calls) assert.equal((await cli(path, args)).exit, 2, JSON.stringify(args));
  const result = await cli(path, ['run', '--live'], { env: { AI_API_KEY: 'bot-only-key' } });
  assert.equal(result.exit, 2);
  assert.match(result.stderr, /HARNESS_9ROUTER_API_KEY/);
  assert.equal(existsSync(join(path, 'runs')), false);
});

test('defaults to mock mode even with router credentials and reports the complete digest set', async t => {
  const path = lab(t);
  const stub = await router(t, () => completion({ edits: [] }));
  const { exit, report } = await cli(path, ['run', '--suite=pilot-v1'], stub);
  assert.equal(exit, 0, JSON.stringify(report?.reason));
  assert.equal(stub.requests.length, 0);
  assert.equal(report.mode, 'mock');
  assert.equal(report.status, 'baseline');
  assert.equal(report.digests.candidate, report.digests.baseline);
  assert.equal(report.budget.limit, null);
  assert.equal(report.budget.requests, 0);
  assert.deepEqual(report.completedStages, stages);
  assertDigests(report);
  assert.deepEqual((await cli(path, ['report', report.runId])).report, report);
});

test('a live run below the worst-case reservation stops before transport', async t => {
  const path = lab(t);
  const stub = await router(t, () => completion({ edits: [] }));
  await assert.rejects(
    exec(process.execPath, [cliEntry, 'run', '--live', '--max-usd', '0.01', '--store', path], {
      env: { ...process.env, ...stub.env },
    }),
    error => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      assert.equal(report.status, 'failed');
      assert.equal(report.stopReason, 'limit');
      assert.equal(report.budget.requests, 0);
      assert.equal(stub.requests.length, 0);
      assert.equal(report.digests.candidate, null);
      assertDigests(report);
      return true;
    },
  );
});

test('a live run stops with the reservation intact after missing usage or a wrong model', async t => {
  for (const [overrides, reason] of [[{ usage: null }, 'missing-usage'], [{ model: 'other-model' }, 'unpriced']]) {
    const path = lab(t);
    const stub = await router(t, () => ({ ...completion({ edits: [] }), ...overrides }));
    const { exit, report } = await cli(path, ['run', '--live'], stub);
    assert.equal(exit, 1);
    assert.equal(report.stopReason, reason);
    assert.equal(report.budget.reserved, harnessReservationPicos);
    assert.equal(report.budget.spent, 0);
    assert.equal(stub.requests.length, 1);
    assert.equal(existsSync(join(path, 'runs', report.runId, 'proposal.diff')), false);
  }
});

test('resume reuses settled stages, preserves the interrupted charge, and writes a proposal for review', async t => {
  const path = lab(t);
  const liveBundle = readFileSync(bundleUrl);
  const controller = new AbortController();
  const edit = {
    key: 'sections.answerCurrentMessage', replacement: 'Answer the current question first.',
    reason: 'Keep the answer focused on the current message.', replayIds: ['baseline:calendar-after-midnight'],
  };
  const lesson = {
    lesson: 'Keep the reply focused on the triggering question.', appliesWhen: 'The current message asks a complete question.',
    avoidWhen: 'A critical reference is ambiguous.', confidence: 'medium', replayIds: ['composed:calendar-after-midnight'],
  };
  let runId;
  const stub = await router(t, (body, count) => {
    const db = new Database(join(path, 'runs', runId, 'run.sqlite'), { readonly: true });
    try {
      assert.equal(db.prepare("SELECT cost_picos FROM harness_usage WHERE status = 'reserved' ORDER BY id DESC").get().cost_picos, harnessReservationPicos);
    } finally {
      db.close();
    }
    assert.throws(() => openHarnessRun(path, { runId }), /already in use/);
    if (count === 1) return completion({ edits: [edit] });
    if (count === 2) {
      controller.abort();
      return;
    }
    if (count === 3) return completion({ edits: [] });
    if (count === 4) return completion({ edits: [{ ...edit, replayIds: ['inv:calendar-after-midnight'] }] });
    assert.equal(count, 5);
    assert.match(body.messages[0].content, /Suggest lessons/);
    return completion({ lessons: [lesson] });
  });
  const first = await cli(path, ['run', '--live'], {
    ...stub, signal: controller.signal, stderr: value => { runId = /Harness run ([a-f0-9-]+)/.exec(value)?.[1] ?? runId; },
  });
  assert.equal(first.exit, 1);
  assert.equal(first.report.runId, runId);
  assert.equal(first.report.status, 'interrupted');
  assert.deepEqual(first.report.completedStages, ['editor-inv']);
  assert.equal(first.report.budget.spent, cost);
  assert.equal(first.report.budget.reserved, harnessReservationPicos);
  assertDigests(first.report);

  const denied = await cli(path, ['resume', runId], stub);
  assert.equal(denied.exit, 2);
  assert.match(denied.stderr, /requires --live/);
  assert.equal(stub.requests.length, 2);
  const resumed = await cli(path, ['resume', runId, '--live'], stub);
  assert.equal(resumed.exit, 0, JSON.stringify({ stop: resumed.report?.stopReason, reason: resumed.report?.reason, stderr: resumed.stderr }));
  const { report } = resumed;
  assert.equal(report.runId, runId);
  assert.equal(report.status, 'proposal', JSON.stringify(report.reason));
  assert.equal(report.budget.requests, 5);
  assert.equal(report.budget.spent, 4 * cost);
  assert.equal(report.budget.reserved, harnessReservationPicos);
  assert.deepEqual(report.completedStages, stages);
  assert.deepEqual(stub.requests[2].messages, stub.requests[1].messages);
  assertDigests(report);

  const directory = join(path, 'runs', runId);
  const candidate = join(directory, 'bundles', `${report.digests.candidate}.json`);
  assert.equal(loadChatGuidance(candidate, report.digests.candidate).guidance.sections.answerCurrentMessage, edit.replacement);
  assert.match(readFileSync(join(directory, 'proposal.diff'), 'utf8'), /Answer the current question first/);
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'experience.jsonl'), 'utf8')), {
    ...lesson, schemaVersion: 1, runId, bundleDigest: report.digests.candidate, status: 'pending-approval',
  });
  assert.deepEqual(readFileSync(bundleUrl), liveBundle);
  assert.deepEqual((await cli(path, ['report', runId])).report, report);
  writeFileSync(candidate, liveBundle);
  const tampered = await cli(path, ['report', runId]);
  assert.equal(tampered.exit, 1);
  assert.match(tampered.stderr, /digest mismatch/);
});
