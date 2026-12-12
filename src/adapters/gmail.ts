import type { FetchOptions, Mention, SnsAdapter } from '../core/types.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { requestJson, type FetchFn } from './http.ts';

/**
 * Gmail API を使うアダプタ。
 *
 * 前提: Google Cloud で OAuth クライアント（デスクトップアプリ）を作り、
 * スコープ gmail.readonly と gmail.send で取得したリフレッシュトークン。
 */
export interface GmailConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** 集める対象のGmail検索条件 */
  query: string;
  /** この条件に当たるメールは Gmail としては集めない（Slackの通知メールなど、別の形で扱うもの） */
  exclude?: string;
  /** 1回に集める件数の上限（暴走を防ぐための安全弁） */
  maxResults: number;
  /** この日数より前のメールは集めない（未設定なら期間で絞らない） */
  sinceDays?: number;
  /** 2つ目以降のアカウントの区別（1つ目は無し） */
  account?: string;
  /** true なら、どのアドレス宛てかをメッセージに付ける（複数アカウントをつないだとき） */
  showAccount?: boolean;
  /** 「使いすぎ」と言われたときに待つ時間（ミリ秒）。待って同じ回数だけやり直す。テストでは短くする */
  retryWaitsMs?: number[];
  /** テスト用 */
  apiBase?: string;
  tokenUrl?: string;
}

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  snippet: string;
  internalDate: string;
  payload: GmailPart & { headers: GmailHeader[] };
}

export const header = (m: GmailMessage, name: string) =>
  m.payload.headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

/** 本文（text/plain を優先、なければ text/html）をテキストで取り出す。format=full で取得したときだけ使える。 */
export function messageBody(m: GmailMessage): string {
  const found: Record<string, string> = {};
  const walk = (p: GmailPart) => {
    if (p.body?.data && p.mimeType && !found[p.mimeType]) {
      found[p.mimeType] = Buffer.from(p.body.data, 'base64url').toString('utf8');
    }
    p.parts?.forEach(walk);
  };
  walk(m.payload);
  return found['text/plain'] ?? found['text/html'] ?? '';
}

/** "山田 太郎 <taro@example.com>" → { name: '山田 太郎', email: 'taro@example.com' } */
export function parseAddress(from: string): { name?: string; email: string } {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].trim() || undefined, email: m[2].trim() };
  return { email: from.trim() };
}

/** 日本語の件名もそのまま送れるよう、MIMEのBエンコードにする */
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

