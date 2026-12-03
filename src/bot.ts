import { Bot } from 'grammy';
import { config } from './agent_config/config';
import { classifyReaction, FALLBACK_EMOJI } from './agent_behavior/classify';
import { activity, log } from './session_logging/log';
import { downloadAttachment, fetchAttachment } from './input_preprocessing/attachments';
import { pdfToImages } from './input_preprocessing/pdf_to_images';
import { OpencodeHttpError, opencode, type PromptPart } from './opencode_config/opencode';
import { pendingPermissions, pendingQuestions, supersedeQuestions } from './session_management/pending_interactions';
import { sessionBusy, sessionHasOpenTool, sessionWorkAt } from './session_management/session_watchdog';
import { registerRename } from './back_slash_commands/rename';
import { registerModel } from './back_slash_commands/model';
import { registerNew } from './back_slash_commands/new_session';
import { registerWhoami } from './back_slash_commands/whoami';
import { registerStart, registerHelp } from './back_slash_commands/help';
import { registerStatus } from './back_slash_commands/status';
import { registerSessions } from './back_slash_commands/sessions';
import { registerStop } from './back_slash_commands/stop';
import { registerScreenshot } from './back_slash_commands/screenshot';
import { consumePendingPost, registerPost, registerQuit } from './back_slash_commands/post';
import { checkAttachment, parseDeny } from './input_preprocessing/input_justification/vision';
import { createPost } from './agent_tools/post_new_blogs';

/** Parsed once — ATTACHMENT_DENY cannot change without a restart anyway. */
const denyList = parseDeny(config.attachmentDeny);

// Per-session force-abort timers armed by submitTurn. Replaced on the next
// submit to the same session (one live watchdog per session); a timer that
// fires against a session which has since gone idle is a no-op, so stale
// entries for abandoned sessions are harmless.
const stuckTimers = new Map<string, ReturnType<typeof setTimeout>>();

// When each session was last force-aborted by the stuck-turn watchdog, so a
// doomed run cannot thrash the server in a user-resend loop.
const lastStuckAbortAt = new Map<string, number>();

