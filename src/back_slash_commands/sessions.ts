import type { Bot } from 'grammy';
import { opencode } from '../opencode_config/opencode';

export function registerSessions(bot: Bot): void {
  bot.command('sessions', async ctx => {
    try {
      const sessions = await opencode.listSessions();
      const lines = sessions.slice(0, 10).map(s => `• ${s.title ?? '(untitled)'}\n  ${s.id}`);
      await ctx.reply(lines.join('\n') || 'No sessions.');
    } catch (err) {
      await ctx.reply(`Failed: ${(err as Error).message}`);
    }
  });
}
