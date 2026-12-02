import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { RateLimitError, REST } from 'discord.js';
import type { ButtonInteraction, RequestMethod, RESTOptions } from 'discord.js';
import { discordActionSendTimeoutMs } from '../db/discord-actions.js';
import type { DiscordActionObservation, DiscordActionOutcome, DiscordActionStore, StoredDiscordAction } from '../db/discord-actions.js';
import type { ToolExecutionContext } from '../tools/contracts.js';
import type { DiscordActionDecision, DiscordActionPolicy } from './action-policy.js';
import { createDiscordActionConfirmationContext, resolveDiscordActionTarget } from './action-targets.js';
import type { DiscordActionContext, DiscordMessageAction } from './action-targets.js';

type WriteRoute = {
  fullRoute: `/channels/${string}`;
  method: RequestMethod.Put | RequestMethod.Delete;
};
type Delivery = { status: number; retryAfterMs?: number };
type Write = WriteRoute & {
  channelId: string;
  attemptId: string;
  signal: AbortSignal;
  verify: (wireSignal: AbortSignal) => Promise<() => void>;
};
type NetworkRequest = RESTOptions['makeRequest'];

// A fresh HTTPS request has no redirect, replay or retry path below the REST handler.
const requestOnce: NetworkRequest = (url, { method, headers, signal }) => new Promise((resolve, reject) => {
  const request = httpsRequest(url, { method, headers: headers as Record<string, string>, signal: signal ?? undefined, agent: false },
    async response => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk);
        const status = response.statusCode ?? 0;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined) responseHeaders.set(name, String(value));
        }
        const buffered = new Response(chunks.length ? Buffer.concat(chunks) : null, { status, headers: responseHeaders });
        resolve({
          body: null, status, headers: buffered.headers, ok: buffered.ok, statusText: response.statusMessage ?? '',
          get bodyUsed() { return buffered.bodyUsed; },
          text: () => buffered.text(), json: () => buffered.json(), arrayBuffer: () => buffered.arrayBuffer(),
        });
      } catch (error) {
        reject(error);
      }
    });
  request.on('error', reject);
  request.end();
});

/** Server-owned routes only. One shared instance for the action write lane. */
export function createDiscordActionTransport(token: string, request: NetworkRequest = requestOnce) {
  const current = new AsyncLocalStorage<{ write: Write; sent: boolean; status?: number; retryAfterMs?: number }>();
  // Some 429s have a sublimit without exhausting the REST bucket. Keep their cooldown even when the library rejects.
  const cooldowns = new Map<string, number>();
  const rest = new REST({
    retries: 0,
    timeout: discordActionSendTimeoutMs,
    rejectOnRateLimit: () => true,
    async makeRequest(url, init) {
      const state = current.getStore();
      if (!state || state.sent || !init.signal) throw new Error('Invalid Discord write attempt');
      const { write } = state;
      const begin = await write.verify(init.signal);
      const at = Date.now();
      for (const [key, until] of cooldowns) if (until <= at) cooldowns.delete(key);
      const blockedUntil = Math.max(cooldowns.get('global') ?? 0, cooldowns.get(write.channelId) ?? 0);
      if (blockedUntil > at) {
        state.retryAfterMs = blockedUntil - at;
        throw new Error('Discord write cooldown');
      }
      init.signal.throwIfAborted();
      begin();
      state.sent = true;
      const response = await request(url, init);
      state.status = response.status;
      if (response.status === 429) {
        const retry = response.headers.get('Retry-After');
        const seconds = retry === null ? Number((await response.json().catch(() => undefined) as { retry_after?: number } | undefined)?.retry_after)
          : Number(retry);
        const delay = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1_000) : 1_000;
        const global = response.headers.has('X-RateLimit-Global') || response.headers.get('X-RateLimit-Scope') === 'global';
        const scope = global ? 'global' : write.channelId;
        const until = Date.now() + delay;
        cooldowns.set(scope, Math.max(until, cooldowns.get(scope) ?? 0));
        state.retryAfterMs = delay;
      }
      return response;
    },
  }).setToken(token);

  return {
    async writeOnce(write: Write): Promise<Delivery> {
      const state: NonNullable<ReturnType<typeof current.getStore>> = { write, sent: false };
      try {
        await current.run(state, () => rest.request({
          fullRoute: write.fullRoute, method: write.method, signal: write.signal,
          reason: `Alya Discord action ${write.attemptId}`,
        }));
        if (state.status === undefined) throw new Error('Discord response missing');
        return { status: state.status };
      } catch (error) {
        if (state.retryAfterMs !== undefined) return { status: 429, retryAfterMs: state.retryAfterMs };
        if (error instanceof RateLimitError) return { status: 429, retryAfterMs: error.retryAfter };
        if (state.status !== undefined) return { status: state.status };
        throw error;
      }
    },
  };
}

