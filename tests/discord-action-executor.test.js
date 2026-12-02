import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  ApplicationCommandType, ButtonInteraction, ChannelType, Client, ComponentType, InteractionType,
  MessageContextMenuCommandInteraction, MessageFlags, MessageType, PermissionFlagsBits, RequestMethod,
} from 'discord.js';
import { openDatabase } from '../dist/db/database.js';
import { createDiscordActionStore } from '../dist/db/discord-actions.js';
import { createDiscordActionExecutor, createDiscordActionTransport } from '../dist/discord/action-executor.js';
import { createDiscordActionPolicy } from '../dist/discord/action-policy.js';
import { createDiscordActionContext } from '../dist/discord/action-targets.js';

let serial = 100000000000000000n;
const nextId = () => String(++serial);
const guildId = nextId();
const channelId = nextId();
const actorId = nextId();
const botId = nextId();
const roleId = nextId();
const pin = 'discord_pin_message';
const unpin = 'discord_unpin_message';
const client = new Client({ intents: [] });
const { ViewChannel, ReadMessageHistory, PinMessages, UseApplicationCommands } = PermissionFlagsBits;
const user = id => ({ id, username: 'test user', bot: id === botId, system: false });
const execution = { isAllowed: () => true, signal: new AbortController().signal };

function fixture(t, path = ':memory:') {
  const db = openDatabase(path);
  t.after(() => db.close());
  let clock = Date.now();
  const now = () => clock;
  const store = createDiscordActionStore(db, now);
  const rules = [pin, unpin].map(action => ({ guildId, channelId, action }));
  const blockedActors = new Set();
  const pins = new Map();
  const reads = [];
  const requests = [];
  const state = {
    messageHook: async () => {},
    send: async () => new Response(null, { status: 204 }),
  };
  const policy = createDiscordActionPolicy({
    allowedGuildIds: new Set([guildId]), actionRules: rules,
    isChannelAllowed: (guild, channel) => guild === guildId && channel === channelId,
    reader: {
      botId: () => botId,
      guild: async id => ({ id, name: 'Test server', owner_id: 'owner', roles: [
        { id, permissions: String(ViewChannel | ReadMessageHistory | UseApplicationCommands) },
        { id: roleId, permissions: String(PinMessages) },
      ] }),
      channel: async id => ({ id, type: ChannelType.GuildText, guild_id: guildId, permission_overwrites: [] }),
      member: async (_guild, id) => ({ user: user(id), roles: blockedActors.has(id) ? [] : [roleId] }),
      async message(channel, message) {
        reads.push(message);
        await state.messageHook(message);
        return { id: message, channel_id: channel, pinned: pins.get(message) ?? false, type: MessageType.Default };
      },
      async isThreadMember() { throw new Error('Unexpected thread'); },
    },
  });
  const transport = createDiscordActionTransport('fake-token', async (url, init) => {
    requests.push({ url, init });
    return state.send(url, init);
  });
  const executorFor = (actionStore = store, policyVersion = 1) => createDiscordActionExecutor({
    store: actionStore, policy, transport, now, policyVersion,
    routeFor: row => ({ fullRoute: `/channels/${row.channelId}/messages/pins/${row.messageId}`,
      method: row.action === pin ? RequestMethod.Put : RequestMethod.Delete }),
  });
  const executor = executorFor();

  function source({ actor = actorId, message = nextId(), card = nextId(), sourceId = nextId() } = {}) {
    const rawInteraction = {
      id: sourceId, guild_id: guildId, application_id: botId, channel: { id: channelId },
      member: { user: user(actor), roles: [roleId] }, app_permissions: '0', entitlements: [],
      authorizing_integration_owners: { 0: guildId },
    };
    const context = createDiscordActionContext(new MessageContextMenuCommandInteraction(client, {
      ...rawInteraction, type: InteractionType.ApplicationCommand,
      data: { type: ApplicationCommandType.Message, target_id: message, resolved: {
        messages: { [message]: { id: message, channel_id: channelId } },
      } },
    }));
    assert.ok(context);
    return {
      context, message, card,
      button(overrides = {}, messageOverrides = {}) {
        return new ButtonInteraction(client, {
          ...rawInteraction, id: nextId(), type: InteractionType.MessageComponent,
          data: { component_type: ComponentType.Button, custom_id: 'test' },
          message: { id: card, channel_id: channelId, author: user(botId), flags: MessageFlags.Ephemeral, ...messageOverrides },
          ...overrides,
        });
      },
    };
  }

  async function pending(input = source(), action = pin, trace) {
    const result = await executor.propose(input.context, action, input.card, execution, trace);
    assert.equal(result.status, 'pending');
    return { ...input, ...result };
  }

  const events = id => db.prepare('SELECT event, reason FROM discord_action_audit WHERE action_id = ? ORDER BY id').all(id);
  return { db, store, now, advance: delay => { clock += delay; }, rules, blockedActors, pins, reads, requests, state,
    executor, executorFor, source, pending, events };
}

