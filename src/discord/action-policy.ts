import { ChannelType, DiscordAPIError, Constants, OverwriteType, PermissionFlagsBits, PermissionsBitField, Routes } from 'discord.js';
import type { Client, RESTGetAPIChannelMessageResult, RESTGetAPIChannelResult, RESTGetAPIChannelThreadMemberResult,
  RESTGetAPIGuildMemberResult, RESTGetAPIGuildResult, APIGuildChannel, APIRole, APIThreadChannel } from 'discord.js';
import type { DiscordActionRule } from '../config.js';
import type { DiscordAction } from '../tools/contracts.js';
import { resolveDiscordActionTarget } from './action-targets.js';
import type { DiscordActionConfirmationBinding, DiscordActionContext, DiscordActionRequest, DiscordActionTarget } from './action-targets.js';

const { ViewChannel, ReadMessageHistory, PinMessages, ManageThreads, UseApplicationCommands, Administrator } = PermissionFlagsBits;
const pinPermissions = ViewChannel | ReadMessageHistory | PinMessages;
const actionPolicy = {
  discord_get_server_info: { target: 'guild', risk: 'read', permissions: ViewChannel },
  discord_get_member_info: { target: 'member', risk: 'read', permissions: ViewChannel },
  discord_pin_message: { target: 'message', risk: 'confirmed_write', permissions: pinPermissions },
  discord_unpin_message: { target: 'message', risk: 'confirmed_write', permissions: pinPermissions },
} satisfies Record<DiscordAction, { target: DiscordActionTarget['kind']; risk: 'read' | 'confirmed_write'; permissions: bigint }>;

type GuildSnapshot = Pick<RESTGetAPIGuildResult, 'id' | 'name' | 'owner_id' | 'roles'>;
type MemberSnapshot = Pick<RESTGetAPIGuildMemberResult, 'user' | 'nick' | 'roles' | 'communication_disabled_until'>;
type ChannelSnapshot = Pick<APIGuildChannel | APIThreadChannel, 'id' | 'type' | 'guild_id' | 'parent_id' | 'permission_overwrites'>;
type MessageSnapshot = Pick<RESTGetAPIChannelMessageResult, 'id' | 'channel_id' | 'pinned' | 'type'> & { guild_id?: string };

export type DiscordActionReader = {
  botId(): string | undefined;
  guild(guildId: string): Promise<GuildSnapshot>;
  channel(channelId: string): Promise<ChannelSnapshot | undefined>;
  member(guildId: string, memberId: string): Promise<MemberSnapshot>;
  message(channelId: string, messageId: string): Promise<MessageSnapshot>;
  isThreadMember(threadId: string, memberId: string): Promise<boolean>;
};

/** Use REST GET directly so a policy check never reads from the Discord gateway caches. */
export function createDiscordActionReader(client: Pick<Client, 'rest' | 'user'>): DiscordActionReader {
  const { rest } = client;
  return {
    botId: () => client.user?.id,
    guild: guildId => rest.get(Routes.guild(guildId)) as Promise<RESTGetAPIGuildResult>,
    async channel(channelId) {
      const channel = await rest.get(Routes.channel(channelId)) as RESTGetAPIChannelResult;
      return 'guild_id' in channel ? channel : undefined;
    },
    member: (guildId, userId) => rest.get(Routes.guildMember(guildId, userId)) as Promise<RESTGetAPIGuildMemberResult>,
    message: (channelId, messageId) => rest.get(Routes.channelMessage(channelId, messageId)) as Promise<RESTGetAPIChannelMessageResult>,
    async isThreadMember(threadId, userId) {
      try {
        const member = await rest.get(Routes.threadMembers(threadId, userId)) as RESTGetAPIChannelThreadMemberResult;
        return member.id === threadId && member.user_id === userId;
      } catch (error) {
        if (error instanceof DiscordAPIError && error.status === 404) return false;
        throw error;
      }
    },
  };
}

