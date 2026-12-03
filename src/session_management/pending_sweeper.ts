import type { Bot } from 'grammy';
import type { InlineKeyboard } from 'grammy';
import { config } from '../agent_config/config';
import { log } from '../session_logging/log';
import { internalSessions, opencode } from '../opencode_config/opencode';
import { nextToken } from '../agent_config/callback_tokens';
import {
  type PendingBase,
  minutes,
  PENDING_SWEEP_MS,
  pendingPermissions,
  pendingQuestions,
  permissionKeyboard,
  questionKeyboard,
  retireButtons,
} from './pending_interactions';

/** Broadcasts a message the way relay.ts's own `send()` does, and reports the first message id. */
type Broadcast = (text: string, keyboard?: InlineKeyboard) => Promise<number | undefined>;

/**
 * Owns the lifecycle of permission/question blocks across restarts and time.
 *
 * This is session management, not event relaying: relay.ts hands it events as
 * they happen (a block appears, a session dies) and otherwise leaves it alone
 * to reconcile on boot and sweep on an interval. Pulled out of relay.ts so the
 * live event-handling path (`handle()`) isn't tangled up with restart recovery
 * and TTL bookkeeping that runs independently of any single event.
 */
export class PendingSweeper {
  constructor(private bot: Bot, private broadcast: Broadcast) { }

  /**
   * Re-post buttons for permissions the server is still waiting on.
   *
   * `pendingPermissions` lives in memory, so a restart orphans every Approve
   * button already in the chat: the tokens they carry are gone, the session
   * stays blocked, and nothing sent from Telegram will ever run again. Reading
   * the server's own pending list on boot is what makes a crash cost seconds
   * instead of needing someone to answer the permission over the API by hand.
   *
   * Never throws — a bridge that will not start because reconciliation failed
   * is strictly worse than one that starts without it.
   */
  async reconcilePermissions(): Promise<number> {
    let restored = 0;
    try {
      const pending = await opencode.listPermissions();
      if (!Array.isArray(pending) || pending.length === 0) {
        log.info('reconcile', 'no permissions were left pending');
        return 0;
      }

      const tracked = new Set([...pendingPermissions.values()].map(p => p.requestID));
      for (const p of pending) {
        if (!p?.id || !p.sessionID) continue;
        if (internalSessions.has(p.sessionID)) continue;
        if (tracked.has(p.id)) continue;   // already answerable — do not double-post

        const token = nextToken();
        const entry: PendingBase = {
          requestID: p.id,
          sessionID: p.sessionID,
          // The server has been blocked on this since before the restart, but
          // how long is not in the pending list. Dating it from the restart is
          // the conservative read: it gives the user the full TTL to answer
          // rather than expiring a freshly re-posted button on arrival.
          askedAt: Date.now(),
          nudgedAt: Date.now(),
        };
        pendingPermissions.set(token, entry);
        const action = p.permission ?? p.action ?? 'unknown action';
        const detail = (p.patterns ?? p.resources ?? []).slice(0, 4).join('\n');
        entry.messageId = await this.broadcast(
          `🔐 <b>Permission still pending</b> (restored after restart)\n` +
          `<code>${action}</code>${detail ? `\n${detail}` : ''}`,
          permissionKeyboard(token),
        );
        restored++;
      }
      log.info('reconcile', `restored ${restored} pending permission(s)`);
    } catch (err) {
      log.warn('reconcile', `could not restore pending permissions: ${(err as Error).message}`);
    }
    return restored;
  }

  /**
   * Re-post buttons for questions the server is still waiting on.
   *
   * The incident this exists for, in full: a question was asked, the bridge
   * restarted, and `pendingQuestions` came back empty. The buttons already in
   * the chat carried tokens that no longer resolved to anything, the supersede
   * gate saw an empty map and so released nothing, and the sweep had no entry
   * to expire. The turn stayed blocked, and every prompt sent afterwards was
   * recorded and then silently never run — three in a row, with no reply and
   * nothing in the chat to explain it.
   *
   * `GET /question` is what makes this recoverable, exactly as `GET /permission`
   * does for the other half. Never throws, for the same reason.
   */
  async reconcileQuestions(): Promise<number> {
    let restored = 0;
    try {
      const pending = await opencode.listQuestions();
      if (!Array.isArray(pending) || pending.length === 0) {
        log.info('reconcile', 'no questions were left pending');
        return 0;
      }

      const tracked = new Set([...pendingQuestions.values()].map(q => q.requestID));
      for (const item of pending) {
        if (!item?.id) continue;
        if (item.sessionID && internalSessions.has(item.sessionID)) continue;
        if (tracked.has(item.id)) continue;   // already answerable — do not double-post
        const q = item.questions?.[0];
        if (!q) continue;

        const token = nextToken();
        const entry = {
          requestID: item.id,
          sessionID: item.sessionID ?? '',
          question: q,
          askedAt: Date.now(),
          nudgedAt: Date.now(),
          messageId: undefined as number | undefined,
        };
        pendingQuestions.set(token, entry);
        entry.messageId = await this.broadcast(
          `❓ <b>${q.header ?? 'Question'}</b> (restored after restart)\n${q.question ?? ''}`,
          questionKeyboard(token, q),
        );
        restored++;
      }
      log.info('reconcile', `restored ${restored} pending question(s)`);
    } catch (err) {
      log.warn('reconcile', `could not restore pending questions: ${(err as Error).message}`);
    }
    return restored;
  }

