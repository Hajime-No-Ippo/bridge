import type { Bot } from 'grammy';

// Single source of truth for the command list — /start and /help both send it,
// so the two can never drift apart.
export const HELP_TEXT =
  '/status — server health and sessions\n' +
  '/sessions — list recent sessions\n' +
  '/new [title] — start a fresh session (keeps the current model)\n' +
  '/rename <title> — rename current session\n' +
  '/model <provider/model-id> — switch model of current session\n' +
  '/screenshot — capture the TUI window\n' +
  '/post [title] — create a blog post\n' +
  '/quit — cancel blog posting\n' +
  '/stop — abort the running session\n' +
  '/whoami — your chat ID, what you are using\n' +
  '/help — this list\n' +
  '!cmd — run a shell command directly';

export function registerStart(bot: Bot): void {
  bot.command('start', ctx =>
    ctx.reply(
      'Bridged to opencode. Anything you send is typed into the attached TUI and submitted.\n\n' +
      HELP_TEXT,
    ),
  );
}

export function registerHelp(bot: Bot): void {
  bot.command('help', ctx => ctx.reply(HELP_TEXT));
}