export function createBot(): Bot {
  const bot = new Bot(config.botToken);

  // Allowlist gate. /whoami is the one thing a stranger may call, so they can be
  // told their ID — it reveals nothing and makes first-time setup possible.
  bot.use(async (ctx, next) => {
    const chatId = ctx.chat?.id;
    if (chatId !== undefined && config.allowedChatIds.has(chatId)) return next();

    const text = ctx.message?.text ?? '';
    if (text.startsWith('/whoami') || text.trim() === '!whoami') {
      await ctx.reply(`Your chat ID is ${chatId}. Add it to TELEGRAM_ALLOWED_CHAT_IDS.`);
      return;
    }
    console.warn(`[bot] rejected chat ${chatId} (@${ctx.from?.username ?? '?'})`);
    await ctx.reply('Not authorised.');
  });

  registerWhoami(bot);
  registerStart(bot);
  registerHelp(bot);
  registerStatus(bot);
  registerSessions(bot);
  registerStop(bot);
  registerScreenshot(bot);
  registerRename(bot);
  registerModel(bot);
  registerNew(bot);
  registerPost(bot);
  registerQuit(bot);

  bot.on('callback_query:data', async ctx => {
    const [kind, ...rest] = ctx.callbackQuery.data.split('|');

    if (kind === 'perm') {
      const [reply, token] = rest;
      // The ids are held server-side; the button only carries a short token,
      // because the full pair overflows Telegram's 64-byte callback_data cap.
      const pending = pendingPermissions.get(String(token));
      if (!pending) {
        await ctx.answerCallbackQuery('That permission prompt is no longer pending');
        return;
      }
      try {
        await opencode.replyPermission(
          pending.requestID,
          pending.sessionID,
          reply as 'once' | 'always' | 'reject',
        );
        pendingPermissions.delete(String(token));
        await ctx.answerCallbackQuery(`Replied: ${reply}`);
        await ctx.editMessageReplyMarkup({ reply_markup: undefined });
        await ctx.reply(reply === 'reject' ? '⛔️ Denied' : `✅ Approved (${reply})`);
      } catch (err) {
        // Already resolved — by an `always` rule granted moments earlier, or
        // because the turn moved on. The answer simply is not needed, so retire
        // the buttons quietly instead of reporting a failure the user cannot act on.
        if (err instanceof OpencodeHttpError && err.isPermissionGone) {
          pendingPermissions.delete(String(token));
          log.info('permission', `${pending.requestID} was already resolved — retiring buttons`);
          await ctx.answerCallbackQuery('Already handled');
          await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => { });
          return;
        }
        log.error('permission', 'reply failed:', (err as Error).message);
        await ctx.answerCallbackQuery('Failed');
        await ctx.reply(`Permission reply failed: ${(err as Error).message}`);
      }
      return;
    }

    if (kind === 'ask') {
      const [token, index] = rest;
      const entry = pendingQuestions.get(String(token));
      if (!entry) {
        await ctx.answerCallbackQuery('That question is no longer pending');
        return;
      }
      const { requestID, question } = entry;
      const label = question?.options?.[Number(index)]?.label;
      try {
        await opencode.replyQuestion(requestID, [[String(label ?? index)]]);
        pendingQuestions.delete(String(token));
        await ctx.answerCallbackQuery(`Answered: ${label}`);
        await ctx.editMessageReplyMarkup({ reply_markup: undefined });
      } catch (err) {
        // Mirrors the permission branch above: the question was already settled
        // — answered in the TUI, or superseded by a prompt sent since. Retire
        // the buttons quietly rather than reporting a failure that names
        // nothing the user can do about it.
        if (err instanceof OpencodeHttpError && err.isQuestionGone) {
          pendingQuestions.delete(String(token));
          log.info('question', `${requestID} was already resolved — retiring buttons`);
          await ctx.answerCallbackQuery('Already handled');
          await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => { });
          return;
        }
        log.error('question', 'answer failed:', (err as Error).message);
        await ctx.answerCallbackQuery('Failed');
        await ctx.reply(`Answer failed: ${(err as Error).message}`);
      }
      return;
    }

    await ctx.answerCallbackQuery();
  });

  /**
   * Resolve the session, submit, arm the silence watchdog, react.
   *
   * Shared by the text and attachment handlers — the two differ only in the
   * parts they build, and keeping one copy of the submit path is what stops the
   * session-resolution ordering below from being got right in one and wrong in
   * the other.
   */
  async function submitTurn(
    ctx: any,
    parts: PromptPart[],
    opts: { classifyOn?: string; label: string },
  ): Promise<void> {
    try {
      // A question BLOCKS the turn and only its buttons can answer it, so a new
      // prompt sent while one is outstanding used to queue behind a block this
      // message could never clear — the session simply went quiet. Sending
      // anything at all is the user moving on, so retire the question first.
      const dropped = await supersedeQuestions(bot);
      if (dropped) {
        await ctx.reply(
          `❓ ${dropped === 1 ? 'An unanswered question was' : `${dropped} unanswered questions were`} ` +
          'dismissed — your message goes in as a new prompt instead.',
        );
      }
      // Permissions are NOT dismissed the same way: a typed message must never
      // stand in for Approve/Deny. All the bridge can do is say why the turn is
      // still stuck, so the block is visible instead of silent.
      if (pendingPermissions.size > 0) {
        await ctx.reply(
          `🔐 ${pendingPermissions.size} permission request(s) still waiting — the turn stays ` +
          'blocked until you tap Once / Always / Deny.',
        );
      }

      const session = await opencode.currentSession();

      const emojiPromise = opts.classifyOn ? classifyReaction(opts.classifyOn) : undefined;
      await opencode.showToast(`telegram: ${opts.label.slice(0, 40)}`, 'info');

      const before = activity.working;
      // Per-session evidence baseline for the stuck-turn watchdog: promptAsync
      // returns 204 even when a previous wedged run holds the session (the new
      // prompt silently queues behind a run that never finishes), so "the call
      // returned" is not proof the turn is running.
      const workBaseline = sessionWorkAt(session.id);
      await opencode.promptAsync(session.id, parts);
      log.info('prompt', `submitted (${opts.label}) to ${session.id}`);

      setTimeout(() => {
        if (activity.working !== before) return;
        log.warn('silence', `no session activity ${config.silenceWarnMs}ms after submit`);
        void ctx
          .reply(
            '🔇 The prompt was accepted but nothing is processing it.\n' +
            `Session: <code>${session.id}</code>\n` +
            'Check the opencode server is still up and the session is not blocked.',
            { parse_mode: 'HTML' },
          )
          .catch((err: Error) => log.error('silence', 'warn failed:', err.message));
      }, config.silenceWarnMs);

      // Force-abort backstop. The silence warning above only reads global
      // activity.working, which busy/retry status flips from a failing provider
      // can satisfy — so a wedged run could keep the session busy forever with
      // the user none the wiser. This compares the SESSION's own last-work
      // timestamp against the baseline captured before submit, and aborts once
      // a stuck session sits busy with no produced work for stuckAbortMs.
      if (config.stuckAbortMs > 0) {
        const prev = stuckTimers.get(session.id);
        if (prev) clearTimeout(prev);
        stuckTimers.set(
          session.id,
          setTimeout(() => {
            stuckTimers.delete(session.id);
            void recoverStuckTurn(ctx, session.id, workBaseline);
          }, config.stuckAbortMs),
        );
      }

      await ctx.react(FALLBACK_EMOJI).catch(() => { });
      if (emojiPromise) {
        const emoji = await emojiPromise;
        if (emoji !== FALLBACK_EMOJI) await ctx.react(emoji).catch(() => { });
      }
    } catch (err) {
      log.error('prompt', 'turn failed:', (err as Error).message);
      if (err instanceof OpencodeHttpError && err.isBusy) {
        await ctx.reply(
          '🗂 This session is already running a turn, so the prompt could not ' +
          'get in.\nSend <code>/stop</code> to abort it, or <code>/new</code> ' +
          'for a fresh session. Your prompt can be sent again once the session is clear.',
          { parse_mode: 'HTML' },
        );
        return;
      }
      await ctx.reply(`Could not reach opencode: ${(err as Error).message}`);
    }
  }

  /**
   * Abort a turn that was accepted but has produced no work for stuckAbortMs.
   *
   * Guarded so it fires only on the exact failure it exists for: a run that is
   * STILL busy yet has not advanced since the submit that armed it. Anything
   * making real progress (work timestamp moved), a live tool (a long `!cmd`),
   * and anything no longer busy (already ended) are left alone. Aborting is the
   * only way to recover: the server's runner is in-memory and an interrupt is
   * what forces it back to Idle and lets the next prompt actually run.
   */
  async function recoverStuckTurn(ctx: any, sessionID: string, baseline: number | undefined): Promise<void> {
    // A run that ended while the timer was pending is not stuck.
    if (!sessionBusy(sessionID)) return;
    // A live tool is legitimately quiet for minutes out of the agent's hands —
    // never auto-abort user-initiated executions.
    if (sessionHasOpenTool(sessionID)) return;

    const work = sessionWorkAt(sessionID);
    if (work !== undefined) {
      // Any work at all counts as progress when we had no baseline yet; on a
      // real baseline, only a strictly-newer timestamp means the run moved.
      if (baseline === undefined || work > baseline) return;
    }

    // Dedupe: a model that is simply broken will re-wedge on resend. Do not
    // hammer it with an abort every stuckAbortMs.
    const last = lastStuckAbortAt.get(sessionID);
    if (last && Date.now() - last < 2 * 60 * 1000) return;
    lastStuckAbortAt.set(sessionID, Date.now());

    log.warn('stuck', `force-aborting ${sessionID} — still busy ${config.stuckAbortMs}ms with no work`);
    try {
      await opencode.abort(sessionID);
    } catch (err) {
      log.error('stuck', 'abort failed:', (err as Error).message);
      await ctx
        .reply(
          `⚠️ <b>Turn looks stuck</b>\nSession: <code>${sessionID}</code>\n` +
          'It was accepted but produced nothing for a while, and the bridge ' +
          'could not interrupt it. Let it settle, then send <code>/stop</code> ' +
          'or start fresh with <code>/new</code>.',
          { parse_mode: 'HTML' },
        )
        .catch(() => { });
      return;
    }
    await ctx
      .reply(
        `⚠️ <b>Turn was stuck — force-aborted</b>\nSession: <code>${sessionID}</code>\n` +
        'It was accepted but produced nothing for a while, so the bridge ' +
        'interrupted it. Send your prompt again to retry, or <code>/new</code> ' +
        'if the model itself is misbehaving.',
        { parse_mode: 'HTML' },
      )
      .catch(() => { });
  }

  /**
   * PDF fallback: the model cannot read PDF but does read images, so render
   * each page to a PNG and submit those instead of refusing.
   *
   * Returns true when the message was handled — whether it succeeded or failed
   * with an explanation the user can act on — false when the caller should fall
   * back to the plain refusal.
   */
  async function sendPdfAsImages(ctx: any, doc: any, caption: string): Promise<boolean> {
    const got = await downloadAttachment(ctx, {
      fileId: doc.file_id,
      filename: doc.file_name,
      mime: doc.mime_type,
      declaredSize: doc.file_size,
    });
    if ('error' in got) {
      await ctx.reply(`Could not take that file — ${got.error}`);
      return true;
    }

    const converted = await pdfToImages(got.buf);
    if ('error' in converted) {
      await ctx.reply(`Could not convert the PDF to images — ${converted.error}`);
      return true;
    }

    const base = (got.filename || 'document').replace(/\.pdf$/i, '');
    const parts: PromptPart[] = converted.pages.map((data, i) => ({
      type: 'file',
      mime: 'image/png',
      filename: `${base}-p${i + 1}.png`,
      url: `data:image/png;base64,${data.toString('base64')}`,
    }));
    const n = converted.pages.length;
    const text = caption || `Look at the ${n} page${n === 1 ? '' : 's'} of the attached PDF and describe what they contain.`;

    await submitTurn(
      ctx,
      [...parts, { type: 'text', text }],
      {
        classifyOn: caption || undefined,
        label: `PDF ${got.filename} (${n} page${n === 1 ? '' : 's'}) + ${text.length} chars`,
      },
    );
    return true;
  }

  // Photos, and documents sent as files. Telegram delivers a photo as an array
  // of sizes smallest-first, so the last entry is the full-resolution one —
  // taking any other gives the model a thumbnail to squint at.
  bot.on(['message:photo', 'message:document'], async ctx => {
    const doc = ctx.message?.document;
    const photo = ctx.message?.photo?.at(-1);
    const caption = (ctx.message?.caption ?? '').trim();

    // Checked BEFORE the download: an attachment the model cannot read poisons
    // the session permanently once it is in the history, and there is no reason
    // to pull 8MB over the wire only to refuse it.
    const check = await checkAttachment(
      doc?.mime_type ?? (photo ? 'image/jpeg' : undefined),
      doc?.file_name,
      denyList,
    );
    if (!check.allow) {
      // PDF → images: when the model cannot read PDF but does read images, render
      // the pages and send those instead of refusing. The one refusal with a
      // working fallback — try it before telling the user no.
      if (doc && check.modality === 'pdf' && check.accepted?.includes('image')) {
        if (await sendPdfAsImages(ctx, doc, caption)) return;
      }
      await ctx.reply(check.message!, { parse_mode: 'HTML' });
      return;
    }

    const got = await fetchAttachment(ctx, {
      fileId: doc?.file_id ?? photo!.file_id,
      filename: doc?.file_name,
      mime: doc?.mime_type,
      declaredSize: doc?.file_size ?? photo?.file_size,
    });

    if ('error' in got) {
      await ctx.reply(`Could not take that file — ${got.error}`);
      return;
    }

    // The caption is the prompt. Without one there is no instruction at all, so
    // supply a neutral default rather than sending a bare file and hoping.
    const text = caption || 'Look at the attached file and describe what it contains.';
    await submitTurn(
      ctx,
      [got.part, { type: 'text', text }],
      { classifyOn: caption || undefined, label: `${got.filename} + ${text.length} chars` },
    );
  });

  bot.on('message:text', async ctx => {
    const text = ctx.message.text;
    if (text.startsWith('/')) return;

    // Check if this chat is in the /post flow
    const pending = consumePendingPost(ctx.chat.id);
    if (pending) {
      const title = pending.title || text.split('\n')[0].slice(0, 80);
      await ctx.reply(`Creating post "${title}"...`);
      const result = createPost({ title, content: text });
      if (result.ok) {
        await ctx.reply(`Post created: ${result.slug}\nCommitted and pushed to origin.`);
      } else {
        await ctx.reply(`Failed to create post: ${result.error}`);
      }
      return;
    }

    // `!cmd` runs the shell directly instead of prompting the model. Note this
    // path is NOT gated by opencode's permission prompts — the command is
    // recorded as user-executed, so no Approve/Deny button appears for it.
    if (text.startsWith('!')) {
      const command = text.slice(1).trim();
      if (!command) return void (await ctx.reply('Usage: <code>!ls -la</code>', { parse_mode: 'HTML' }));
      try {
        const session = await opencode.currentSession();
        await opencode.showToast(`telegram !: ${command.slice(0, 40)}`, 'warning');
        await opencode.runShell(session.id, command);
        await ctx.react('⚡').catch(() => { });
      } catch (err) {
        // `!cmd` maps to /session/{id}/shell — the one operating route that
        // answers 409 when the runner is busy. A turn already in flight is the
        // normal reason, so say that plainly instead of dumping a conflict error.
        if (err instanceof OpencodeHttpError && err.isBusy) {
          await ctx.reply(
            '🔨 This session is busy — a turn is already running, and a shell ' +
            'command cannot start until it ends.\nWait for it to finish, send ' +
            '<code>/stop</code> to abort it, or <code>/new</code> for a fresh session.',
            { parse_mode: 'HTML' },
          );
          return;
        }
        await ctx.reply(`Shell failed: ${(err as Error).message}`);
      }
      return;
    }

    await submitTurn(ctx, [{ type: 'text', text }], {
      classifyOn: text,
      label: `${text.length} chars`,
    });
  });

  bot.catch(err => console.error('[bot] error:', err.message));

  return bot;
}
