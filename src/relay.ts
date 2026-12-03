import type { Bot } from 'grammy';
import { InlineKeyboard, InputFile } from 'grammy';
import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import os from 'node:os';
import { config } from './agent_config/config';
import { log, noteWorking } from './session_logging/log';
import { internalSessions, opencode, type OpencodeEvent } from './opencode_config/opencode';
import { TG_LIMIT, extractImagePaths, renderTool, splitAt, toTelegramHtml } from './agent_behavior/render';
import { explainAttachmentRejection } from './input_preprocessing/input_justification/vision';
import { chats } from './session_logging/broadcast_chats';
import type { TurnState } from './agent_behavior/turn_state';
import { busySessions, lastWorkAt, openTools } from './session_management/session_watchdog';
import {
  type PendingBase,
  pendingPermissions,
  pendingQuestions,
  permissionKeyboard,
  questionKeyboard,
} from './session_management/pending_interactions';
import { nextToken } from './agent_config/callback_tokens';
import { PendingSweeper } from './session_management/pending_sweeper';

export class Relay {
  private turns = new Map<string, TurnState>();
  private titles = new Map<string, string>();
  /** Part updates are cumulative and repeat, so a path must only be sent once. */
  private sentImages = new Set<string>();
  /** Owns restart recovery, TTL expiry and nudging for permission/question blocks. */
  private sweeper: PendingSweeper;

  constructor(private bot: Bot) {
    this.sweeper = new PendingSweeper(bot, (text, keyboard) => this.send(text, keyboard));
  }

  /**
   * Ship an image the agent just produced. Sent as a document, not a photo:
   * Telegram re-encodes photos to JPEG and caps the long side at 1280px, which
   * is exactly wrong for a UI screenshot you are trying to inspect.
   */
  private async sendImage(path: string, caption: string) {
    for (const chatId of chats()) {
      try {
        await this.bot.api.sendDocument(chatId, new InputFile(path), { caption });
      } catch (err) {
        console.error('[relay] sendDocument failed:', (err as Error).message);
      }
    }
  }

  /**
   * Send an arbitrary local file to every allowed chat, as a document.
   * Paths outside the home directory are refused on principle.
   */
  async sendFile(path: string): Promise<boolean> {
    const expanded = path.startsWith('~/') ? join(os.homedir(), path.slice(2)) : path;
    const resolved = resolve(expanded);
    if (!resolved.startsWith(os.homedir())) return false;
    if (!existsSync(resolved)) return false;
    for (const chatId of chats()) {
      try {
        await this.bot.api.sendDocument(chatId, new InputFile(resolved), {
          caption: `📄 ${basename(resolved)}`,
        });
      } catch (err) {
        console.error('[relay] sendFile failed:', (err as Error).message);
        return false;
      }
    }
    return true;
  }

  /**
   * Forward any images referenced in a chunk of agent output. Existence is
   * checked rather than assumed — the agent mentions plenty of image paths it
   * never created (globs, README references, files it only read about).
   */
  private async relayImages(text: string) {
    for (const path of extractImagePaths(text)) {
      if (this.sentImages.has(path)) continue;
      if (!existsSync(path)) continue;

      const stat = statSync(path);
      // Stale files are not candidates: `ls` output mentions every old
      // screenshot in the temp dir, and the dedupe set resets on restart, so
      // an mtime check is the only thing keeping a listing from re-sending
      // the lot.
      if (Date.now() - stat.mtimeMs > config.imageMaxAgeMs) continue;

      const bytes = stat.size;
      this.sentImages.add(path);   // marked before sending, so a failure is not retried forever
      if (bytes === 0) continue;
      if (bytes > config.maxImageBytes) {
        await this.send(`🖼 <code>${basename(path)}</code> is ${Math.round(bytes / 1e6)}MB — too large to send.`);
        continue;
      }
      console.log('[relay] sending image:', path, bytes, 'bytes');
      await this.sendImage(path, `🖼 ${basename(path)}`);
    }
  }

  /** Broadcast to every allowlisted chat; returns the message id in the first one. */
  private async send(text: string, keyboard?: InlineKeyboard): Promise<number | undefined> {
    let first: number | undefined;
    for (const chatId of chats()) {
      try {
        const msg = await this.bot.api.sendMessage(chatId, text, {
          parse_mode: 'HTML',
          reply_markup: keyboard,
          link_preview_options: { is_disabled: true },
        });
        first ??= msg.message_id;
      } catch (err) {
        console.error('[relay] sendMessage failed:', (err as Error).message);
      }
    }
    return first;
  }

