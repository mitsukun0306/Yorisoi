import type { Mention, SnsAdapter } from '../core/types.ts';
import { header, messageBody, parseAddress, type GmailAdapter } from './gmail.ts';

/**
 * Slack アプリを追加できないワークスペース向けの代わりの方法。
 * Slack の「メール通知」（メンションやDMがあったときに届くメール）を Gmail から読み取り、
 * Slack の新着として受信箱に並べる。
 *
 * - Slack 側の設定は「環境設定 → 通知 → メール通知」をオンにするだけで、ワークスペースの管理者の許可は要らない。
 * - Slack はメールへの返信を受け付けないので、Yorisoi からは返信できない。「Slackで開く」から返信する。
 * - Slack は通知をまとめて1通のメールにすることがあるため、1通のメールを1件として扱う。
 */
export const DEFAULT_SLACK_EMAIL_QUERY = 'from:notification@slack.com newer_than:14d';

const SLACK_LINK = /https:\/\/[a-z0-9-]+\.slack\.com\/(?:archives|app_redirect|messages)\/[^\s"'<>)\]]+/i;

/** 件名から相手の名前を拾う（英語・日本語の通知メール）。拾えなければ undefined。 */
export function authorFromSubject(subject: string): string | undefined {
  const patterns = [
    /(?:new )?(?:direct )?message from (.+?)(?: in | on |$)/i,
    /(.+?) (?:mentioned you|sent you a message|replied)/i,
    /(.+?)\s*さん(?:から|が)/,
  ];
  for (const p of patterns) {
    const m = subject.replace(/^\[Slack\]\s*/i, '').match(p);
    if (m?.[1]) return m[1].trim();
  }
  return undefined;
}

/** HTMLの本文から読める文だけを残す（通知の中身をざっと見られれば十分）。 */
function plain(text: string): string {
  return text
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

export class SlackEmailAdapter implements SnsAdapter {
  readonly platform = 'slack' as const;
  private readonly gmail: GmailAdapter;
  private readonly query: string;
  private readonly maxResults: number;

  constructor(gmail: GmailAdapter, query = DEFAULT_SLACK_EMAIL_QUERY, maxResults = 20) {
    this.gmail = gmail;
    this.query = query;
    this.maxResults = maxResults;
  }

  async fetchMentions(): Promise<Mention[]> {
    const messages = await this.gmail.search(this.query, this.maxResults, 'full');
    return messages.map((m) => {
      const subject = header(m, 'Subject');
      const body = messageBody(m);
      const link = body.match(SLACK_LINK)?.[0]?.replace(/&amp;/g, '&');
      const summary = plain(body).slice(0, 400) || m.snippet;
      return {
        id: `slack:email:${m.id}`,
        platform: 'slack',
        author: authorFromSubject(subject) ?? parseAddress(header(m, 'From')).name ?? 'Slack',
        text: subject ? `【${subject.replace(/^\[Slack\]\s*/i, '')}】${summary}` : summary,
        url: link ?? `https://mail.google.com/mail/u/0/#all/${m.threadId}`,
        createdAt: new Date(Number(m.internalDate)).toISOString(),
        replyRef: { kind: 'email' },
        canReply: false,
      } satisfies Mention;
    });
  }

  async reply(): Promise<void> {
    throw new Error('Slackの通知メールから取り込んだものは、Slackで直接返信してください（「Slackで開く」から）');
  }
}
