import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { DiscordActionDecision } from '../discord/action-policy.js';
import type { DiscordActionConfirmationBinding } from '../discord/action-targets.js';

const confirmationTtlMs = 120_000;
const quotaWindowMs = 60_000;
const retentionMs = 30 * 86_400_000;
export const discordActionSendTimeoutMs = 15_000;
// Give an aborting transport time to settle before another process recovers the attempt.
const recoveryGraceMs = 15_000;
const proposalQuota = { actor: 6, guild: 30 };
const claimQuota = { actor: 3, guild: 15 };

type ActiveStatus = 'proposed' | 'pending' | 'claimed' | 'sending';
export type DiscordActionOutcome = 'succeeded' | 'denied' | 'no_op' | 'expired' | 'cancelled'
  | 'rate_limited' | 'target_busy' | 'execution_failed' | 'execution_unknown';
type Reason = Extract<DiscordActionDecision, { status: 'denied' }>['reason'] | 'allowed'
  | 'policy_changed' | 'target_changed' | 'already_in_state' | 'claim_quota' | 'target_busy'
  | 'timeout_before_send' | 'timeout_after_send' | 'forbidden' | 'not_found' | 'discord_rate_limit'
  | 'transport_error' | 'interrupted_send';
export type DiscordActionObservation = 'desired_state' | 'different_state' | 'unavailable';

type Proposal = DiscordActionConfirmationBinding & {
  policyVersion: number;
  trace?: { turnId: string; callId: string };
};

export const heartbeatActionName = 'heartbeat_manage';
const heartbeatPolicyVersion = 1;
type HeartbeatProposal = Omit<Proposal, 'action' | 'policyVersion'> & {
  action: typeof heartbeatActionName;
  policyVersion: number;
  heartbeatPayload: string;
};

export type StoredDiscordAction = DiscordActionConfirmationBinding & {
  readonly id: string;
  readonly status: ActiveStatus | DiscordActionOutcome;
  readonly beforePinned: 0 | 1 | null;
  readonly policyVersion: number;
  readonly expiresAt: number;
  readonly confirmationId: string | null;
  readonly attemptId: string | null;
};

type StoredHeartbeatAction = Omit<StoredDiscordAction, 'action'> & {
  action: typeof heartbeatActionName;
  heartbeatPayload: string;
};

const columns = `id, guild_id AS guildId, channel_id AS channelId, actor_id AS actorId,
  source_id AS sourceId, card_message_id AS cardMessageId, message_id AS messageId, action, status,
  before_pinned AS beforePinned, policy_version AS policyVersion, expires_at AS expiresAt,
  confirmation_id AS confirmationId, attempt_id AS attemptId, heartbeat_payload AS heartbeatPayload`;

