import { MessageFlags } from 'discord.js';

export const privateReply = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } } as const;
