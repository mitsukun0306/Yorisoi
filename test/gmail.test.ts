import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GmailAdapter, buildReplyMime, parseAddress } from '../src/adapters/gmail.ts';
import { buildAdapters, gmailAccounts, keepDays } from '../src/config.ts';
import { fakeFetch } from './helpers.ts';

const routes = {
  'oauth.test/token': { access_token: 'at', expires_in: 3600 },
  '/messages?': { messages: [{ id: 'g1' }] },
  '/messages/g1?': {
    id: 'g1',
    threadId: 't1',
    snippet: '来週の打ち合わせについて',
    internalDate: '1763434800000',
    payload: {
      headers: [
        { name: 'From', value: '"山田 太郎" <taro@example.com>' },
        { name: 'Subject', value: '打ち合わせ' },
        { name: 'Message-ID', value: '<abc@example.com>' },
      ],
    },
  },
  '/messages/send': { id: 'sent' },
};

const config = {
  clientId: 'id',
  clientSecret: 'secret',
  refreshToken: 'rt',
  query: 'is:unread',
  maxResults: 20,
  apiBase: 'https://gmail.test/me',
  tokenUrl: 'https://oauth.test/token',
};

test('parseAddress: 名前付き・名前なしのアドレスを分ける', () => {
  assert.deepEqual(parseAddress('"山田 太郎" <taro@example.com>'), { name: '山田 太郎', email: 'taro@example.com' });
  assert.deepEqual(parseAddress('a@example.com'), { email: 'a@example.com' });
});

test('Gmail: 未読メールを集め、トークンは使い回す', async () => {
  const { fetch, calls } = fakeFetch(routes);
  const [m] = await new GmailAdapter(config, fetch).fetchMentions();
  assert.equal(m.author, 'taro@example.com');
  assert.equal(m.authorName, '山田 太郎');
  assert.equal(m.text, '【打ち合わせ】来週の打ち合わせについて');
  assert.equal(m.createdAt, new Date(1763434800000).toISOString());
  assert.equal(calls.filter((c) => c.url.includes('token')).length, 1);
  assert.equal(calls[2].headers.Authorization, 'Bearer at');
});

test('Gmail: 同じスレッドに Re: 件名と In-Reply-To 付きで返信する', async () => {
  const { fetch, calls } = fakeFetch(routes);
  const a = new GmailAdapter(config, fetch);
  const [m] = await a.fetchMentions();
  await a.reply(m, '承知しました。');
  const body = JSON.parse(calls.find((c) => c.url.endsWith('/messages/send'))!.body!);
  assert.equal(body.threadId, 't1');
  const mime = Buffer.from(body.raw, 'base64url').toString();
  assert.match(mime, /^To: "山田 太郎" <taro@example.com>\r\n/);
  assert.match(mime, /In-Reply-To: <abc@example.com>/);
  const subject = mime.match(/Subject: =\?UTF-8\?B\?(.+)\?=/)![1];
  assert.equal(Buffer.from(subject, 'base64').toString(), 'Re: 打ち合わせ');
  const text = mime.split('\r\n\r\n')[1];
  assert.equal(Buffer.from(text, 'base64').toString(), '承知しました。');
});

test('buildReplyMime: すでに Re: の件名には重ねない', () => {
  const mime = buildReplyMime({ to: 'a@x', subject: 'RE: hi', messageId: '', text: 'ok' });
  assert.match(mime, /Subject: RE: hi\r\n/);
  assert.doesNotMatch(mime, /In-Reply-To/);
});

const message = (id: string) => ({
  id,
  threadId: `t-${id}`,
  snippet: `本文 ${id}`,
  internalDate: '1763434800000',
  payload: { headers: [{ name: 'From', value: 'a@example.com' }, { name: 'Subject', value: id }] },
});

test('Gmail: 件数の上限までページをめくって全部集め、期間で絞り、保存済みは取り直さない', async () => {
  const calls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (url.host === 'oauth.test') return Response.json({ access_token: 'at', expires_in: 3600 });
    if (url.pathname.endsWith('/messages')) {
      return url.searchParams.get('pageToken') === 'p2'
        ? Response.json({ messages: [{ id: 'g3' }] })
        : Response.json({ messages: [{ id: 'g1' }, { id: 'g2' }], nextPageToken: 'p2' });
    }
    return Response.json(message(url.pathname.split('/').pop()!));
  }) as typeof globalThis.fetch;

  const adapter = new GmailAdapter({ ...config, maxResults: 2000, sinceDays: 62 }, fetch);
  const got = await adapter.fetchMentions({ known: (id) => id === 'gmail:g2' });
  assert.deepEqual(got.map((m) => m.id), ['gmail:g1', 'gmail:g3']);

  const lists = calls.filter((c) => c.includes('/messages?'));
  assert.equal(lists.length, 2);
  const q = new URLSearchParams(lists[0].split('?')[1]).get('q')!;
  const after = Number(q.match(/^is:unread after:(\d+)$/)![1]);
  assert.ok(Math.abs(after - (Date.now() / 1000 - 62 * 86400)) < 60, '約62日前からに絞る');
  assert.ok(!calls.some((c) => c.includes('/messages/g2')), '保存済みの g2 は取り直さない');
});