  private async edit(messageId: number, text: string) {
    for (const chatId of chats()) {
      try {
        await this.bot.api.editMessageText(chatId, messageId, text, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
      } catch (err) {
        const msg = (err as Error).message;
        // "message is not modified" is routine when a debounce fires twice.
        if (!msg.includes('not modified')) console.error('[relay] edit failed:', msg);
      }
    }
  }

  private state(sessionID: string): TurnState {
    let s = this.turns.get(sessionID);
    if (!s) {
      s = { order: [], parts: new Map(), committed: 0, reopenFence: false, lastSent: '', headerSent: false, skippedUser: false };
      this.turns.set(sessionID, s);
    }
    return s;
  }

  private async title(sessionID: string): Promise<string> {
    const cached = this.titles.get(sessionID);
    if (cached) return cached;
    try {
      const s = await opencode.getSession(sessionID);
      const t = s.title || sessionID;
      this.titles.set(sessionID, t);
      return t;
    } catch {
      return sessionID;
    }
  }

  private render(s: TurnState): string {
    return s.order
      .map(id => s.parts.get(id) ?? '')
      .filter(Boolean)
      .join('\n')
      .trimStart();
  }

  private schedule(sessionID: string) {
    const s = this.state(sessionID);
    if (s.timer) return;
    s.timer = setTimeout(() => {
      s.timer = undefined;
      void this.flush(sessionID);
    }, config.editIntervalMs);
  }

  /** Push whatever has accumulated, spilling into new messages past the length cap. */
  private async flush(sessionID: string) {
    const s = this.turns.get(sessionID);
    if (!s) return;

    const full = this.render(s);
    const raw = full.slice(s.committed);
    if (!raw.trim()) {
      log.debug('drop', `flush ${sessionID}: nothing new since last flush`);
      return;
    }
    log.debug('flush', `${sessionID}: ${raw.length} new chars`);
    // If the previous chunk closed mid-block, reopen the block so the fence
    // count in this chunk lines up with what Telegram already rendered.
    let pending = s.reopenFence ? '```\n' + raw : raw;

    if (!s.headerSent) {
      s.headerSent = true;
      await this.send(`▸ <b>${await this.title(sessionID)}</b>`);
    }

    while (pending.length > TG_LIMIT) {
      const cut = splitAt(pending, TG_LIMIT);
      let chunk = pending.slice(0, cut);
      // Odd fence count = cut landed inside a code block. Close it here so
      // this message is balanced; the next chunk will reopen it.
      const oddFence = ((chunk.match(/```/g) ?? []).length % 2) === 1;
      if (oddFence) chunk += '\n```';
      await this.commit(s, chunk);
      // committed counts raw chars only: the 4-char reopen prefix is synthetic.
      s.committed += cut - (s.reopenFence ? 4 : 0);
      s.reopenFence = oddFence;
      s.messageId = undefined;   // force a fresh message for the remainder
      s.lastSent = '';
      pending = full.slice(s.committed);
      if (s.reopenFence) pending = '```\n' + pending;
    }

    if (pending.trim()) await this.commit(s, pending);
  }

  private async commit(s: TurnState, text: string) {
    if (text === s.lastSent) return;
    const html = toTelegramHtml(text);
    if (s.messageId === undefined) {
      s.messageId = await this.send(html);
    } else {
      await this.edit(s.messageId, html);
    }
    s.lastSent = text;
  }

  private finish(sessionID: string) {
    const s = this.turns.get(sessionID);
    if (s?.timer) clearTimeout(s.timer);
    this.turns.delete(sessionID);
  }

  /** Re-post buttons for permissions the server is still waiting on after a restart. */
  reconcilePermissions(): Promise<number> {
    return this.sweeper.reconcilePermissions();
  }

  /** Re-post buttons for questions the server is still waiting on after a restart. */
  reconcileQuestions(): Promise<number> {
    return this.sweeper.reconcileQuestions();
  }

  /** Age out blocks nobody answered, and say so. Exposed for the test suite; see PendingSweeper. */
  private sweepPending(): Promise<void> {
    return this.sweeper.sweepPending();
  }

  /** Run the sweep for the life of the process; stops with the abort signal. */
  startPendingSweeper(signal: AbortSignal): void {
    this.sweeper.startPendingSweeper(signal);
  }

  async handle(event: OpencodeEvent) {
    const p = event.properties ?? {};

    // Bridge-internal sessions (reaction classification) share this event
    // stream but must never reach the chat.
    const sid: string | undefined = p.sessionID ?? p.info?.id ?? p.session?.id;
    if (sid && internalSessions.has(sid)) {
      log.debug('drop', `${event.type}: internal session ${sid}`);
      return;
    }
    // Past the internal filter, so this is real work on the user's turn.
    noteWorking(event.type);

    switch (event.type) {
      // Our own injections echo back on the stream — ignoring them keeps the
      // bridge from mirroring itself into a loop.
      case 'tui.prompt.append':
      case 'tui.toast.show':
      case 'tui.command.execute':
        log.debug('drop', `${event.type}: our own injection echoing back`);
        return;

      case 'session.status': {
        // The runner's live announcement: busy when a run executes, idle when it
        // ends, and `retry` between model-stream attempts — which is what a
        // provider that keeps refusing the stream emits, and is why the silence
        // watchdog can miscount a wedged run as working (it only watches
        // activity.working, which this bumps via noteWorking). Here the state
        // is exact: only busy and idle move the tracked set; retry leaves it
        // alone because the runner is still busy between attempts.
        const st = p.status as { type?: string } | undefined;
        if (!p.sessionID || !st?.type) return;
        if (st.type === 'busy') {
          busySessions.add(p.sessionID);
        } else if (st.type === 'idle') {
          busySessions.delete(p.sessionID);
          lastWorkAt.set(p.sessionID, Date.now());
        }
        return;
      }

      case 'message.part.updated': {
        const part = p.part;
        if (!part || !p.sessionID) {
          log.debug('drop', `${event.type}: no part or no sessionID`);
          return;
        }
        // Deltas arrive too, but part.text here is cumulative — which is exactly
        // what editMessageText wants, so we never reassemble fragments ourselves.
        if (part.type === 'text' && part.text) {
          const s = this.state(p.sessionID);
          // First text part of each turn is the user's own message echoed back — skip it.
          if (!s.skippedUser) {
            s.skippedUser = true;
            log.debug('drop', 'first text part of the turn (user echo)');
            return;
          }
          if (!s.parts.has(part.id)) s.order.push(part.id);
          s.parts.set(part.id, part.text);
          // The skip above means this part is genuinely the assistant's output —
          // the run is advancing, so the stuck-turn watchdog's baseline must move.
          lastWorkAt.set(p.sessionID, Date.now());
          await this.relayImages(part.text);
          this.schedule(p.sessionID);
        } else if (part.type === 'tool') {
          log.debug('relay', 'tool part:', part.tool, part.state?.status ?? '');
          // Track the tool's lifecycle so the watchdog can tell a long-running
          // execution apart from a run that never started doing anything.
          // Keyed by part id so concurrent tools do not clear each other.
          const toolKey = part.id ?? part.callID;
          const status = part.state?.status;
          if (status === 'pending' || status === 'running') {
            let tools = openTools.get(p.sessionID);
            if (!tools) {
              tools = new Map();
              openTools.set(p.sessionID, tools);
            }
            tools.set(toolKey, { toolId: part.tool });
          } else if (
            status === 'completed' ||
            status === 'error' ||
            status === 'cancelled' ||
            status === 'failed'
          ) {
            const tools = openTools.get(p.sessionID);
            if (tools) {
              tools.delete(toolKey);
              if (tools.size === 0) openTools.delete(p.sessionID);
            }
          }
          const line = renderTool(part);
          if (line === null) {
            log.debug('drop', `tool ${part.tool}: renderTool returned null`);
            return;
          }
          const s = this.state(p.sessionID);
          if (!s.parts.has(part.id)) s.order.push(part.id);
          s.parts.set(part.id, line);
          lastWorkAt.set(p.sessionID, Date.now());
          // Scan the invocation as well as the result: `cua-driver call
          // screenshot --screenshot-out-file <path>` prints only a one-line
          // summary, so the path exists nowhere but the command itself.
          if (part.state?.status === 'completed') {
            const input = part.state.input ?? {};
            await this.relayImages(
              [input.command, input.filePath, input.path, part.state.output]
                .filter(v => typeof v === 'string')
                .join('\n'),
            );
          }
          this.schedule(p.sessionID);
        } else {
          // reasoning / step-start / unrenderable deltas relay nothing but prove
          // the run is alive — a model still working must never look like a
          // wedge to the stuck-turn watchdog.
          lastWorkAt.set(p.sessionID, Date.now());
        }
        return;
      }

      case 'session.idle': {
        const sessionID = p.sessionID;
        if (!sessionID) return;
        busySessions.delete(sessionID);
        lastWorkAt.set(sessionID, Date.now());
        const s = this.turns.get(sessionID);
        if (s?.timer) clearTimeout(s.timer);
        if (s) s.timer = undefined;
        await this.flush(sessionID);
        this.finish(sessionID);
        return;
      }

      case 'session.error': {
        const msg = p.error?.data?.message ?? p.error?.name ?? 'unknown error';
        // A raw serde complaint names a message index and a variant name, and
        // connects to nothing the user did. If it is really the attachment
        // problem, say which one it is and how to get out of it.
        const hint = explainAttachmentRejection(String(msg));
        await this.send(`⚠️ <b>Session error</b>\n${msg}${hint ? `\n\n${hint}` : ''}`);
        if (p.sessionID) {
          // The run is over (failed) — the stuck-turn watchdog must not treat a
          // dead session as busy-and-advancing, nor abort it again.
          busySessions.delete(p.sessionID);
          lastWorkAt.set(p.sessionID, Date.now());
          this.finish(p.sessionID);
          // Nothing can answer a block on a turn that just died, and its
          // buttons would otherwise sit in the chat looking actionable.
          await this.sweeper.clearPendingFor(p.sessionID);
        }
        return;
      }

      case 'session.updated': {
        const s = p.info ?? p.session;
        if (s?.id && s.title) this.titles.set(s.id, s.title);
        return;
      }

      case 'permission.asked':
      case 'permission.v2.asked': {
        // v1 uses permission/patterns, v2 uses action/resources.
        const action = p.action ?? p.permission ?? 'unknown action';
        const resources: string[] = p.resources ?? p.patterns ?? [];
        const detail = resources.slice(0, 4).join('\n');
        log.info('relay', `permission asked (${action}) — turn is blocked until answered`);
        // The ids do NOT fit in a button: Telegram caps callback_data at 64
        // bytes and `perm|always|<permID>|<sessionID>` runs to ~71, so the whole
        // message failed with BUTTON_DATA_INVALID and the turn hung forever with
        // no way to approve it. Keep the ids here, put a short token in the button.
        const token = nextToken();
        const entry: PendingBase = {
          requestID: p.id,
          sessionID: p.sessionID,
          askedAt: Date.now(),
          nudgedAt: Date.now(),
        };
        pendingPermissions.set(token, entry);
        // A block is the run advancing to awaiting the user — the watchdog must
        // not read "busy + quiet" as wedged while a permission holds the turn.
        if (p.sessionID) lastWorkAt.set(p.sessionID, Date.now());
        const keyboard = permissionKeyboard(token);
        // Recorded before the send resolves so a press that arrives while the
        // API call is still in flight already finds the entry.
        entry.messageId = await this.send(
          `🔐 <b>Permission requested</b>\n<code>${action}</code>${detail ? `\n${detail}` : ''}`,
          keyboard,
        );
        return;
      }

      case 'question.asked':
      case 'question.v2.asked': {
        const questions = p.questions ?? [];
        const q = questions[0];
        if (!q) return;
        const qToken = nextToken();
        const keyboard = questionKeyboard(qToken, q);
        const qEntry = {
          requestID: p.id,
          sessionID: p.sessionID ?? '',
          question: q,
          askedAt: Date.now(),
          nudgedAt: Date.now(),
          messageId: undefined as number | undefined,
        };
        pendingQuestions.set(qToken, qEntry);
        log.info('relay', 'question asked — turn is blocked until answered');
        if (p.sessionID) lastWorkAt.set(p.sessionID, Date.now());
        qEntry.messageId = await this.send(
          `❓ <b>${q.header ?? 'Question'}</b>\n${q.question ?? ''}`,
          keyboard,
        );
        return;
      }

      default:
        // Not a drop worth worrying about, but the only way to discover a new
        // opencode event type is to see the ones nothing handles.
        log.debug('drop', `${event.type}: no handler`);
        return;
    }
  }
}
