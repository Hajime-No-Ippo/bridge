import type { Bot } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { log } from '../session_logging/log';
import { opencode } from '../opencode_config/opencode';
import { chats } from '../session_logging/broadcast_chats';
import { cb } from '../agent_config/callback_tokens';

/** Render a millisecond duration the way pending-block messages report it. */
export const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;

/**
 * How often relay.ts re-examines what a turn is blocked on.
 *
 * Deliberately far shorter than either threshold it enforces — it decides only
 * how late an expiry or a nudge can be. A sweep with nothing to do costs one
 * `GET /permission` against localhost.
 */
export const PENDING_SWEEP_MS = 30_000;

/**
 * What every block the turn is waiting on has to carry.
 *
 * The first three fields exist because none of them could be recovered later.
 * Without `sessionID` a question cannot be cleared when its session dies —
 * the map held only the request and the options, so there was no way to ask
 * "does this still belong to anything". Without `askedAt` nothing can expire.
 * Without `messageId` the buttons cannot be retired, so a resolved block keeps
 * a live-looking keyboard in the chat forever.
 */
export interface PendingBase {
  requestID: string;
  sessionID: string;
  /** Epoch ms the block started. TTL expiry and nudge cadence both read this. */
  askedAt: number;
  /** Epoch ms of the last reminder, so a nudge does not repeat every sweep. */
  nudgedAt: number;
  /** Telegram message carrying the buttons, so they can be stripped. */
  messageId?: number;
}

/** Question options, kept so a button press can be mapped back to its label. */
export const pendingQuestions = new Map<string, PendingBase & { question: any }>();

/**
 * Permission requests, kept so a button press can be mapped back to its request.
 *
 * The ids live here rather than in the button because Telegram allows only 64
 * bytes of callback_data — see CALLBACK_DATA_LIMIT in ./callback_tokens.
 */
export const pendingPermissions = new Map<string, PendingBase>();

/**
 * Strip the buttons off a prompt that can no longer be answered.
 *
 * Leaving them is what turns a resolved block into a confusing one: the
 * keyboard still looks actionable, and pressing it reports a failure the user
 * can do nothing about.
 *
 * Mirrors `edit()` in relay.ts in scope — the id came from the first
 * allowlisted chat, so on a multi-chat allowlist the other attempts fail and
 * are ignored. Same known gap, tracked in the README.
 */
export async function retireButtons(bot: Bot, messageId?: number): Promise<void> {
  if (messageId === undefined) return;
  for (const chatId of chats()) {
    try {
      await bot.api.editMessageReplyMarkup(chatId, messageId, { reply_markup: undefined });
    } catch {
      // Already edited, deleted, or another chat's id. Nothing to report.
    }
  }
}

/**
 * Drop every outstanding question because a new prompt is taking over.
 *
 * A question BLOCKS the turn and only its buttons can answer it. Typing the
 * answer instead of tapping — which is what anyone does once the option list
 * has scrolled off a phone screen — used to submit the text as a fresh prompt
 * and leave the block standing, so the session went quiet and stayed quiet with
 * nothing in the chat to say why. Reading a new prompt as "the user moved on"
 * and rejecting the question is what keeps the session live.
 *
 * Permissions are deliberately NOT superseded. Silently dropping an
 * Approve/Deny because someone typed would turn an ordinary message into a
 * security decision; those stay button-only until answered or expired.
 */
export async function supersedeQuestions(bot: Bot): Promise<number> {
  if (pendingQuestions.size === 0) return 0;
  const entries = [...pendingQuestions.values()];
  pendingQuestions.clear();   // cleared first: a reject that throws must not leave the block tracked
  for (const q of entries) {
    try {
      await opencode.rejectQuestion(q.requestID);
    } catch (err) {
      // Already gone is the ordinary case here, and nothing else is worth
      // failing the user's new prompt over.
      log.debug('pending', `reject ${q.requestID} failed: ${(err as Error).message}`);
    }
    await retireButtons(bot, q.messageId);
  }
  log.info('pending', `superseded ${entries.length} unanswered question(s) — new prompt takes over`);
  return entries.length;
}

/**
 * The Approve/Deny keyboard, built in exactly one place.
 *
 * Both the live `permission.asked` path and the restart-reconciliation path in
 * relay.ts need it, and two copies would be free to drift — which matters
 * because a malformed button here silently kills the entire message.
 */
export function permissionKeyboard(token: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('✅ Once', cb(`perm|once|${token}`))
    .text('♾️ Always', cb(`perm|always|${token}`))
    .text('⛔️ Deny', cb(`perm|reject|${token}`));
}

/**
 * The option keyboard for a question, built in exactly one place.
 *
 * Same reason as permissionKeyboard: the live `question.asked` path and the
 * restart-reconciliation path in relay.ts both need it, and two copies would
 * be free to drift in the one detail that silently kills the whole message —
 * button size.
 */
export function questionKeyboard(token: string, q: any): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  (q?.options ?? []).slice(0, 6).forEach((opt: any, i: number) => {
    keyboard.text(String(opt.label ?? opt).slice(0, 30), cb(`ask|${token}|${i}`)).row();
  });
  return keyboard;
}