type VerifiedTarget =
  | (Extract<DiscordActionTarget, { kind: 'guild' }> & { readonly name: string })
  | (Extract<DiscordActionTarget, { kind: 'member' }> & { readonly displayName: string })
  | (Extract<DiscordActionTarget, { kind: 'message' }> & { readonly pinned: boolean });

type DenialReason = 'invalid_context_or_target' | 'outside_scope' | 'requester_permissions' | 'bot_permissions'
  | 'requester_thread_access' | 'bot_thread_access' | 'unverified_discord_data' | 'cancelled';

export type DiscordActionDecision =
  | { readonly status: 'allowed'; readonly action: DiscordAction; readonly audience: 'channel' | 'requester';
      readonly target: VerifiedTarget }
  | { readonly status: 'denied'; readonly reason: DenialReason };

function deny(reason: DenialReason): DiscordActionDecision {
  return { status: 'denied', reason };
}

const textChannels = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
const threadParents = new Map<ChannelType, readonly ChannelType[]>([
  [ChannelType.PrivateThread, [ChannelType.GuildText]],
  [ChannelType.AnnouncementThread, [ChannelType.GuildAnnouncement]],
  [ChannelType.PublicThread, [ChannelType.GuildText, ChannelType.GuildForum, ChannelType.GuildMedia]],
]);

function memberRoles(guild: GuildSnapshot, member: MemberSnapshot): APIRole[] | undefined {
  const roles: APIRole[] = [];
  for (const id of new Set([guild.id, ...member.roles])) {
    const role = guild.roles.find(role => role.id === id);
    if (!role) return;
    roles.push(role);
  }
  return roles;
}

function permissionBits(value: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('Invalid Discord permission bitfield');
  return BigInt(value);
}

function channelPermissions(
  guild: GuildSnapshot, member: MemberSnapshot, channel: ChannelSnapshot,
): PermissionsBitField | undefined {
  const roles = memberRoles(guild, member);
  if (!roles || !channel.permission_overwrites) return;

  // Apply Discord's permissionsFor order to fresh role and overwrite data.
  let permissions = new PermissionsBitField(roles.map(role => permissionBits(role.permissions)));
  if (member.user.id === guild.owner_id || permissions.has(Administrator)) {
    permissions = new PermissionsBitField(PermissionsBitField.All);
  } else {
    const overwrites = channel.permission_overwrites;
    const everyone = overwrites.find(overwrite => overwrite.type === OverwriteType.Role && overwrite.id === guild.id);
    const roleOverwrites = overwrites.filter(overwrite => overwrite.type === OverwriteType.Role &&
      overwrite.id !== guild.id && roles.some(role => role.id === overwrite.id));
    const individual = overwrites.find(overwrite => overwrite.type === OverwriteType.Member && overwrite.id === member.user.id);
    permissions.remove(permissionBits(everyone?.deny ?? '0')).add(permissionBits(everyone?.allow ?? '0'))
      .remove(roleOverwrites.map(overwrite => permissionBits(overwrite.deny ?? '0')))
      .add(roleOverwrites.map(overwrite => permissionBits(overwrite.allow ?? '0')))
      .remove(permissionBits(individual?.deny ?? '0')).add(permissionBits(individual?.allow ?? '0'));
  }

  if (member.communication_disabled_until != null) {
    const timeout = Date.parse(member.communication_disabled_until);
    if (!Number.isFinite(timeout)) return;
    if (timeout > Date.now()) {
      return new PermissionsBitField(permissions.bitfield & (ViewChannel | ReadMessageHistory));
    }
  }
  return permissions;
}

type RoleHierarchyInput = {
  readonly guild: GuildSnapshot;
  readonly requester: MemberSnapshot;
  readonly bot: MemberSnapshot;
  readonly target: { readonly kind: 'member'; readonly member: MemberSnapshot }
    | { readonly kind: 'role'; readonly roleId: string };
  readonly protectedIds?: ReadonlySet<string>;
};