test('executor defaults off and rejects unauthenticated or inactive proposals before Discord reads', async t => {
  const f = fixture(t);
  f.rules.length = 0;
  const { context, card } = f.source();
  assert.equal((await f.executor.propose({ ...context }, pin, card, execution)).status, 'denied');
  assert.equal((await f.executor.propose(context, pin, card, { ...execution, isAllowed: () => false })).status, 'cancelled');
  const result = await f.executor.propose(context, pin, card, execution);
  assert.equal(result.reason, 'outside_scope');
  assert.deepEqual(f.events(result.id).map(event => event.event), ['proposed', 'denied']);
  assert.equal(f.reads.length, 0);
  assert.equal(f.requests.length, 0);
});

test('claim and audit bind one attempt to the genuine requester, card, target and tool trace', async t => {
  const f = fixture(t);
  const turnId = randomUUID();
  const trace = { turnId, callId: `${turnId}:1` };
  const action = await f.pending(f.source(), pin, trace);
  const click = action.button();
  f.state.send = async (url, init) => {
    const row = f.store.get(action.id);
    assert.equal(row.status, 'sending');
    assert.equal(row.confirmationId, click.id);
    assert.equal(decodeURIComponent(new Headers(init.headers).get('X-Audit-Log-Reason')), `Alya Discord action ${row.attemptId}`);
    assert.ok(url.endsWith(`/channels/${channelId}/messages/pins/${action.message}`));
    assert.equal(init.method, 'PUT');
    return new Response(null, { status: 204 });
  };

  assert.equal((await f.executor.confirm(action.id, { ...click })).status, 'unavailable');
  assert.equal((await f.executor.confirm(action.id, action.button({ member: { user: user(nextId()) } }))).status, 'unavailable');
  assert.equal((await f.executor.confirm(action.id, action.button({}, { id: nextId() }))).status, 'unavailable');
  assert.equal((await f.executor.confirm(action.id, action.button({ guild_id: nextId() }))).status, 'unavailable');
  assert.equal((await f.executor.confirm(action.id, click, AbortSignal.abort())).status, 'cancelled');
  assert.equal(f.store.get(action.id).status, 'pending');

  const confirmed = await Promise.all([f.executor.confirm(action.id, click), f.executor.confirm(action.id, action.button())]);
  assert.deepEqual(confirmed.map(result => result.status).sort(), ['succeeded', 'unavailable']);
  assert.equal((await f.executor.confirm(action.id, click)).status, 'unavailable');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.events(action.id).map(event => event.event), ['proposed', 'pending', 'claimed', 'sending', 'succeeded']);
  assert.deepEqual(f.db.prepare('SELECT turn_id AS turnId, call_id AS callId FROM discord_pending_actions WHERE id = ?').get(action.id), trace);
});

test('expiry, cancellation and policy version changes consume pending actions without sending', async t => {
  const f = fixture(t);
  const cancelled = await f.pending();
  assert.equal(f.executor.cancel(cancelled.id, cancelled.button()).status, 'cancelled');
  assert.equal((await f.executor.confirm(cancelled.id, cancelled.button())).status, 'unavailable');
  const expired = await f.pending();
  f.advance(120_000);
  assert.equal((await f.executor.confirm(expired.id, expired.button())).status, 'expired');
  const versioned = await f.pending();
  assert.equal((await f.executorFor(f.store, 2).confirm(versioned.id, versioned.button())).status, 'denied');
  assert.equal(f.events(versioned.id).at(-1).reason, 'policy_changed');
  assert.equal(f.requests.length, 0);
});

test('an actor has one pending action per channel and a separate proposal quota', async t => {
  const f = fixture(t);
  const action = await f.pending();
  const extra = f.source();
  assert.equal((await f.executor.propose(extra.context, pin, extra.card, execution)).status, 'unavailable');
  f.executor.cancel(action.id, action.button());
  for (let i = 0; i < 5; i++) {
    const next = await f.pending();
    f.executor.cancel(next.id, next.button());
  }
  assert.equal((await f.executor.propose(extra.context, pin, extra.card, execution)).status, 'rate_limited');
  assert.equal(f.reads.length, 6);
  f.advance(60_000);
  await f.pending(extra);
});

