import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GmailAdapter } from '../src/adapters/gmail.ts';
import { SlackEmailAdapter, authorFromSubject } from '../src/adapters/slack-email.ts';
import { buildAdapters } from '../src/config.ts';
import { fakeFetch } from './helpers.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64url');

const routes = {
  'oauth.test/token': { access_token: 'at', expires_in: 3600 },
  '/messages?': { messages: [{ id: 's1' }] },
  '/messages/s1?format=full': {
    id: 's1',
    threadId: 't9',
    snippet: 'snippet',
    internalDate: '1763434800000',
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: 'Slack <notification@slack.com>' },
        { name: 'Subject', value: '[Slack] New message from Aoki in Acme' },
      ],
      parts: [
        {
          mimeType: 'text/html',
          body: { data: b64('<p>Aoki: 資料のレビューお願いします</p><a href="https://acme.slack.com/archives/C1/p123?thread_ts=1.2&amp;cid=C1">Open</a>') },
        },
      ],
    },
  },
};

const gmailConfig = {
  clientId: 'id',
  clientSecret: 's',
  refreshToken: 'rt',
  query: 'is:unread',
  maxResults: 20,
  apiBase: 'https://gmail.test/me',
  tokenUrl: 'https://oauth.test/token',
};

test('authorFromSubject: 英語・日本語の件名から名前を拾う', () => {
  assert.equal(authorFromSubject('[Slack] New message from Aoki in Acme'), 'Aoki');
  assert.equal(authorFromSubject('[Slack] Aoki mentioned you in #general'), 'Aoki');
  assert.equal(authorFromSubject('[Slack] 青木 さんからの新着メッセージ'), '青木');
  assert.equal(authorFromSubject('お知らせ'), undefined);
});

test('Slack通知メール: Slackの新着として取り込み、Slackへのリンクを付け、返信はできない印を付ける', async () => {
  const { fetch, calls } = fakeFetch(routes);
  const a = new SlackEmailAdapter(new GmailAdapter(gmailConfig, fetch));
  const [m] = await a.fetchMentions();
  assert.equal(m.platform, 'slack');
  assert.equal(m.author, 'Aoki');
  assert.equal(m.canReply, false);
  assert.equal(m.url, 'https://acme.slack.com/archives/C1/p123?thread_ts=1.2&cid=C1');
  assert.match(m.text, /^【New message from Aoki in Acme】Aoki: 資料のレビューお願いします/);
  assert.match(decodeURIComponent(calls[1].url), /q=from:notification@slack\.com/);
  await assert.rejects(a.reply(), /Slackで直接返信/);
});

test('Gmail: Slack通知メールを取り込むときは、Gmail側からは除く', async () => {
  const { fetch, calls } = fakeFetch({ ...routes, '/messages?': { messages: [] } });
  await new GmailAdapter({ ...gmailConfig, exclude: 'from:notification@slack.com' }, fetch).fetchMentions();
  const q = new URL(calls[1].url).searchParams.get('q');
  assert.equal(q, 'is:unread -(from:notification@slack.com)');
});

test('設定: SLACK_VIA_GMAIL=1 で Gmail と Slack通知メールの両方が有効になる', () => {
  const env = { GMAIL_CLIENT_ID: 'a', GMAIL_CLIENT_SECRET: 'b', GMAIL_REFRESH_TOKEN: 'c', SLACK_VIA_GMAIL: '1' };
  assert.deepEqual(buildAdapters(env).map((a) => a.platform), ['gmail', 'slack']);
  assert.deepEqual(buildAdapters({ ...env, SLACK_VIA_GMAIL: '' }).map((a) => a.platform), ['gmail']);
});