function outranks(role: APIRole, other: APIRole, guildId: string): boolean {
  if (role.id === other.id || role.id === guildId) return false;
  if (other.id === guildId) return true;
  return role.position === other.position ? BigInt(role.id) < BigInt(other.id) : role.position > other.position;
}

/** Hierarchy check for future moderation adapters. Call with fresh snapshots; each adapter also checks its own permissions. */
export function allowsDiscordRoleHierarchy({ guild, requester, bot, target, protectedIds }: RoleHierarchyInput): boolean {
  const requesterRoles = memberRoles(guild, requester);
  const botRoles = memberRoles(guild, bot);
  if (!requesterRoles || !botRoles) return false;

  let targetRoles: APIRole[] | undefined;
  if (target.kind === 'member') {
    const { user } = target.member;
    if (user.bot || user.system || user.id === guild.owner_id || user.id === requester.user.id || protectedIds?.has(user.id)) return false;
    targetRoles = memberRoles(guild, target.member);
  } else {
    const role = guild.roles.find(role => role.id === target.roleId);
    if (!role || role.managed || role.id === guild.id || protectedIds?.has(role.id)) return false;
    targetRoles = [role];
  }
  if (!targetRoles?.length) return false;

  const aboveTarget = (roles: APIRole[]) => roles.some(role => targetRoles.every(other => outranks(role, other, guild.id)));
  return (requester.user.id === guild.owner_id || aboveTarget(requesterRoles)) && aboveTarget(botRoles);
}

