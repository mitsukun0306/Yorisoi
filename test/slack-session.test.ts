import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { SlackBrowserAdapter } from '../src/adapters/slack-browser.ts';
import type { SlackCall } from '../src/adapters/slack.ts';
import { pickTeam } from '../src/auth/slack-session.ts';

test('pickTeam: ワークスペースが1つならそれ、複数なら名前で選ぶ', () => {
  const a = { name: 'Acme', domain: 'acme', token: 'xoxc-a' };
  const b = { name: 'Beta', domain: 'beta-team', token: 'xoxc-b' };
  assert.equal(pickTeam([a])?.token, 'xoxc-a');
  assert.equal(pickTeam([a, b]), undefined);
  assert.equal(pickTeam([a, b], 'beta')?.token, 'xoxc-b');
  assert.equal(pickTeam([{ name: 'x' }]), undefined);
});

// ブラウザの代わりに差し込む transport（Slack API の応答を返すだけ）
function fakeCall(): { call: SlackCall; seen: { method: string; params: Record<string, string> }[] } {
  const seen: { method: string; params: Record<string, string> }[] = [];
  const responses: Record<string, unknown> = {
    'auth.test': { ok: true, user_id: 'UME', team_id: 'T', url: 'https://acme.slack.com/' },
    'search.messages': {
      ok: true,
      messages: {
        matches: [
          { ts: '1763434800.000100', text: '<@UME> 見てください', user: 'UA', username: 'aoki', channel: { id: 'C1', name: 'general' } },
        ],
      },
    },
    'conversations.list': { ok: true, channels: [] },
    'chat.postMessage': { ok: true },
  };
  const call = (async (method: string, params: Record<string, string> = {}) => {
    seen.push({ method, params });
    return responses[method] ?? { ok: true };
  }) as SlackCall;
  return { call, seen };
}

test('SlackBrowserAdapter: 差し込んだ transport で集約と返信を行う', async () => {
  const { call, seen } = fakeCall();
  const a = new SlackBrowserAdapter({ profileDir: 'x', dmLimit: 5 }, call);
  const mentions = await a.fetchMentions();
  assert.deepEqual(
    mentions.map((m) => [m.id, m.author, m.text]),
    [['slack:C1:1763434800.000100', 'aoki', '#general: <@UME> 見てください']],
  );
  await a.reply(mentions[0], '確認します！');
  const post = seen.find((c) => c.method === 'chat.postMessage')!;
  assert.deepEqual(post.params, { channel: 'C1', text: '確認します！', thread_ts: '1763434800.000100' });
});

const browser = process.env.YORISOI_TEST_BROWSER ?? '/opt/pw-browsers/chromium';

test(
  'SlackBrowserAdapter: 本物のブラウザから、そのページのAPIを呼ぶ',
  { skip: !existsSync(browser) && 'テスト用のブラウザが無い環境' },
  async (t) => {
    // Slack クライアントの代わりに、localConfig と /api/* を返すページを出す
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/api/')) {
        const method = req.url.slice(5).split('?')[0];
        const bodies: Record<string, unknown> = {
          'auth.test': { ok: true, user_id: 'UME', team_id: 'T', url: 'http://x/' },
          'search.messages': {
            ok: true,
            messages: { matches: [{ ts: '1763434800.000100', text: 'レビュー', username: 'aoki', channel: { id: 'C1', name: 'g' } }] },
          },
          'conversations.list': { ok: true, channels: [] },
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(bodies[method] ?? { ok: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<script>localStorage.setItem('localConfig_v2', JSON.stringify({ teams: {
        T1: { name: 'Acme', domain: 'acme', token: 'xoxc-123' } } }))</script>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const clientUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/client`;
    const profileDir = await mkdtemp(join(tmpdir(), 'yorisoi-slack-'));

    const a = new SlackBrowserAdapter({ profileDir, dmLimit: 5, executablePath: browser, clientUrl });
    t.after(() => a.close());
    const mentions = await a.fetchMentions();
    assert.equal(mentions.length, 1);
    assert.equal(mentions[0].author, 'aoki');
    assert.equal(mentions[0].text, '#g: レビュー');
  },
);

test(
  'SlackBrowserAdapter: 入口から、ワークスペース自身のホストに移ってそのAPIを呼ぶ',
  { skip: !existsSync(browser) && 'テスト用のブラウザが無い環境' },
  async (t) => {
    // ワークスペースのホスト（入口とは別オリジン）。ここのトークンとAPIだけが正しい。
    let workspaceApiHit = false;
    const workspace = createServer((req, res) => {
      if (req.url?.startsWith('/api/')) {
        workspaceApiHit = true;
        const method = req.url.slice(5).split('?')[0];
        const bodies: Record<string, unknown> = {
          'auth.test': { ok: true, user_id: 'UME', team_id: 'T', url: 'http://ws/' },
          'search.messages': { ok: true, messages: { matches: [] } },
          'conversations.list': { ok: true, channels: [] },
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(bodies[method] ?? { ok: true }));
        return;
      }
      // ワークスペースのホストでは、ここの正しいトークンを置く
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<script>localStorage.setItem('localConfig_v2', JSON.stringify({ teams: {
        T1: { name: 'Acme', token: 'xoxc-REAL' } } }))</script>`);
    });
    await new Promise<void>((r) => workspace.listen(0, '127.0.0.1', r));
    t.after(() => workspace.close());
    const wsUrl = `http://127.0.0.1:${(workspace.address() as AddressInfo).port}`;

    // 入口（app.slack.com 相当）。team.url でワークスペースのホストを指す。API はここには無い。
    const entry = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<script>localStorage.setItem('localConfig_v2', JSON.stringify({ teams: {
        T1: { name: 'Acme', token: 'xoxc-ENTRY', url: '${wsUrl}/' } } }))</script>`);
    });
    await new Promise<void>((r) => entry.listen(0, '127.0.0.1', r));
    t.after(() => entry.close());
    const clientUrl = `http://127.0.0.1:${(entry.address() as AddressInfo).port}/client`;
    const profileDir = await mkdtemp(join(tmpdir(), 'yorisoi-slack2-'));

    const a = new SlackBrowserAdapter({ profileDir, dmLimit: 5, executablePath: browser, clientUrl });
    t.after(() => a.close());
    await a.fetchMentions();
    assert.equal(workspaceApiHit, true, 'ワークスペースのホストのAPIが呼ばれる');
  },
);
