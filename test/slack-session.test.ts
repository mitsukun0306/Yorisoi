import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { SlackAdapter } from '../src/adapters/slack.ts';
import { extractSlackSession, pickTeam } from '../src/auth/slack-session.ts';
import type { FetchFn } from '../src/adapters/http.ts';

test('pickTeam: ワークスペースが1つならそれ、複数なら名前で選ぶ', () => {
  const a = { name: 'Acme', domain: 'acme', token: 'xoxc-a' };
  const b = { name: 'Beta', domain: 'beta-team', token: 'xoxc-b' };
  assert.equal(pickTeam([a])?.token, 'xoxc-a');
  assert.equal(pickTeam([a, b]), undefined);
  assert.equal(pickTeam([a, b], 'beta')?.token, 'xoxc-b');
  assert.equal(pickTeam([{ name: 'x' }]), undefined);
});

test('Slack: ログイン情報が切れていたら自動で取り直して、やり直す', async () => {
  const seen: string[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const token = new URLSearchParams(String(init?.body)).get('token')!;
    seen.push(`${String(url).split('/').pop()}:${token}`);
    const ok = token === 'xoxc-new';
    const body = String(url).endsWith('auth.test')
      ? { ok, error: ok ? undefined : 'invalid_auth', user_id: 'UME', team_id: 'T', url: 'https://t.slack.com/' }
      : String(url).includes('search.messages')
        ? { ok: true, messages: { matches: [] } }
        : { ok: true, channels: [] };
    return new Response(JSON.stringify(body));
  }) as FetchFn;
  let refreshed = 0;
  const a = new SlackAdapter(
    {
      userToken: 'xoxc-old',
      sessionCookie: 'xoxd-old',
      dmLimit: 5,
      apiBase: 'https://slack.test/api',
      refreshSession: async () => {
        refreshed++;
        return { token: 'xoxc-new', cookie: 'xoxd-new' };
      },
    },
    fetchFn,
  );
  assert.deepEqual(await a.fetchMentions(), []);
  assert.equal(refreshed, 1);
  assert.deepEqual(seen.slice(0, 2), ['auth.test:xoxc-old', 'auth.test:xoxc-new']);
});

test('Slack: 取り直しの仕組みが無ければ、切れたことをそのまま伝える', async () => {
  const fetchFn = (async () => new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }))) as FetchFn;
  const a = new SlackAdapter({ userToken: 'xoxc-old', sessionCookie: 'd', dmLimit: 5 }, fetchFn);
  await assert.rejects(a.fetchMentions(), /ログイン情報が切れています/);
});

const browser = process.env.YORISOI_TEST_BROWSER ?? '/opt/pw-browsers/chromium';

test('ブラウザのログインからトークンと Cookie を取り出す', { skip: !existsSync(browser) && 'テスト用のブラウザが無い環境' }, async (t) => {
  // Slack の画面の代わりに、ログイン済みの状態を真似たページを出す
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'd=xoxd-abc%2Fdef; Path=/; HttpOnly' });
    res.end(`<script>localStorage.setItem('localConfig_v2', JSON.stringify({ teams: {
      T1: { name: 'Acme', domain: 'acme', token: 'xoxc-123' } } }))</script>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/client`;
  const profileDir = await mkdtemp(join(tmpdir(), 'yorisoi-browser-'));

  const s = await extractSlackSession({ profileDir, headless: true, timeoutMs: 10_000, url, executablePath: browser });
  assert.deepEqual(s, { token: 'xoxc-123', cookie: 'xoxd-abc%2Fdef', teamName: 'Acme' });
});