export function createDiscordActionStore(db: Database.Database, now = Date.now) {
  const insert = db.prepare(`INSERT INTO discord_pending_actions
    (id, guild_id, channel_id, actor_id, source_id, card_message_id, message_id, action, policy_version,
     turn_id, call_id, status, created_at, updated_at, expires_at, heartbeat_payload)
    VALUES (@id, @guildId, @channelId, @actorId, @sourceId, @cardMessageId, @messageId, @action, @policyVersion,
      @turnId, @callId, 'proposed', @at, @at, @expiresAt, @heartbeatPayload) ON CONFLICT DO NOTHING`);
  const get = db.prepare<[string], StoredDiscordAction | StoredHeartbeatAction>(`SELECT ${columns} FROM discord_pending_actions WHERE id = ?`);
  const addAudit = db.prepare(`INSERT INTO discord_action_audit (action_id, event, reason, occurred_at) VALUES (?, ?, ?, ?)`);
  type AuditEvent = ActiveStatus | DiscordActionOutcome | 'reconciling' | 'reconciled';
  const audit = (id: string, event: AuditEvent, at: number, reason?: Reason | DiscordActionObservation) =>
    addAudit.run(id, event, reason ?? null, at);

  const expire = db.prepare<[number, number], { id: string }>(`UPDATE discord_pending_actions SET status = 'expired', updated_at = ?
    WHERE status IN ('proposed', 'pending', 'claimed') AND expires_at <= ? RETURNING id`);
  const expired = (at: number) => {
    for (const { id } of expire.all(at, at)) audit(id, 'expired', at);
  };
  const count = (column: 'actor_id' | 'guild_id', time: 'created_at' | 'claimed_at') =>
    db.prepare<[string, number], number>(`SELECT count(*) FROM discord_pending_actions WHERE ${column} = ? AND ${time} > ?`).pluck();
  const actorProposals = count('actor_id', 'created_at');
  const guildProposals = count('guild_id', 'created_at');
  const actorClaims = count('actor_id', 'claimed_at');
  const guildClaims = count('guild_id', 'claimed_at');
  const activeTarget = db.prepare(`SELECT 1 FROM discord_pending_actions
    WHERE guild_id = @guildId AND channel_id = @channelId AND message_id = @messageId AND status IN ('claimed', 'sending')`);

  const reserve = db.transaction((input: Proposal | HeartbeatProposal) => {
    const at = now();
    expired(at);
    if (actorProposals.get(input.actorId, at - quotaWindowMs)! >= proposalQuota.actor ||
        guildProposals.get(input.guildId, at - quotaWindowMs)! >= proposalQuota.guild) return { status: 'rate_limited' } as const;
    const id = randomUUID();
    const { trace } = input;
    const validTrace = trace && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(trace.turnId) &&
      trace.callId.startsWith(`${trace.turnId}:`) && /^[1-9]\d{0,9}$/.test(trace.callId.slice(trace.turnId.length + 1));
    const expiresAt = at + confirmationTtlMs;
    const heartbeatPayload = input.action === heartbeatActionName ? input.heartbeatPayload : null;
    if (!insert.run({ ...input, id, at, expiresAt, heartbeatPayload, turnId: validTrace ? trace.turnId : null,
      callId: validTrace ? trace.callId : null }).changes) return { status: 'unavailable' } as const;
    audit(id, 'proposed', at);
    return { status: 'proposed', id, expiresAt } as const;
  });

  const transition = db.prepare(`UPDATE discord_pending_actions SET status = ?, updated_at = ? WHERE id = ? AND status = ?`);
  function change(id: string, expected: ActiveStatus, status: DiscordActionOutcome, at: number, reason?: Reason) {
    if (!transition.run(status, at, id, expected).changes) return false;
    audit(id, status, at, reason);
    return true;
  }

  const setPending = db.prepare(`UPDATE discord_pending_actions SET status = 'pending', before_pinned = ?, updated_at = ?
    WHERE id = ? AND status = 'proposed' AND expires_at > ?`);
  const preview = db.transaction((id: string, pinned: boolean | null) => {
    const at = now();
    expired(at);
    if (!setPending.run(pinned === null ? null : Number(pinned), at, id, at).changes) return false;
    audit(id, 'pending', at, 'allowed');
    return true;
  });

  const setClaim = db.prepare(`UPDATE discord_pending_actions SET status = 'claimed', confirmation_id = ?, claimed_at = ?, updated_at = ?
    WHERE id = ? AND status = 'pending' AND expires_at > ?`);
  const claim = db.transaction((id: string, confirmationId: string, policyVersion: number) => {
    const at = now();
    expired(at);
    const action = get.get(id);
    if (action?.status === 'expired') return 'expired';
    if (action?.status !== 'pending') return 'unavailable';
    if (action.policyVersion !== policyVersion) {
      change(id, 'pending', 'denied', at, 'policy_changed');
      return 'denied';
    }
    if (actorClaims.get(action.actorId, at - quotaWindowMs)! >= claimQuota.actor ||
        guildClaims.get(action.guildId, at - quotaWindowMs)! >= claimQuota.guild) {
      change(id, 'pending', 'rate_limited', at, 'claim_quota');
      return 'rate_limited';
    }
    if (activeTarget.get(action)) {
      change(id, 'pending', 'target_busy', at, 'target_busy');
      return 'target_busy';
    }
    if (!setClaim.run(confirmationId, at, at, id, at).changes) return 'unavailable';
    audit(id, 'claimed', at);
    return 'claimed';
  });

  const setSending = db.prepare(`UPDATE discord_pending_actions SET status = 'sending', attempt_id = ?, updated_at = ?
    WHERE id = ? AND status = 'claimed' AND expires_at > ?`);
  const markSending = db.transaction((id: string, attemptId: string) => {
    const at = now();
    expired(at);
    if (!setSending.run(attemptId, at, id, at).changes) return false;
    audit(id, 'sending', at, 'allowed');
    return true;
  });

  const finish = db.transaction((id: string, expected: ActiveStatus, outcome: DiscordActionOutcome, reason?: Reason) => {
    const at = now();
    expired(at);
    if (change(id, expected, outcome, at, reason)) return outcome;
    return get.get(id)?.status === 'expired' ? 'expired' : 'unavailable';
  });

  const confirmHeartbeat = db.transaction((id: string, confirmationId: string, apply: () => boolean) => {
    if (get.get(id)?.action !== heartbeatActionName) return 'unavailable';
    const claimed = claim(id, confirmationId, heartbeatPolicyVersion);
    if (claimed !== 'claimed') return claimed;
    return finish(id, 'claimed', apply() ? 'succeeded' : 'execution_failed');
  });

  const interrupted = db.prepare<[number, number, number], { id: string }>(`UPDATE discord_pending_actions
    SET status = 'execution_unknown', updated_at = ?
    WHERE status = 'sending' AND min(expires_at, updated_at + ?) <= ? RETURNING id`);
  const listUnknown = db.prepare<[], string>(`SELECT id FROM discord_pending_actions
    WHERE status = 'execution_unknown' AND reconciliation_id IS NULL`).pluck();
  const trim = db.prepare(`DELETE FROM discord_pending_actions WHERE updated_at < ?
    AND status NOT IN ('proposed', 'pending', 'claimed', 'sending')`);
  const recover = db.transaction(() => {
    const at = now();
    expired(at);
    for (const { id } of interrupted.all(at, discordActionSendTimeoutMs, at - recoveryGraceMs)) {
      audit(id, 'execution_unknown', at, 'interrupted_send');
    }
    trim.run(at - retentionMs);
    return listUnknown.all();
  });

  const startObservation = db.prepare<[string, number, string], StoredDiscordAction>(`UPDATE discord_pending_actions
    SET reconciliation_id = ?, updated_at = ? WHERE id = ? AND status = 'execution_unknown' AND reconciliation_id IS NULL
    RETURNING ${columns}`);
  const beginReconciliation = db.transaction((id: string) => {
    const at = now();
    const row = startObservation.get(randomUUID(), at, id);
    if (row) audit(id, 'reconciling', at);
    return row;
  });

  return {
    get(id: string) {
      const row = get.get(id);
      return row?.action === heartbeatActionName ? undefined : row;
    },
    getHeartbeat(id: string) {
      const row = get.get(id);
      return row?.action === heartbeatActionName ? row : undefined;
    },
    reserve: (input: Proposal) => reserve.immediate(input),
    reserveHeartbeat: (input: Omit<HeartbeatProposal, 'action' | 'policyVersion'>) =>
      reserve.immediate({ ...input, action: heartbeatActionName, policyVersion: heartbeatPolicyVersion }),
    confirmHeartbeat: confirmHeartbeat.immediate,
    preview: preview.immediate,
    claim: claim.immediate,
    markSending: markSending.immediate,
    finish: finish.immediate,
    recover: recover.immediate,
    beginReconciliation: beginReconciliation.immediate,
    recordObservation: (id: string, observation: DiscordActionObservation) => audit(id, 'reconciled', now(), observation),
  };
}

export type DiscordActionStore = ReturnType<typeof createDiscordActionStore>;
