import type { Mention, SnsAdapter } from '../core/types.ts';
import { requestJson, type FetchFn } from './http.ts';

/**
 * Slack の集約と返信。2通りのつなぎ方に対応する。
 *
 * 1. SlackAdapter（このファイル）: Slackアプリのユーザートークン（xoxp-）で Web API を呼ぶ。公式な方法。
 *    必要なスコープ: search:read, im:read, im:history, users:read, chat:write
 * 2. SlackBrowserAdapter（slack-browser.ts）: 本人がログインした本物のブラウザをサーバー上で動かし、
 *    その Slack クライアントの中から同じ Web API を呼ぶ。アプリを追加できないワークスペース向け。
 *
 * どちらも、集約と返信のやり方（この下の共通処理）は同じで、呼び出し方（transport）だけが違う。
 */

export interface SlackResponse {
  ok: boolean;
  error?: string;
}

/** Slack の Web API メソッドを呼ぶ共通の入り口。SlackAdapter は HTTP、SlackBrowserAdapter はブラウザ内から呼ぶ。 */
export type SlackCall = <T extends SlackResponse>(method: string, params?: Record<string, string>) => Promise<T>;

interface SearchMatch {
  ts: string;
  text: string;
  user?: string;
  username?: string;
  permalink?: string;
  channel: { id: string; name?: string; is_im?: boolean };
}

interface HistoryMessage {
  ts: string;
  text: string;
  user?: string;
  thread_ts?: string;
  subtype?: string;
  bot_id?: string;
}

interface AuthTest {
  user_id: string;
  team_id: string;
  url: string;
}

const tsToIso = (ts: string) => new Date(Number(ts) * 1000).toISOString();

/** ユーザーIDを表示名に変える小さなキャッシュ付きの関数を作る。 */
function nameResolver(call: SlackCall): (id: string) => Promise<string> {
  const names = new Map<string, string>();
  return async (id: string) => {
    if (!names.has(id)) {
      try {
        const r = await call<SlackResponse & { user: { name: string; profile?: { display_name?: string } } }>(
          'users.info',
          { user: id },
        );
        names.set(id, r.user.profile?.display_name || r.user.name);
      } catch {
        names.set(id, id);
      }
    }
    return names.get(id)!;
  };
}

/** 自分へのメンションとDMを集める（つなぎ方によらない共通処理）。 */
export async function collectSlackMentions(call: SlackCall, dmLimit: number): Promise<Mention[]> {
  const me = await call<SlackResponse & AuthTest>('auth.test');
  const userName = nameResolver(call);
  return [...(await channelMentions(call, me.user_id, userName)), ...(await directMessages(call, me, dmLimit, userName))];
}

async function channelMentions(
  call: SlackCall,
  myId: string,
  userName: (id: string) => Promise<string>,
): Promise<Mention[]> {
  const r = await call<SlackResponse & { messages: { matches: SearchMatch[] } }>('search.messages', {
    query: `<@${myId}>`,
    sort: 'timestamp',
    count: '20',
  });
  const out: Mention[] = [];
  for (const m of r.messages.matches) {
    if (m.user === myId || m.channel.is_im) continue;
    // スレッド内のメッセージならそのスレッドに、そうでなければそのメッセージにスレッド返信する
    const threadTs = m.permalink ? new URL(m.permalink).searchParams.get('thread_ts') : null;
    out.push({
      id: `slack:${m.channel.id}:${m.ts}`,
      platform: 'slack',
      author: m.username ?? (m.user ? await userName(m.user) : 'unknown'),
      text: m.channel.name ? `#${m.channel.name}: ${m.text}` : m.text,
      url: m.permalink,
      createdAt: tsToIso(m.ts),
      replyRef: { channel: m.channel.id, threadTs: threadTs ?? m.ts },
    });
  }
  return out;
}

async function directMessages(
  call: SlackCall,
  me: AuthTest,
  dmLimit: number,
  userName: (id: string) => Promise<string>,
): Promise<Mention[]> {
  const list = await call<SlackResponse & { channels: { id: string; user: string }[] }>('conversations.list', {
    types: 'im',
    limit: String(dmLimit),
  });
  const out: Mention[] = [];
  for (const im of list.channels) {
    const h = await call<SlackResponse & { messages: HistoryMessage[] }>('conversations.history', {
      channel: im.id,
      limit: '5',
    });
    for (const m of h.messages) {
      // ボット（Yorisoi自身の通知を含む）の発言は集めない
      if (!m.user || m.user === me.user_id || m.subtype || m.bot_id) continue;
      out.push({
        id: `slack:${im.id}:${m.ts}`,
        platform: 'slack',
        author: await userName(m.user),
        text: `(DM) ${m.text}`,
        url: `${me.url.replace(/\/$/, '')}/archives/${im.id}/p${m.ts.replace('.', '')}`,
        createdAt: tsToIso(m.ts),
        // DMはスレッドにせず、そのまま会話に返す（スレッド中のDMならそのスレッドへ）
        replyRef: { channel: im.id, ...(m.thread_ts ? { threadTs: m.thread_ts } : {}) },
      });
    }
  }
  return out;
}

/** 指定したメンション／DMに返信する（つなぎ方によらない共通処理）。 */
export async function sendSlackReply(call: SlackCall, mention: Mention, text: string): Promise<void> {
  const { channel, threadTs } = mention.replyRef;
  await call('chat.postMessage', { channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
}

export interface SlackConfig {
  /** Slackアプリのユーザートークン（xoxp-） */
  userToken: string;
  /** DMを見に行く会話の数 */
  dmLimit: number;
  apiBase?: string;
}

/** Slackアプリのユーザートークン（xoxp-）で Web API を呼ぶアダプタ（公式な方法）。 */
export class SlackAdapter implements SnsAdapter {
  readonly platform = 'slack' as const;
  private readonly config: SlackConfig;
  private readonly fetchFn: FetchFn;

  constructor(config: SlackConfig, fetchFn: FetchFn = fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
  }

  private readonly call: SlackCall = async (method, params = {}) => {
    const base = this.config.apiBase ?? 'https://slack.com/api';
    const headers = { Authorization: `Bearer ${this.config.userToken}` };
    const needsPost = method === 'chat.postMessage';
    const res = needsPost
      ? await requestJson<SlackResponse>(this.fetchFn, `${base}/${method}`, { method: 'POST', headers, json: params })
      : await requestJson<SlackResponse>(this.fetchFn, `${base}/${method}?${new URLSearchParams(params)}`, { headers });
    // Slackはエラーでも HTTP 200 で ok:false を返す
    if (!res.ok) throw new Error(`Slack ${method}: ${res.error}`);
    return res as never;
  };

  fetchMentions(): Promise<Mention[]> {
    return collectSlackMentions(this.call, this.config.dmLimit);
  }

  reply(mention: Mention, text: string): Promise<void> {
    return sendSlackReply(this.call, mention, text);
  }
}
