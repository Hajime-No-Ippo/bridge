import type { Bot } from 'grammy';
import type { Relay } from '../relay';

/** /send <path> — forward a local file (under $HOME) to the allowed chats. */
export function registerSend(bot: Bot, relay: Relay): void {
  bot.command('send', async ctx => {
    const path = ctx.match?.trim();
    if (!path) return void (await ctx.reply('Usage: /send <path>'));
    const ok = await relay.sendFile(path);
    if (!ok) await ctx.reply('No such file (only paths under your home directory).');
  });
}