type Denial = Extract<DiscordActionDecision, { status: 'denied' }>['reason'];
class StopBeforeSend extends Error {
  constructor(readonly outcome: 'denied' | 'expired' | 'cancelled',
    readonly reason?: Denial | 'timeout_before_send' | 'target_changed') { super(outcome); }
}

type ActionResult = {
  status: DiscordActionOutcome | 'unavailable';
  id?: string;
  reason?: StopBeforeSend['reason'];
  retryAfterMs?: number;
  observation?: DiscordActionObservation;
};
type PreviewResult = ActionResult | { status: 'pending'; id: string; expiresAt: number; beforePinned: boolean };
const desiredPinned = (action: DiscordMessageAction) => action === 'discord_pin_message';

export function createDiscordActionExecutor({ store, policy, transport, routeFor, policyVersion = 1, now = Date.now }: {
  store: DiscordActionStore;
  policy: DiscordActionPolicy;
  transport: ReturnType<typeof createDiscordActionTransport>;
  routeFor: (action: StoredDiscordAction) => WriteRoute;
  policyVersion?: number;
  now?: () => number;
}) {
  async function reconcile(id: string): Promise<DiscordActionObservation | undefined> {
    const row = store.beginReconciliation(id);
    if (!row) return;
    const signal = AbortSignal.timeout(15_000);
    const pinned = await policy.observeMessageState(row, () => !signal.aborted);
    const observation = pinned === undefined ? 'unavailable' : pinned === desiredPinned(row.action) ? 'desired_state' : 'different_state';
    store.recordObservation(id, observation);
    return observation;
  }

  return {
    async propose(context: DiscordActionContext | undefined, action: DiscordMessageAction, cardMessageId: string,
      execution: ToolExecutionContext, trace?: { turnId: string; callId: string }): Promise<PreviewResult> {
      if (context?.source !== 'message_context_menu' || !/^[1-9]\d{16,19}$/.test(cardMessageId)) return { status: 'denied' };
      const target = resolveDiscordActionTarget(context, { action });
      if (target?.kind !== 'message') return { status: 'denied' };
      const isActive = () => !execution.signal.aborted && execution.isAllowed();
      if (!isActive()) return { status: 'cancelled' };
      const { guildId, channelId, messageId } = target;
      const { actorId, sourceId } = context;
      const reservation = store.reserve({ guildId, channelId, messageId, actorId, sourceId, cardMessageId, action, policyVersion, trace });
      if (reservation.status !== 'proposed') return reservation;
      const { id, expiresAt } = reservation;
      const decision = await policy.authorize(context, { action }, () => isActive() && now() < expiresAt);
      if (!isActive()) return { id, status: store.finish(id, 'proposed', 'cancelled', 'cancelled') };
      if (decision.status === 'denied') {
        const status = store.finish(id, 'proposed', 'denied', decision.reason);
        return { id, status, reason: status === 'denied' ? decision.reason : undefined };
      }
      if (decision.target.kind !== 'message') return { id, status: store.finish(id, 'proposed', 'denied', 'invalid_context_or_target') };
      const { pinned } = decision.target;
      if (pinned === desiredPinned(action)) return { id, status: store.finish(id, 'proposed', 'no_op', 'already_in_state') };
      if (!store.preview(id, pinned)) return { id, status: 'expired' };
      return { status: 'pending', id, expiresAt, beforePinned: pinned };
    },

    cancel(id: string, event: ButtonInteraction): ActionResult {
      const row = store.get(id);
      if (!row || !createDiscordActionConfirmationContext(event, row)) return { status: 'unavailable' };
      return { id, status: store.finish(id, 'pending', 'cancelled') };
    },

    async confirm(id: string, event: ButtonInteraction, signal?: AbortSignal): Promise<ActionResult> {
      const row = store.get(id);
      if (!row) return { status: 'unavailable' };
      const context = createDiscordActionConfirmationContext(event, row);
      if (context?.source !== 'confirmation') return { status: 'unavailable' };
      if (signal?.aborted) return { status: 'cancelled' };
      const claim = store.claim(id, context.confirmationId, policyVersion);
      if (claim !== 'claimed') return { id, status: claim };

      const expiry = AbortSignal.timeout(Math.max(0, row.expiresAt - now()));
      const actionSignal = signal ? AbortSignal.any([signal, expiry]) : expiry;
      const checkDeadline = (wireSignal: AbortSignal) => {
        if (now() >= row.expiresAt) throw new StopBeforeSend('expired');
        if (signal?.aborted) throw new StopBeforeSend('cancelled', 'cancelled');
        if (wireSignal.aborted || actionSignal.aborted) throw new StopBeforeSend('cancelled', 'timeout_before_send');
      };
      const attemptId = randomUUID();
      let started = false;
      let delivery: Delivery;
      try {
        delivery = await transport.writeOnce({
          ...routeFor(row), channelId: row.channelId, signal: actionSignal, attemptId,
          async verify(wireSignal) {
            checkDeadline(wireSignal);
            const decision = await policy.authorize(context, { action: row.action },
              () => !wireSignal.aborted && !actionSignal.aborted && now() < row.expiresAt);
            checkDeadline(wireSignal);
            if (decision.status === 'denied') throw new StopBeforeSend('denied', decision.reason);
            if (decision.target.kind !== 'message' || Number(decision.target.pinned) !== row.beforePinned) {
              throw new StopBeforeSend('denied', 'target_changed');
            }
            return () => {
              checkDeadline(wireSignal);
              if (!store.markSending(id, attemptId)) throw new StopBeforeSend('expired');
              started = true;
            };
          },
        });
      } catch (error) {
        if (!started && error instanceof StopBeforeSend) {
          return { id, status: store.finish(id, 'claimed', error.outcome, error.reason),
            reason: error.reason };
        }
        const timedOut = actionSignal.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
        if (!started) return { id, status: store.finish(id, 'claimed', timedOut ? 'cancelled' : 'execution_failed',
          timedOut ? 'timeout_before_send' : 'transport_error') };
        return unknown(id, timedOut ? 'timeout_after_send' : 'transport_error');
      }

      const expected = started ? 'sending' : 'claimed';
      const { status, retryAfterMs } = delivery;
      const finish = (outcome: DiscordActionOutcome, reason?: Parameters<DiscordActionStore['finish']>[3]) => {
        const persisted = store.finish(id, expected, outcome, reason);
        return started && persisted !== outcome ? 'execution_unknown' : persisted;
      };
      try {
        if (status === 429) return { id, status: finish('rate_limited', 'discord_rate_limit'), retryAfterMs };
        if (!started) return { id, status: finish('execution_failed', 'transport_error') };
        if (status >= 200 && status < 300) return { id, status: finish('succeeded') };
        if (status === 403) return { id, status: finish('denied', 'forbidden') };
        if (status === 404) return { id, status: finish('denied', 'not_found') };
        if (status >= 400 && status < 500 && status !== 408) return { id, status: finish('execution_failed', 'transport_error') };
      } catch (error) {
        // The sending row is still durable. Recovery can inspect it after the lease expires.
        if (started) return { id, status: 'execution_unknown' };
        throw error;
      }
      return unknown(id, 'transport_error');
    },

    /** Call at startup and from periodic maintenance so another live process's lease can run out. */
    async recoverInterrupted(): Promise<void> {
      for (const id of store.recover()) await reconcile(id);
    },
  };

  async function unknown(id: string, reason: 'timeout_after_send' | 'transport_error'): Promise<ActionResult> {
    try {
      const status = store.finish(id, 'sending', 'execution_unknown', reason);
      const observation = status === 'execution_unknown' ? await reconcile(id) : undefined;
      return { id, status: 'execution_unknown', observation };
    } catch {
      return { id, status: 'execution_unknown' };
    }
  }
}