test('rolling claim quotas cover both requester and guild across connections', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-actions-'));
  const file = join(dir, 'actions.db');
  const f = fixture(t, file);
  const second = openDatabase(file);
  t.after(() => second.close());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createDiscordActionStore(second, f.now);
  const executor = f.executorFor(store);
  for (let i = 0; i < 16; i++) {
    const action = await f.pending(f.source(i < 3 ? {} : { actor: nextId() }));
    const result = await executor.confirm(action.id, action.button());
    assert.equal(result.status, i < 15 ? 'succeeded' : 'rate_limited');
  }
  const limited = await f.pending(f.source());
  assert.equal((await executor.confirm(limited.id, limited.button())).status, 'rate_limited');
  f.advance(60_000);
  const next = await f.pending();
  assert.equal((await executor.confirm(next.id, next.button())).status, 'succeeded');
  assert.equal(f.requests.length, 16);
});

test('requester claim quota alone rejects the fourth claim across different messages', async t => {
  const f = fixture(t);
  for (let i = 0; i < 4; i++) {
    const next = await f.pending();
    assert.equal((await f.executor.confirm(next.id, next.button())).status, i < 3 ? 'succeeded' : 'rate_limited');
  }
  assert.equal(f.requests.length, 3);
});

test('two worker processes compete for a pending CAS and exactly one gets a claim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alya-cas-'));
  try {
    const file = join(dir, 'actions.db');
    const db = openDatabase(file);
    const store = createDiscordActionStore(db);
    const click1 = nextId();
    const click2 = nextId();
    const action = store.reserve({ guildId, channelId, actorId, messageId: nextId(), sourceId: nextId(),
      cardMessageId: nextId(), action: pin, policyVersion: 1 });
    assert.equal(action.status, 'proposed');
    assert.equal(store.preview(action.id, false), true);
    const script = `
      import { openDatabase } from './dist/db/database.js';
      import { createDiscordActionStore } from './dist/db/discord-actions.js';
      const [file, id, click] = process.argv.slice(1);
      const db = openDatabase(file);
      console.log(createDiscordActionStore(db).claim(id, click, 1));
      db.close();`;
    try {
      const outputs = await Promise.all([click1, click2].map(id => promisify(execFile)(process.execPath,
        ['--input-type=module', '--eval', script, file, action.id, id])));
      assert.deepEqual(outputs.map(output => output.stdout.trim()).sort(), ['claimed', 'unavailable']);
      assert.ok([click1, click2].includes(store.get(action.id).confirmationId));
      assert.equal(db.prepare("SELECT count(*) FROM discord_action_audit WHERE event = 'claimed'").pluck().get(), 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('opposite actions on one message share the same in-flight lock', async t => {
  const f = fixture(t);
  const one = await f.pending();
  f.pins.set(one.message, true);
  const two = await f.pending(f.source({ actor: nextId(), message: one.message }), unpin);
  f.pins.set(one.message, false);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.state.send = async () => { entered.resolve(); return release.promise; };
  const first = f.executor.confirm(one.id, one.button());
  await entered.promise;
  try {
    assert.equal((await f.executor.confirm(two.id, two.button())).status, 'target_busy');
  } finally {
    release.resolve(new Response(null, { status: 204 }));
  }
  assert.equal((await first).status, 'succeeded');
  assert.equal(f.requests.length, 1);
});

test('policy and snapshot are rechecked at the front of the actual REST queue', async t => {
  const f = fixture(t);
  const other = nextId();
  const one = await f.pending();
  const two = await f.pending(f.source({ actor: other }));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.state.send = async () => { entered.resolve(); return release.promise; };
  const first = f.executor.confirm(one.id, one.button());
  await entered.promise;
  const second = f.executor.confirm(two.id, two.button());
  f.blockedActors.add(other);
  release.resolve(new Response(null, { status: 204 }));
  assert.equal((await first).status, 'succeeded');
  assert.equal((await second).reason, 'requester_permissions');

  const changed = await f.pending();
  f.pins.set(changed.message, true);
  assert.equal((await f.executor.confirm(changed.id, changed.button())).reason, 'target_changed');
  const result = await f.executor.propose(f.source({ message: changed.message }).context, pin, nextId(), execution);
  assert.equal(result.status, 'no_op');
  assert.equal(f.requests.length, 1);
});

test('expiry or cancellation during the final policy read prevents any write', async t => {
  const f = fixture(t);
  const action = await f.pending();
  f.state.messageHook = async () => f.advance(120_000);
  assert.equal((await f.executor.confirm(action.id, action.button())).status, 'expired');
  f.state.messageHook = async () => {};
  const another = await f.pending();
  const controller = new AbortController();
  f.state.messageHook = async () => controller.abort();
  assert.equal((await f.executor.confirm(another.id, another.button(), controller.signal)).status, 'cancelled');
  assert.equal(f.requests.length, 0);
});

test('403, 404 and 429 are definite responses and 5xx is unknown without a hidden write retry', async t => {
  for (const [status, outcome, reason] of [[403, 'denied', 'forbidden'], [404, 'denied', 'not_found'],
    [429, 'rate_limited', 'discord_rate_limit'], [502, 'execution_unknown', 'transport_error']]) {
    await t.test(`HTTP ${status}`, async subtest => {
      const f = fixture(subtest);
      const action = await f.pending();
      f.state.send = async () => new Response(JSON.stringify({ message: 'must not be persisted', retry_after: 20 }), {
        status, headers: { 'Content-Type': 'application/json' },
      });
      const result = await f.executor.confirm(action.id, action.button());
      assert.equal(result.status, outcome);
      assert.ok(f.events(action.id).some(event => event.event === outcome && event.reason === reason));
      assert.equal(f.requests.length, 1);
      assert.equal(f.reads.length, status === 502 ? 3 : 2);
      if (status === 429) {
        assert.equal(result.retryAfterMs, 20_000);
        const next = await f.pending();
        assert.equal((await f.executor.confirm(next.id, next.button())).status, 'rate_limited');
        assert.equal(f.requests.length, 1);
      }
    });
  }
});

test('a lost response after a write records observation once and can never report success', async t => {
  const f = fixture(t);
  const action = await f.pending();
  const controller = new AbortController();
  f.state.send = async (_url, { signal }) => {
    f.pins.set(action.message, true);
    controller.abort();
    signal.throwIfAborted();
  };
  const result = await f.executor.confirm(action.id, action.button(), controller.signal);
  assert.equal(result.status, 'execution_unknown');
  assert.equal(result.observation, 'desired_state');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.events(action.id).slice(-3), [
    { event: 'execution_unknown', reason: 'timeout_after_send' },
    { event: 'reconciling', reason: null },
    { event: 'reconciled', reason: 'desired_state' },
  ]);
  await f.executor.recoverInterrupted();
  assert.equal(f.reads.length, 3);
});

test('restart reconciles interrupted sends once with current permissions and expires unsent claims', async t => {
  const f = fixture(t);
  const sent = await f.pending();
  assert.equal(f.store.claim(sent.id, nextId(), 1), 'claimed');
  assert.equal(f.store.markSending(sent.id, randomUUID()), true);
  const unsent = await f.pending();
  assert.equal(f.store.claim(unsent.id, nextId(), 1), 'claimed');
  const hiddenActor = nextId();
  const hidden = await f.pending(f.source({ actor: hiddenActor }));
  assert.equal(f.store.claim(hidden.id, nextId(), 1), 'claimed');
  assert.equal(f.store.markSending(hidden.id, randomUUID()), true);
  f.blockedActors.add(hiddenActor);
  f.pins.set(sent.message, true);

  const restarted = f.executorFor();
  await restarted.recoverInterrupted();
  assert.equal(f.store.get(sent.id).status, 'sending');
  f.advance(30_000);
  await Promise.all([restarted.recoverInterrupted(), f.executorFor().recoverInterrupted()]);
  assert.equal(f.store.get(unsent.id).status, 'claimed');
  f.advance(90_000);
  await restarted.recoverInterrupted();
  assert.equal(f.store.get(unsent.id).status, 'expired');
  assert.equal(f.store.get(sent.id).status, 'execution_unknown');
  assert.equal(f.events(sent.id).at(-1).reason, 'desired_state');
  assert.equal(f.events(hidden.id).at(-1).reason, 'unavailable');
  assert.equal(f.reads.length, 4);
  assert.equal(f.requests.length, 0);
  f.advance(30 * 86_400_000 + 1);
  await restarted.recoverInterrupted();
  assert.equal(f.store.get(sent.id), undefined);
  assert.equal(f.events(sent.id).length, 0);
});

test('audit failure at the send boundary prevents HTTP and post-send audit failure remains recoverable', async t => {
  const f = fixture(t);
  f.db.exec(`CREATE TRIGGER fail_sending BEFORE INSERT ON discord_action_audit WHEN new.event = 'sending'
    BEGIN SELECT raise(ABORT, 'broken audit'); END;`);
  const blocked = await f.pending();
  assert.equal((await f.executor.confirm(blocked.id, blocked.button())).status, 'execution_failed');
  assert.equal(f.store.get(blocked.id).attemptId, null);
  assert.equal(f.requests.length, 0);
  f.db.exec(`DROP TRIGGER fail_sending;
    CREATE TRIGGER fail_success BEFORE INSERT ON discord_action_audit WHEN new.event = 'succeeded'
    BEGIN SELECT raise(ABORT, 'broken audit'); END;`);
  const sent = await f.pending();
  assert.equal((await f.executor.confirm(sent.id, sent.button())).status, 'execution_unknown');
  assert.equal(f.store.get(sent.id).status, 'sending');
  assert.equal(f.requests.length, 1);
  f.advance(30_000);
  await f.executor.recoverInterrupted();
  assert.equal(f.events(sent.id).at(-1).reason, 'different_state');
  assert.equal(f.requests.length, 1);
});
