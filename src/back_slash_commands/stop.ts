import type { Bot } from 'grammy';
import { opencode } from '../opencode_config/opencode';

export function registerStop(bot: Bot): void {
  bot.command('stop', async ctx => {
    try {
      const session = await opencode.pinnedSession();
      if (!session) return void (await ctx.reply('No session to abort.'));
      await opencode.abort(session.id);
      await ctx.reply(`Aborted ${session.title ?? session.id}`);
    } catch (err) {
      await ctx.reply(`Failed: ${(err as Error).message}`);
    }
  });
}
