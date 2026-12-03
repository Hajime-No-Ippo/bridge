/** A turn's accumulated output, mid-stream, as relay.ts batches it into Telegram messages. */
export interface TurnState {
  order: string[];
  parts: Map<string, string>;
  committed: number;      // chars already finalized into earlier Telegram messages
  reopenFence: boolean;   // true when the last commit cut a code block in two
  messageId?: number;
  lastSent: string;
  timer?: ReturnType<typeof setTimeout>;
  headerSent: boolean;
  skippedUser: boolean;   // skip the first text part of a turn (user's own echo)
}
