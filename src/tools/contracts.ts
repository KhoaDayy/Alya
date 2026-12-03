export type ToolTurnKind = 'discord' | 'heartbeat';
export type ToolEffect = 'read' | 'write' | 'billable';
export const discordActionNames = [
  'discord_get_server_info', 'discord_get_member_info', 'discord_pin_message', 'discord_unpin_message',
] as const;
export type DiscordAction = typeof discordActionNames[number];
export type ToolPermission = 'read_archive' | 'remember_current_message' | 'manage_heartbeat' | 'read_heartbeat_activity'
  | DiscordAction;

export type ToolAvailability =
  | { status: 'available' }
  | { status: 'unavailable'; reason: 'provider_not_configured' | 'vision_disabled' };

export type ToolMetadata = {
  readonly turns: readonly ToolTurnKind[];
  /** Extra grants for this tool. The caller checks channel access throughout the turn. */
  readonly permissions: readonly ToolPermission[];
  readonly effects: readonly [ToolEffect, ...ToolEffect[]];
  /** Narrow the declared effects for a call with schema-validated arguments. */
  readonly effectsForArgs?: (args: unknown) => ToolMetadata['effects'];
  readonly resultLimitBytes: number;
  readonly availability: ToolAvailability;
};

export type ToolErrorCode = 'invalid_args' | 'denied' | 'unavailable' | 'timeout' | 'cancelled'
  | 'rate_limited' | 'blocked' | 'execution_failed' | 'execution_unknown' | 'result_budget_exceeded';

export type ToolFailure = {
  readonly code: ToolErrorCode;
  /** A message safe to include in the model transcript. */
  readonly message: string;
  /** True only when the adapter knows a transient failure occurred before execution. */
  readonly retryable?: boolean;
};

export type ToolResult<Data = unknown> =
  | { readonly status: 'ok'; readonly data: Data }
  | { readonly status: 'partial'; readonly data: Data; readonly issues: readonly ToolFailure[] }
  | ({ readonly status: 'error' } & ToolFailure);

export type ToolExecutionContext = {
  readonly signal: AbortSignal;
  /** Recheck before making another request or committing a side effect after an await. */
  readonly isAllowed: () => boolean;
};

/** Dispatch metadata suitable for tracing. Include only a known, registered name. */
export type ToolDispatchEvent = {
  readonly turnId: string;
  readonly turnKind: ToolTurnKind;
  /** An internal correlation ID suitable for storage in the trace. */
  readonly callId: string;
  /** One-based position of this call in the turn. */
  readonly callIndex: number;
  readonly toolName?: string;
  /** Digest of the operator-approved generation for a skill_view call. */
  readonly skillDigest?: string;
  readonly attempts: number;
  readonly durationMs: number;
  readonly truncated: boolean;
} & (
  | { readonly status: 'ok' | 'partial' }
  | { readonly status: 'error'; readonly code: ToolErrorCode }
);

/** Called after output screening. Both limits apply to serialized UTF-8 bytes. */
export type ToolResultFormatter = (input: {
  readonly toolName: string;
  readonly result: ToolResult;
  readonly resultLimitBytes: number;
  readonly remainingTurnBytes: number;
}) => {
  /** Serialized JSON for the model-facing tool message. */
  readonly content: string;
  readonly bytes: number;
  readonly truncated: boolean;
  /** A whole-result formatter can replace the result with a failure before it reaches the model. */
  readonly failure?: ToolFailure;
};
