import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FetchFn } from '../adapters/http.ts';
import type { Mention, Notifier } from '../core/types.ts';
import { generateVapidKeys, sendPush, type PushSubscription, type VapidKeys } from '../push/webpush.ts';

const LABEL: Record<string, string> = { instagram: 'Instagram', gmail: 'Gmail', slack: 'Slack', mock: 'テスト' };

interface StoredSubscription extends PushSubscription {
  /** 登録したときのアプリのURL（送り主の連絡先として使う） */
  origin?: string;
  addedAt: string;
}

interface PushData {
  version: 1;
  vapid: VapidKeys;
  subscriptions: StoredSubscription[];
}

export interface PushNotifierConfig {
  /** 鍵と届け先を保存するファイル */
  path: string;
  /** プッシュサービスに伝える送り主の連絡先（https のURLか mailto:）。無ければ登録時のアプリのURLを使う */
  subject?: string;
}

/** 通知に載せる中身（サービスワーカーがこの形で受け取る）。 */
export function pushPayload(mentions: Mention[]): { title: string; body: string } {
  const first = mentions[0];
  const body =
    mentions.length === 1
      ? `${first.authorName || first.author}: ${first.text.slice(0, 120)}`
      : `${LABEL[first.platform] ?? first.platform} ほか、${mentions.length} 件`;
  return { title: 'Yorisoi に新着があります', body };
}

export function parseSubscription(input: unknown): PushSubscription {
  const s = input as Partial<PushSubscription> | null;
  const endpoint = typeof s?.endpoint === 'string' ? s.endpoint : '';
  const p256dh = typeof s?.keys?.p256dh === 'string' ? s.keys.p256dh : '';
  const auth = typeof s?.keys?.auth === 'string' ? s.keys.auth : '';
  let url: URL | undefined;
  try {
    url = new URL(endpoint);
  } catch {
    /* 下でまとめてエラーにする */
  }
  if (url?.protocol !== 'https:' || Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) {
    throw new Error('通知の登録内容が不正です');
  }
  return { endpoint, keys: { p256dh, auth } };
}

/**
 * アプリを閉じていてもスマホに届く通知（Web Push）。
 * サーバーの鍵は初回に自動で作り、届け先と一緒にファイルへ保存する。
 */
export class PushNotifier implements Notifier {
  readonly name = 'push';
  private readonly config: PushNotifierConfig;
  private readonly fetchFn: FetchFn;
  private data?: PushData;

  constructor(config: PushNotifierConfig, fetchFn: FetchFn = fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
  }

  async load(): Promise<void> {
    try {
      this.data = JSON.parse(await readFile(this.config.path, 'utf8')) as PushData;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.data = { version: 1, vapid: generateVapidKeys(), subscriptions: [] };
      await this.save();
    }
  }

  private get state(): PushData {
    if (!this.data) throw new Error('PushNotifier.load() を先に呼んでください');
    return this.data;
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.config.path), { recursive: true });
    const tmp = `${this.config.path}.tmp`;
    // 秘密鍵が入るので、本人だけが読めるようにする
    await writeFile(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, this.config.path);
  }

  /** ブラウザに渡す公開鍵。 */
  get publicKey(): string {
    return this.state.vapid.publicKey;
  }

  get count(): number {
    return this.state.subscriptions.length;
  }

  async subscribe(input: unknown, origin?: string): Promise<void> {
    const sub = parseSubscription(input);
    let safeOrigin: string | undefined;
    try {
      const u = new URL(origin ?? '');
      if (u.protocol === 'https:') safeOrigin = u.origin;
    } catch {
      /* URLでなければ使わない */
    }
    const rest = this.state.subscriptions.filter((s) => s.endpoint !== sub.endpoint);
    // 端末を替えたときなどに古い登録が溜まり続けないよう、新しい10件だけ残す
    this.state.subscriptions = [...rest, { ...sub, origin: safeOrigin, addedAt: new Date().toISOString() }].slice(-10);
    await this.save();
  }

  async unsubscribe(endpoint: string): Promise<void> {
    const before = this.count;
    this.state.subscriptions = this.state.subscriptions.filter((s) => s.endpoint !== endpoint);
    if (this.count !== before) await this.save();
  }

  async notify(mentions: Mention[]): Promise<void> {
    if (mentions.length === 0) return;
    await this.send(pushPayload(mentions));
  }

  /** 登録済みのすべての端末に送る。1台も届かなかったときだけ失敗にする。 */
  async send(message: { title: string; body: string }): Promise<{ sent: number; failed: number }> {
    const subs = this.state.subscriptions;
    if (subs.length === 0) return { sent: 0, failed: 0 };
    const payload = JSON.stringify(message);
    const gone: string[] = [];
    const errors: string[] = [];
    let sent = 0;
    await Promise.all(
      subs.map(async (sub) => {
        try {
          const subject = this.config.subject || sub.origin || 'https://yorisoi.invalid';
          const r = await sendPush(sub, payload, { vapid: this.state.vapid, subject, fetch: this.fetchFn });
          if (r.ok) sent++;
          else if (r.gone) gone.push(sub.endpoint);
          else errors.push(`HTTP ${r.status}`);
        } catch (err) {
          errors.push((err as Error).message);
        }
      }),
    );
    if (gone.length > 0) {
      // 無効になった届け先（アプリを消した等）は片づける
      this.state.subscriptions = this.state.subscriptions.filter((s) => !gone.includes(s.endpoint));
      await this.save();
    }
    if (sent === 0 && errors.length > 0) throw new Error(`プッシュ通知を送れませんでした: ${errors.join(', ')}`);
    return { sent, failed: errors.length + gone.length };
  }
}
