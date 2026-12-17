import { mediaBlob } from './media.js';
import { timeout } from './http.js';

/** Telegram Bot API. Credentials: { bot_token, chat_id }. */
export function telegramDriver({ fetch: fetchImpl = fetch, apiBase = 'https://api.telegram.org' } = {}) {
  async function call(token, method, form) {
    const res = await fetchImpl(`${apiBase}/bot${token}/${method}`, { method: 'POST', body: form, signal: timeout(30 * 60_000) });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) throw new Error(`telegram ${method}: ${json.description ?? `HTTP ${res.status}`}`);
    return json.result;
  }

  return {
    name: 'telegram',
    connectFields: [
      { name: 'bot_token', label: 'Bot token (from @BotFather)', type: 'password' },
      { name: 'chat_id', label: 'Channel / chat id (e.g. @mychannel)', type: 'text' },
    ],
    async verify({ bot_token, chat_id }) {
      if (!bot_token || !chat_id) throw new Error('bot_token and chat_id are required');
      const form = new FormData();
      form.set('chat_id', chat_id);
      const chat = await call(bot_token, 'getChat', form);
      return { handle: chat.username ? `@${chat.username}` : chat.title ?? String(chat_id) };
    },
    async publish({ post, caption, media, credentials }) {
      const { bot_token, chat_id } = credentials;
      const form = new FormData();
      form.set('chat_id', chat_id);
      let result;
      if (post.type === 'text') {
        form.set('text', caption);
        result = await call(bot_token, 'sendMessage', form);
      } else if (post.type === 'video' || media.length === 1) {
        const item = media[0];
        const field = item.kind === 'video' ? 'video' : 'photo';
        form.set(field, await mediaBlob(item, fetchImpl), item.filename ?? field);
        if (caption) form.set('caption', caption);
        result = await call(bot_token, item.kind === 'video' ? 'sendVideo' : 'sendPhoto', form);
      } else {
        const group = [];
        for (const [i, item] of media.entries()) {
          form.set(`f${i}`, await mediaBlob(item, fetchImpl), item.filename ?? `f${i}`);
          group.push({ type: 'photo', media: `attach://f${i}`, ...(i === 0 && caption ? { caption } : {}) });
        }
        form.set('media', JSON.stringify(group));
        result = (await call(bot_token, 'sendMediaGroup', form))[0];
      }
      const username = result.chat?.username;
      return {
        platformPostId: String(result.message_id),
        url: username ? `https://t.me/${username}/${result.message_id}` : null,
      };
    },
  };
}