export function buildReplyMime(opts: { to: string; subject: string; messageId: string; text: string }): string {
  const subject = /^re:/i.test(opts.subject) ? opts.subject : `Re: ${opts.subject}`;
  return [
    `To: ${opts.to}`,
    `Subject: ${encodeHeader(subject)}`,
    ...(opts.messageId ? [`In-Reply-To: ${opts.messageId}`, `References: ${opts.messageId}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(opts.text).toString('base64'),
  ].join('\r\n');
}

/** この件数を超えて取るときは、1通ごとに少し待つ */
const PACE_FROM = 20;
const PACE_MS = 100;

export class GmailAdapter implements SnsAdapter {
  readonly platform = 'gmail' as const;
  private token?: { value: string; expiresAt: number };
  private readonly config: GmailConfig;
  private readonly fetchFn: FetchFn;
  readonly account?: string;
  private address?: string;

  constructor(config: GmailConfig, fetchFn: FetchFn = fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
    this.account = config.account;
  }

  /** メンションのIDの前に付ける文字（2つ目以降のアカウントは区別を入れる）。 */
  idPrefix(kind = ''): string {
    return [kind, this.account].filter(Boolean).map((p) => `${p}:`).join('');
  }

  /** このアカウントのメールアドレス（画面に出す用）。取れなければ undefined。 */
  async accountLabel(): Promise<string | undefined> {
    if (!this.config.showAccount) return undefined;
    if (!this.address) {
      try {
        this.address = (await this.get<{ emailAddress: string }>('/profile')).emailAddress;
      } catch {
        return this.account ? `Gmail ${this.account}` : undefined;
      }
    }
    return this.address;
  }

  /** Gmail でこのメールを開くURL（複数アカウントのときは、どのアカウントかを指定する）。 */
  threadUrl(threadId: string, label?: string): string {
    return label?.includes('@')
      ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(label)}#all/${threadId}`
      : `https://mail.google.com/mail/u/0/#all/${threadId}`;
  }

  private get base() {
    return this.config.apiBase ?? 'https://gmail.googleapis.com/gmail/v1/users/me';
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const res = await requestJson<{ access_token: string; expires_in: number }>(
      this.fetchFn,
      this.config.tokenUrl ?? 'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          refresh_token: this.config.refreshToken,
          grant_type: 'refresh_token',
        }).toString(),
      },
    );
    this.token = { value: res.access_token, expiresAt: Date.now() + res.expires_in * 1000 };
    return this.token.value;
  }

  private async get<T>(path: string): Promise<T> {
    // Gmail には「1分あたりの利用量」の上限がある。超えたと言われたら、少し待ってやり直す
    const waits = this.config.retryWaitsMs ?? [5_000, 20_000, 40_000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await requestJson<T>(this.fetchFn, `${this.base}${path}`, {
          headers: { Authorization: `Bearer ${await this.accessToken()}` },
        });
      } catch (err) {
        const message = (err as Error).message;
        const limited = /^HTTP 429 /.test(message) || (/^HTTP 403 /.test(message) && /quota|rate ?limit/i.test(message));
        if (!limited || attempt >= waits.length) throw err;
        await sleep(waits[attempt]);
      }
    }
  }

  /** Gmail を検索して、当たったメールを取ってくる（Slack通知メールの取り込みでも使う）。 */
  async search(
    query: string,
    maxResults: number,
    format: 'metadata' | 'full' = 'metadata',
    skip: (messageId: string) => boolean = () => false,
  ): Promise<GmailMessage[]> {
    // 期間で絞る（after: には秒単位の時刻を渡せる）
    const since = this.config.sinceDays ? ` after:${Math.floor(Date.now() / 1000 - this.config.sinceDays * 86400)}` : '';
    // 当たったメールのIDを、上限までページをめくって全部集める
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const qs = new URLSearchParams({ q: query + since, maxResults: String(Math.min(500, maxResults - ids.length)) });
      if (pageToken) qs.set('pageToken', pageToken);
      const list = await this.get<{ messages?: { id: string }[]; nextPageToken?: string }>(`/messages?${qs}`);
      ids.push(...(list.messages ?? []).map((m) => m.id));
      pageToken = list.nextPageToken;
    } while (pageToken && ids.length < maxResults);

    // すでに保存済みのものは取り直さない（毎回すべての中身を取りに行かないため）
    const wanted = ids.slice(0, maxResults).filter((id) => !skip(id));
    const meta = ['From', 'Subject', 'Message-ID', 'Reply-To'].map((h) => `metadataHeaders=${h}`).join('&');
    const out: GmailMessage[] = new Array(wanted.length);
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < wanted.length; i = next++) {
        out[i] = await this.get<GmailMessage>(`/messages/${wanted[i]}?format=${format}${format === 'metadata' ? `&${meta}` : ''}`);
        // Gmail の利用量の上限（1分あたり）を超えないよう、間を空ける（全体で1秒に20通ほど）
        if (wanted.length > PACE_FROM) await sleep(PACE_MS);
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, wanted.length) }, worker));
    return out;
  }

  async fetchMentions(options: FetchOptions = {}): Promise<Mention[]> {
    const query = this.config.exclude ? `${this.config.query} -(${this.config.exclude})` : this.config.query;
    const prefix = `gmail:${this.idPrefix()}`;
    const label = await this.accountLabel();
    const out: Mention[] = [];
    for (const m of await this.search(query, this.config.maxResults, 'metadata', (id) => options.known?.(prefix + id) ?? false)) {
      const from = parseAddress(header(m, 'From'));
      const subject = header(m, 'Subject');
      out.push({
        id: prefix + m.id,
        platform: 'gmail',
        author: from.email,
        authorName: from.name,
        text: subject ? `【${subject}】${m.snippet}` : m.snippet,
        url: this.threadUrl(m.threadId, label),
        createdAt: new Date(Number(m.internalDate)).toISOString(),
        ...(this.account ? { account: this.account } : {}),
        ...(label ? { accountLabel: label } : {}),
        replyRef: {
          threadId: m.threadId,
          to: header(m, 'Reply-To') || header(m, 'From'),
          subject,
          messageId: header(m, 'Message-ID'),
        },
      });
    }
    return out;
  }

  async reply(mention: Mention, text: string): Promise<void> {
    const r = mention.replyRef;
    const raw = Buffer.from(buildReplyMime({ to: r.to, subject: r.subject, messageId: r.messageId, text })).toString(
      'base64url',
    );
    await requestJson(this.fetchFn, `${this.base}/messages/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await this.accessToken()}` },
      json: { raw, threadId: r.threadId },
    });
  }
}