  /**
   * Forget everything a dead session was blocked on.
   *
   * Called only from `session.error`, never from `session.idle`. A turn that
   * errored can no longer consume an answer, so clearing is safe. Idle is not:
   * whether opencode reports idle *while* waiting on a permission is not
   * settled, and clearing on a wrong guess would revoke a button the user is
   * about to press — strictly worse than the leak it would fix. The sweep below
   * catches the idle case authoritatively instead.
   */
  async clearPendingFor(sessionID: string): Promise<void> {
    for (const [token, p] of [...pendingPermissions]) {
      if (p.sessionID !== sessionID) continue;
      pendingPermissions.delete(token);
      await retireButtons(this.bot, p.messageId);
    }
    for (const [token, q] of [...pendingQuestions]) {
      if (q.sessionID !== sessionID) continue;
      pendingQuestions.delete(token);
      await retireButtons(this.bot, q.messageId);
    }
  }

  /**
   * Age out blocks nobody answered, and say so.
   *
   * Three passes, ordered so each shrinks the work of the next:
   *
   * 1. Drop permissions the server no longer lists. `GET /permission` is the
   *    authority — one answered in the TUI, or satisfied by a saved `always`
   *    rule, otherwise leaves the bridge's copy behind with live buttons. This
   *    is `reconcilePermissions` run in reverse.
   * 2. Expire anything past `pendingTtlMs`, *actively rejecting it* so the turn
   *    unblocks server-side and not merely in the chat. Forgetting a block
   *    locally would be the original bug with extra steps.
   * 3. Nudge whatever is still waiting, because the message holding the buttons
   *    scrolled off the phone several exchanges ago.
   *
   * Pass 1 runs against both `GET /permission` and `GET /question`, so a block
   * settled in the TUI is noticed within a sweep rather than lingering until
   * the TTL.
   */
  async sweepPending(): Promise<void> {
    const now = Date.now();

    try {
      const live = new Set((await opencode.listPermissions()).map(p => p.id));
      for (const [token, p] of [...pendingPermissions]) {
        if (live.has(p.requestID)) continue;
        pendingPermissions.delete(token);
        log.info('pending', `permission ${p.requestID} resolved elsewhere — retiring buttons`);
        await retireButtons(this.bot, p.messageId);
      }
    } catch (err) {
      // Server unreachable. Leaving the entries alone is the right call: they
      // may well still be live, and the TTL below is the backstop regardless.
      log.debug('pending', `permission reconcile skipped: ${(err as Error).message}`);
    }

    try {
      const live = new Set((await opencode.listQuestions()).map(q => q.id));
      for (const [token, q] of [...pendingQuestions]) {
        if (live.has(q.requestID)) continue;
        pendingQuestions.delete(token);
        log.info('pending', `question ${q.requestID} resolved elsewhere — retiring buttons`);
        await retireButtons(this.bot, q.messageId);
      }
    } catch (err) {
      log.debug('pending', `question reconcile skipped: ${(err as Error).message}`);
    }

    for (const [token, p] of [...pendingPermissions]) {
      if (now - p.askedAt < config.pendingTtlMs) continue;
      pendingPermissions.delete(token);
      try {
        await opencode.replyPermission(p.requestID, p.sessionID, 'reject');
      } catch (err) {
        log.debug('pending', `expiring ${p.requestID} failed: ${(err as Error).message}`);
      }
      await retireButtons(this.bot, p.messageId);
      await this.broadcast(
        `⏳ <b>Permission expired</b>\nUnanswered for ${minutes(config.pendingTtlMs)}, ` +
        `so it was denied and the turn released.`,
      );
    }

    for (const [token, q] of [...pendingQuestions]) {
      if (now - q.askedAt < config.pendingTtlMs) continue;
      pendingQuestions.delete(token);
      try {
        await opencode.rejectQuestion(q.requestID);
      } catch (err) {
        log.debug('pending', `expiring ${q.requestID} failed: ${(err as Error).message}`);
      }
      await retireButtons(this.bot, q.messageId);
      await this.broadcast(
        `⏳ <b>Question expired</b>\nUnanswered for ${minutes(config.pendingTtlMs)}, ` +
        `so the turn was released. Send your answer as a normal message to carry on.`,
      );
    }

    // Whatever survived both passes is genuinely still holding the turn.
    const due = [...pendingPermissions.values(), ...pendingQuestions.values()]
      .filter(e => now - e.nudgedAt >= config.pendingNudgeMs);
    if (due.length === 0) return;
    for (const e of due) e.nudgedAt = now;
    await this.broadcast(
      `⏳ <b>Still waiting on you</b>\n` +
      `${pendingPermissions.size} permission(s), ${pendingQuestions.size} question(s) — ` +
      `the turn stays blocked until they are answered.\n` +
      `A permission needs a button. A question also clears itself if you just send your next prompt.`,
    );
  }

  /** Run the sweep for the life of the process; stops with the abort signal. */
  startPendingSweeper(signal: AbortSignal): void {
    const id = setInterval(() => {
      void this.sweepPending().catch(err =>
        log.warn('pending', `sweep failed: ${(err as Error).message}`),
      );
    }, PENDING_SWEEP_MS);
    signal.addEventListener('abort', () => clearInterval(id));
  }
}
