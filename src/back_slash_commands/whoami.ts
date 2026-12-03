import type { Bot } from 'grammy';
import { opencode } from '../opencode_config/opencode';

export function registerWhoami(bot: Bot): void {
  bot.command('whoami', async ctx => {
    const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);
    const lines = [`Chat ID: ${ctx.chat.id} ✅ allowed`];
    try {
      const session = await opencode.pinnedSession();
      if (session) {
        const model = session.model
          ? `${session.model.providerID}/${session.model.id}`
          : 'n/a';
        const t = session.tokens ?? {};
        const tokens = `${fmt(t.input ?? 0)} in / ${fmt(t.output ?? 0)} out` +
          (t.reasoning ? ` / ${fmt(t.reasoning)} reasoning` : '');
        const cost = session.cost ? `$${session.cost.toFixed(2)}` : '$0.00';
        lines.push(
          `Session: ${session.title ?? session.slug ?? session.id}`,
          `Model: ${model}`,
          `Tokens: ${tokens}`,
          `Cost: ${cost}`,
        );
      }
    } catch {
      lines.push('Session: unavailable');
    }
    await ctx.reply(lines.join('\n'));
  });
}