test('Gmail: 上限を超える分は集めない', async () => {
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'oauth.test') return Response.json({ access_token: 'at', expires_in: 3600 });
    if (url.pathname.endsWith('/messages')) {
      assert.equal(url.searchParams.get('maxResults'), '2');
      return Response.json({ messages: [{ id: 'g1' }, { id: 'g2' }], nextPageToken: 'more' });
    }
    return Response.json(message(url.pathname.split('/').pop()!));
  }) as typeof globalThis.fetch;
  assert.equal((await new GmailAdapter({ ...config, maxResults: 2 }, fetch).fetchMentions()).length, 2);
});

test('Gmail: 2つ目のアカウントは、IDと宛先のアドレスで区別が付き、そのアカウントで開くURLになる', async () => {
  const { fetch } = fakeFetch({ ...routes, '/profile': { emailAddress: 'second@example.com' } });
  const [m] = await new GmailAdapter({ ...config, account: '2', showAccount: true }, fetch).fetchMentions();
  assert.equal(m.id, 'gmail:2:g1');
  assert.equal(m.account, '2');
  assert.equal(m.accountLabel, 'second@example.com');
  assert.equal(m.url, 'https://mail.google.com/mail/?authuser=second%40example.com#all/t1');

  // 1つだけのときは、これまでと同じ形のまま
  const [single] = await new GmailAdapter(config, fakeFetch(routes).fetch).fetchMentions();
  assert.equal(single.id, 'gmail:g1');
  assert.equal(single.account, undefined);
  assert.equal(single.accountLabel, undefined);
});

test('設定: GMAIL_REFRESH_TOKEN_2 などで複数の Gmail をつなげる（IDとシークレットは1つ目を使い回せる）', () => {
  const env = {
    GMAIL_CLIENT_ID: 'id',
    GMAIL_CLIENT_SECRET: 'sec',
    GMAIL_REFRESH_TOKEN: 'rt1',
    GMAIL_REFRESH_TOKEN_10: 'rt10',
    GMAIL_REFRESH_TOKEN_2: 'rt2',
    GMAIL_CLIENT_ID_10: 'other-id',
    GMAIL_REFRESH_TOKEN_3: '',
    SLACK_VIA_GMAIL: '1',
  };
  assert.deepEqual(gmailAccounts(env), [
    { clientId: 'id', clientSecret: 'sec', refreshToken: 'rt1', account: undefined },
    { clientId: 'id', clientSecret: 'sec', refreshToken: 'rt2', account: '2' },
    { clientId: 'other-id', clientSecret: 'sec', refreshToken: 'rt10', account: '10' },
  ]);
  // Slackの通知メールは、どのアカウントに届いても取り込む
  assert.deepEqual(
    buildAdapters(env).map((a) => `${a.platform}:${a.account ?? ''}`),
    ['gmail:', 'slack:', 'gmail:2', 'slack:2', 'gmail:10', 'slack:10'],
  );
});

test('設定: 保存期間は初期値62日、0で無期限', () => {
  assert.equal(keepDays({}), 62);
  assert.equal(keepDays({ YORISOI_KEEP_DAYS: '30' }), 30);
  assert.equal(keepDays({ YORISOI_KEEP_DAYS: '0' }), undefined);
  assert.throws(() => keepDays({ YORISOI_KEEP_DAYS: 'abc' }), /YORISOI_KEEP_DAYS/);
});

test('Gmail: 「使いすぎ」と言われたら待ってやり直し、それ以外のエラーはすぐ伝える', async () => {
  let limitedOnce = 0;
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'oauth.test') return Response.json({ access_token: 'at', expires_in: 3600 });
    if (url.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: 'g1' }] });
    if (limitedOnce++ < 2) {
      return new Response(JSON.stringify({ error: { code: 403, message: "Quota exceeded for quota metric 'Total Query Cost'" } }), { status: 403 });
    }
    return Response.json(message('g1'));
  }) as typeof globalThis.fetch;
  const got = await new GmailAdapter({ ...config, retryWaitsMs: [1, 1, 1] }, fetch).fetchMentions();
  assert.equal(got.length, 1);
  assert.equal(limitedOnce, 3);

  const always = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'oauth.test') return Response.json({ access_token: 'at', expires_in: 3600 });
    return new Response('{"error":{"message":"Quota exceeded"}}', { status: 403 });
  }) as typeof globalThis.fetch;
  await assert.rejects(new GmailAdapter({ ...config, retryWaitsMs: [1] }, always).fetchMentions(), /HTTP 403/);

  let calls = 0;
  const forbidden = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'oauth.test') return Response.json({ access_token: 'at', expires_in: 3600 });
    calls++;
    return new Response('{"error":{"message":"Insufficient Permission"}}', { status: 403 });
  }) as typeof globalThis.fetch;
  await assert.rejects(new GmailAdapter({ ...config, retryWaitsMs: [1, 1] }, forbidden).fetchMentions(), /Insufficient/);
  assert.equal(calls, 1, '権限のエラーはやり直さない');
});
