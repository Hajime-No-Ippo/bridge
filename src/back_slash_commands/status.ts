import type { Bot } from 'grammy';
import { config } from '../agent_config/config';
import { opencode } from '../opencode_config/opencode';

export function registerStatus(bot: Bot): void {
  bot.command('status', async ctx => {
    try {
      const health = await opencode.health();
      const sessions = await opencode.listSessions();
      await ctx.reply(
        `opencode: ${health.healthy ? 'healthy ✅' : 'unhealthy ⚠️'}\n` +
        `url: ${config.opencodeUrl}\n` +
        `sessions: ${sessions.length}`,
      );
    } catch (err) {
      await ctx.reply(`Cannot reach opencode at ${config.opencodeUrl}\n${(err as Error).message}`);
    }
  });
}
