import { buildAdapters, buildNotifiers, keepDays, loadAutoReply } from './config.ts';
import { MentionStore } from './core/store.ts';
import { Yorisoi } from './core/yorisoi.ts';
import type { Notifier } from './core/types.ts';

type Env = Record<string, string | undefined>;

/** .env の内容から Yorisoi 本体を組み立てる（CLI とアプリのサーバーで共通）。 */
export async function bootstrap(env: Env, extraNotifiers: Notifier[] = []) {
  // 「対応不要」にしたものは直近の分だけ残す（初期値50件。YORISOI_KEEP_IGNORED で変更、-1 で全部残す）
  const keepIgnored = Number(env.YORISOI_KEEP_IGNORED ?? 50);
  if (!Number.isInteger(keepIgnored) || keepIgnored < -1) throw new Error('YORISOI_KEEP_IGNORED は0以上の整数（全部残すなら -1）にしてください');
  const store = new MentionStore(env.YORISOI_DATA_FILE || 'data/mentions.json', {
    keepIgnored: keepIgnored === -1 ? undefined : keepIgnored,
  });
  await store.load();
  const adapters = buildAdapters(env);
  const app = new Yorisoi({
    adapters,
    notifiers: [...buildNotifiers(env), ...extraNotifiers],
    store,
    keepDays: keepDays(env),
    autoReply: await loadAutoReply(env.YORISOI_AUTO_REPLY_FILE || 'auto-reply.json'),
  });
  return { app, store, adapters };
}
