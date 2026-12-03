import type { Bot } from 'grammy';

// Tracks chats that are mid- /post flow — awaiting blog content.
const pendingPosts = new Map<number, { title?: string; summary?: string }>();

/** Take (and clear) a chat's pending /post, if any — used by the text handler. */
export function consumePendingPost(chatId: number): { title?: string; summary?: string } | undefined {
  const pending = pendingPosts.get(chatId);
  pendingPosts.delete(chatId);
  return pending;
}

export function registerPost(bot: Bot): void {
  bot.command('post', async ctx => {
    const title = (ctx.message?.text ?? '')
      .replace(/^\/post\s*/i, '')
      .trim();

    pendingPosts.set(ctx.chat.id, { title: title || undefined });
    await ctx.reply(
      title
        ? `Title: "${title}"\nPlease send your blog below. Send /quit to cancel.`
        : 'Please send your blog below. Send /quit to cancel.',
    );
  });
}

export function registerQuit(bot: Bot): void {
  bot.command('quit', async ctx => {
    if (pendingPosts.delete(ctx.chat.id)) {
      await ctx.reply('Post cancelled.');
    }
  });
}
