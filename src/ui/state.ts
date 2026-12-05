// Server-side state behind interactive replies. A custom_id carries only an opaque id and a button index; everything
// that decides what a click means lives here, bound to one user, channel and card message, and can be used once.
import { randomUUID } from 'node:crypto';

export type UiBinding = { guildId: string; channelId: string; userId: string };
/**
 * Whether the card was built from the user's own input only. A card built while the turn held untrusted input (web, hub
 * skills, other people's messages, memory, images) is `untrusted`, and so is any turn started from it.
 */
export type UiTrust = 'user' | 'untrusted';
/**
 * What a button does. `reply` sends its text back into the conversation as the user's next message. Later kinds get
 * their own handlers; none of them carries approval rights, which stay with the existing confirmation stores.
 */
export type UiAction = { readonly kind: 'reply'; readonly text: string };
export type UiClaim<Action = UiAction> =
  | { status: 'ok'; action: Action; trust: UiTrust; cardMessageId: string }
  | { status: 'unknown' | 'expired' | 'foreign_user' | 'wrong_place' | 'used' };

type Entry<Action> = UiBinding & {
  actions: readonly Action[]; trust: UiTrust; expiresAt: number; cardMessageId?: string; used: boolean;
};

export const uiStateTtlMs = 10 * 60_000;
export const uiStateCapacity = 1_000;

/** `Action` lets other deterministic cards, such as /memory, keep their own button meanings in the same kind of store. */
export function createUiStateStore<Action extends object = UiAction>({ now = Date.now, ttlMs = uiStateTtlMs, capacity = uiStateCapacity } = {}) {
  const entries = new Map<string, Entry<Action>>();

  function prune(): void {
    const time = now();
    for (const [id, entry] of entries) if (entry.expiresAt <= time) entries.delete(id);
    // Map keeps insertion order, so the oldest cards go first when the store is full.
    for (const id of entries.keys()) {
      if (entries.size < capacity) break;
      entries.delete(id);
    }
  }

  return {
    /** Reserves state for a card that is about to be sent. The card is unusable until bind() records its message. */
    create(binding: UiBinding, actions: readonly Action[], trust: UiTrust): string {
      prune();
      const id = randomUUID();
      entries.set(id, { ...binding, actions: actions.map(action => ({ ...action })), trust, expiresAt: now() + ttlMs, used: false });
      return id;
    },
    bind(id: string, cardMessageId: string): void {
      const entry = entries.get(id);
      if (entry && !entry.cardMessageId) entry.cardMessageId = cardMessageId;
    },
    /** Returns a claimed card to use, for when the pick could not start a turn. */
    release(id: string): void {
      const entry = entries.get(id);
      if (entry) entry.used = false;
    },
    discard(id: string): void {
      entries.delete(id);
    },
    /**
     * Claims one button for a click. Only the bound user, in the bound channel and on the bound card, can claim, and only
     * once: the first valid claim consumes the whole card, so replays and double clicks are refused. The check and the
     * update run synchronously, so two concurrent clicks cannot both succeed.
     */
    claim(id: string, index: number, click: UiBinding & { messageId: string }): UiClaim<Action> {
      const entry = entries.get(id);
      if (!entry?.cardMessageId) return { status: 'unknown' };
      if (entry.guildId !== click.guildId || entry.channelId !== click.channelId || entry.cardMessageId !== click.messageId) {
        return { status: 'wrong_place' };
      }
      if (entry.used) return { status: 'used' };
      if (entry.expiresAt <= now()) {
        entries.delete(id);
        return { status: 'expired' };
      }
      if (entry.userId !== click.userId) return { status: 'foreign_user' };
      const action = entry.actions[index];
      if (!action) return { status: 'unknown' };
      entry.used = true;
      return { status: 'ok', action, trust: entry.trust, cardMessageId: entry.cardMessageId };
    },
    get size() {
      return entries.size;
    },
  };
}

export type UiStateStore<Action extends object = UiAction> = ReturnType<typeof createUiStateStore<Action>>;