export function createDiscordActionPolicy({ reader, allowedGuildIds, actionRules, isChannelAllowed }: {
  reader: DiscordActionReader;
  allowedGuildIds: ReadonlySet<string>;
  actionRules: readonly DiscordActionRule[];
  isChannelAllowed: (guildId: string, channelId: string) => boolean;
}) {
  /** A decision is scoped to this check. Call again at each use, including before disclosure or execution. */
  async function authorize(
    context: DiscordActionContext | undefined,
    request: DiscordActionRequest,
    isActive: () => boolean = () => true,
  ): Promise<DiscordActionDecision> {
    const target = resolveDiscordActionTarget(context, request);
    if (!context || !target) return deny('invalid_context_or_target');
    return authorizeTarget(context, request.action, target, context.source === 'message' ? 'channel' : 'requester', isActive);
  }

  // Recovery can read the stored target under current permissions without recreating a write-capable context.
  async function observeMessageState(
    binding: Pick<DiscordActionConfirmationBinding, 'actorId' | 'guildId' | 'channelId' | 'messageId' | 'action'>,
    isActive: () => boolean = () => true,
  ): Promise<boolean | undefined> {
    const { guildId, channelId, messageId, action } = binding;
    if (action !== 'discord_pin_message' && action !== 'discord_unpin_message') return;
    const result = await authorizeTarget(binding, action, { kind: 'message', guildId, channelId, messageId }, 'requester', isActive);
    if (result.status === 'allowed' && result.target.kind === 'message' && isActive()) return result.target.pinned;
  }

  async function authorizeTarget(
    { guildId, channelId, actorId }: Pick<DiscordActionContext, 'guildId' | 'channelId' | 'actorId'>,
    action: DiscordAction,
    target: DiscordActionTarget,
    audience: 'channel' | 'requester',
    isActive: () => boolean,
  ): Promise<DiscordActionDecision> {
    const rule = actionPolicy[action];
    if (rule.target !== target.kind || (rule.risk === 'confirmed_write' && audience !== 'requester')) {
      return deny('invalid_context_or_target');
    }
    const inScope = (id: string) => allowedGuildIds.has(guildId) && isChannelAllowed(guildId, id);
    const enabled = () => inScope(channelId) && actionRules.some(entry =>
      entry.guildId === guildId && entry.channelId === channelId && entry.action === action);

    try {
      if (!isActive()) return deny('cancelled');
      if (!enabled()) return deny('outside_scope');
      const botId = reader.botId();
      if (!botId || botId === actorId) return deny('invalid_context_or_target');

      const [guild, channel, requester, bot] = await Promise.all([
        reader.guild(guildId), reader.channel(channelId), reader.member(guildId, actorId), reader.member(guildId, botId),
      ]);
      if (guild.id !== guildId || channel?.id !== channelId || channel.guild_id !== guildId ||
        requester.user.id !== actorId || requester.user.bot || requester.user.system || bot.user.id !== botId || !bot.user.bot) {
        return deny('unverified_discord_data');
      }

      const parents = threadParents.get(channel.type);
      let permissionChannel = channel;
      let parentId: string | undefined;
      if (parents) {
        if (!channel.parent_id || channel.parent_id === channelId) return deny('unverified_discord_data');
        parentId = channel.parent_id;
        if (!isActive()) return deny('cancelled');
        if (!enabled() || !inScope(parentId)) return deny('outside_scope');
        const parent = await reader.channel(parentId);
        if (parent?.id !== parentId || parent.guild_id !== guildId || !parents.includes(parent.type)) {
          return deny('unverified_discord_data');
        }
        permissionChannel = parent;
      } else if (!textChannels.has(channel.type)) {
        return deny('invalid_context_or_target');
      }

      const requesterPermissions = channelPermissions(guild, requester, permissionChannel);
      const botPermissions = channelPermissions(guild, bot, permissionChannel);
      if (!requesterPermissions || !botPermissions) return deny('unverified_discord_data');
      const required = rule.permissions;
      if (!requesterPermissions.has(required | (audience === 'channel' ? 0n : UseApplicationCommands))) {
        return deny('requester_permissions');
      }
      if (!botPermissions.has(required)) return deny('bot_permissions');

      const scopeStillAllowed = () => enabled() && (!parentId || inScope(parentId));
      if (!isActive()) return deny('cancelled');
      if (!scopeStillAllowed()) return deny('outside_scope');
      if (channel.type === ChannelType.PrivateThread) {
        const [requesterHasAccess, botHasAccess] = await Promise.all([
          requesterPermissions.has(ManageThreads) || reader.isThreadMember(channelId, actorId),
          botPermissions.has(ManageThreads) || reader.isThreadMember(channelId, botId),
        ]);
        if (!requesterHasAccess) return deny('requester_thread_access');
        if (!botHasAccess) return deny('bot_thread_access');
      }

      if (!isActive()) return deny('cancelled');
      if (!scopeStillAllowed()) return deny('outside_scope');
      let verified: VerifiedTarget;
      switch (target.kind) {
        case 'guild':
          if (typeof guild.name !== 'string') return deny('unverified_discord_data');
          verified = { ...target, name: guild.name };
          break;
        case 'member': {
          const member = target.memberId === actorId ? requester : await reader.member(guildId, target.memberId);
          if (member.user.id !== target.memberId) return deny('unverified_discord_data');
          const displayName = member.nick ?? member.user.global_name ?? member.user.username;
          if (typeof displayName !== 'string') return deny('unverified_discord_data');
          verified = { ...target, displayName };
          break;
        }
        case 'message': {
          const message = await reader.message(channelId, target.messageId);
          if (message.id !== target.messageId || message.channel_id !== channelId ||
            (message.guild_id != null && message.guild_id !== guildId) || typeof message.pinned !== 'boolean' ||
            !Constants.NonSystemMessageTypes.some(type => type === message.type)) return deny('unverified_discord_data');
          verified = { ...target, pinned: message.pinned };
          break;
        }
      }

      if (!isActive()) return deny('cancelled');
      if (!scopeStillAllowed()) return deny('outside_scope');
      return { status: 'allowed', action, audience, target: verified };
    } catch {
      return deny('unverified_discord_data');
    }
  }

  return { authorize, observeMessageState };
}

export type DiscordActionPolicy = ReturnType<typeof createDiscordActionPolicy>;
