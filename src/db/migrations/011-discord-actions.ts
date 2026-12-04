export function discordActionSchema(heartbeat = false) {
  return `
  CREATE TABLE discord_pending_actions (
    id TEXT PRIMARY KEY NOT NULL,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    source_id TEXT NOT NULL UNIQUE,
    card_message_id TEXT NOT NULL UNIQUE,
    message_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('discord_pin_message', 'discord_unpin_message'${heartbeat ? ", 'heartbeat_manage'" : ''})),
    before_pinned INTEGER CHECK (before_pinned IN (0, 1)),
    policy_version INTEGER NOT NULL,
    turn_id TEXT,
    call_id TEXT,
    status TEXT NOT NULL CHECK (status IN (
      'proposed', 'pending', 'claimed', 'sending', 'succeeded', 'denied', 'no_op',
      'expired', 'cancelled', 'rate_limited', 'target_busy', 'execution_failed', 'execution_unknown'
    )),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    claimed_at INTEGER,
    confirmation_id TEXT UNIQUE,
    attempt_id TEXT UNIQUE,
    reconciliation_id TEXT UNIQUE${heartbeat ? ',\n    heartbeat_payload TEXT CHECK ((action = \'heartbeat_manage\') = (heartbeat_payload IS NOT NULL))' : ''}
  );

  CREATE UNIQUE INDEX discord_actions_pending_actor ON discord_pending_actions (guild_id, channel_id, actor_id)
    WHERE status IN ('proposed', 'pending');
  CREATE UNIQUE INDEX discord_actions_active_target ON discord_pending_actions (guild_id, channel_id, message_id)
    WHERE status IN ('claimed', 'sending');
  CREATE INDEX discord_actions_proposals_actor ON discord_pending_actions (actor_id, created_at);
  CREATE INDEX discord_actions_proposals_guild ON discord_pending_actions (guild_id, created_at);
  CREATE INDEX discord_actions_claims_actor ON discord_pending_actions (actor_id, claimed_at) WHERE claimed_at IS NOT NULL;
  CREATE INDEX discord_actions_claims_guild ON discord_pending_actions (guild_id, claimed_at) WHERE claimed_at IS NOT NULL;
  CREATE INDEX discord_actions_status ON discord_pending_actions (status, expires_at);

  CREATE TABLE discord_action_audit (
    id INTEGER PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES discord_pending_actions(id) ON DELETE CASCADE,
    event TEXT NOT NULL,
    reason TEXT,
    occurred_at INTEGER NOT NULL
  );
  CREATE INDEX discord_action_audit_action ON discord_action_audit (action_id, id);
`;
}

export default discordActionSchema();
