import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { MockAdapter } from '../src/adapters/mock.ts';
import { MentionStore } from '../src/core/store.ts';
import { Yorisoi } from '../src/core/yorisoi.ts';
import { DEFAULT_AUTO_REPLY } from '../src/core/rules.ts';
import type { Mention } from '../src/core/types.ts';
import { AnalyzeError, type Analyzer, type Recategorizer, type StatementFile } from '../src/money/analyze.ts';
import { MoneyStore } from '../src/money/store.ts';
import { InAppNotifier } from '../src/notifiers/in-app.ts';
import { PushNotifier } from '../src/notifiers/push.ts';
import { createECDH, randomBytes } from 'node:crypto';
import { createAppServer } from '../src/server.ts';
import { tempFile } from './helpers.ts';

const mention = (id: string, text: string): Mention => ({
  id: `slack:C1:${id}`,
  platform: 'slack',
  author: 'aoki',
  text,
  createdAt: '2026-11-18T00:00:00Z',
  replyRef: {},
});

async function start(accessToken?: string, analyze?: Analyzer, recategorize?: Recategorizer, fundsToken?: string) {
  const store = new MentionStore(await tempFile());
  const adapter = new MockAdapter([mention('1.0', 'レビューお願いします')], 'slack');
  const inApp = new InAppNotifier();
  const pushCalls: string[] = [];
  const push = new PushNotifier({ path: await tempFile('push.json') }, (async (url: string) => {
    pushCalls.push(String(url));
    return new Response('', { status: 201 });
  }) as typeof fetch);
  await push.load();
  const app = new Yorisoi({ adapters: [adapter], notifiers: [inApp, push], store, autoReply: DEFAULT_AUTO_REPLY, log: () => {} });
  const money = new MoneyStore(await tempFile('money.json'));
  const server = createAppServer({
    app,
    store,
    inApp,
    push,
    money,
    analyze,
    recategorize,
    accessToken,
    fundsToken,
    today: () => '2026-12-15',
    platforms: ['slack'],
    publicDir: fileURLToPath(new URL('../public/', import.meta.url)),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return { base, adapter, store, inApp, push, pushCalls, money, close };
}

const post = (url: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('アプリ: 同期 → 一覧 → 返信 の流れ', async (t) => {
  const s = await start();
  t.after(s.close);
  const sync = await (await post(`${s.base}/api/sync`)).json();
  assert.equal(sync.added, 1);

  const list = await (await fetch(`${s.base}/api/mentions`)).json();
  assert.equal(list.mentions.length, 1);
  const id = encodeURIComponent(list.mentions[0].id);

  const res = await post(`${s.base}/api/mentions/${id}/reply`, { text: '  見ます！ ' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).mention.status, 'replied');
  assert.equal(s.adapter.sent[0].text, '見ます！');

  const after = await (await fetch(`${s.base}/api/mentions`)).json();
  assert.equal(after.mentions.length, 0, '返信済みは未返信の一覧から消える');
  const all = await (await fetch(`${s.base}/api/mentions?status=all`)).json();
  assert.equal(all.mentions.length, 1);
});

test('アプリ: 対応不要と、未返信に戻す', async (t) => {
  const s = await start();
  t.after(s.close);
  await post(`${s.base}/api/sync`);
  const id = encodeURIComponent('slack:C1:1.0');
  assert.equal((await (await post(`${s.base}/api/mentions/${id}/ignore`)).json()).mention.status, 'ignored');
  assert.equal((await (await post(`${s.base}/api/mentions/${id}/reopen`)).json()).mention.status, 'notified');
});

test('アプリ: 返信できないものは返信を拒み、「返信した」で返信済みにできる', async (t) => {
  const s = await start();
  t.after(s.close);
  (s.adapter as unknown as { mentions: Mention[] }).mentions.push({ ...mention('2.0', '通知メール'), canReply: false });
  await post(`${s.base}/api/sync`);
  const id = encodeURIComponent('slack:C1:2.0');
  assert.equal((await post(`${s.base}/api/mentions/${id}/reply`, { text: 'x' })).status, 502);
  assert.equal(s.adapter.sent.length, 0);
  assert.equal((await (await post(`${s.base}/api/mentions/${id}/done`)).json()).mention.status, 'replied');
});

test('アプリ: 空の返信や存在しないIDはエラー', async (t) => {
  const s = await start();
  t.after(s.close);
  await post(`${s.base}/api/sync`);
  assert.equal((await post(`${s.base}/api/mentions/${encodeURIComponent('slack:C1:1.0')}/reply`, { text: ' ' })).status, 400);
  assert.equal((await post(`${s.base}/api/mentions/nope/reply`, { text: 'x' })).status, 404);
  assert.equal(s.adapter.sent.length, 0);
});

test('アプリ: 合言葉を設定するとAPIに必要になる（画面のファイルは開ける）', async (t) => {
  const s = await start('secret');
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/mentions`)).status, 401);
  assert.equal((await fetch(`${s.base}/api/mentions`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${s.base}/api/mentions`, { headers: { Authorization: 'Bearer secret' } })).status, 200);
  assert.equal((await fetch(`${s.base}/`)).status, 200);
});

test('アプリ: 画面のフォルダの外のファイルは返さない', async (t) => {
  const s = await start();
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/..%2Fpackage.json`)).status, 404);
  assert.equal((await fetch(`${s.base}/%2e%2e/package.json`)).status, 404);
});

test('アプリ: 新着はイベントで画面に届く', async (t) => {
  const s = await start();
  t.after(s.close);
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const res = await fetch(`${s.base}/api/events`, { signal: ctrl.signal });
  const reader = res.body!.getReader();
  await reader.read(); // connected
  await post(`${s.base}/api/sync`);
  let text = '';
  while (!text.includes('event: mentions')) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /レビューお願いします/);
});

test('アプリ: URLに載せた合言葉は、新着の受信（/api/events）でしか通らない', async (t) => {
  const s = await start('secret');
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/mentions?token=secret`)).status, 401);
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  assert.equal((await fetch(`${s.base}/api/events?token=secret`, { signal: ctrl.signal })).status, 200);
  assert.equal((await fetch(`${s.base}/api/events?token=wrong`)).status, 401);
});

test('アプリ: 死活確認は合言葉なしで通り、中身は返さない', async (t) => {
  const s = await start('secret');
  t.after(s.close);
  const res = await fetch(`${s.base}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('アプリ: プッシュ通知の登録 → テスト送信 → 新着で送信 → 解除', async (t) => {
  const s = await start('secret');
  t.after(s.close);
  const auth = { Authorization: 'Bearer secret' };
  assert.equal((await fetch(`${s.base}/api/push/key`)).status, 401);
  const { publicKey } = await (await fetch(`${s.base}/api/push/key`, { headers: auth })).json();
  assert.equal(Buffer.from(publicKey, 'base64url').length, 65);
  assert.equal((await post(`${s.base}/api/push/test`, {}, auth)).status, 400); // まだ登録が無い

  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const subscription = {
    endpoint: 'https://push.example/send/1',
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
  assert.equal((await post(`${s.base}/api/push/subscribe`, { subscription: { endpoint: 'x' } }, auth)).status, 400);
  assert.equal((await post(`${s.base}/api/push/subscribe`, { subscription, origin: 'https://y.example' }, auth)).status, 200);
  assert.deepEqual(await (await post(`${s.base}/api/push/test`, {}, auth)).json(), { sent: 1, failed: 0 });

  await post(`${s.base}/api/sync`, {}, auth);
  assert.deepEqual(s.pushCalls, [subscription.endpoint, subscription.endpoint]);

  assert.equal((await post(`${s.base}/api/push/unsubscribe`, { endpoint: subscription.endpoint }, auth)).status, 200);
  assert.equal(s.push.count, 0);
});

test('アプリ: まとめて対応不要にできる（未返信のものだけ。知らないIDは無視）', async (t) => {
  const s = await start();
  t.after(s.close);
  s.store.addNew([mention('2.0', '二つ目'), mention('3.0', '三つ目')]);
  s.store.setStatus('slack:C1:3.0', 'replied');
  const res = await post(`${s.base}/api/mentions/bulk-ignore`, { ids: ['slack:C1:2.0', 'slack:C1:3.0', 'nope', 5] });
  assert.deepEqual(await res.json(), { count: 1 });
  assert.equal(s.store.get('slack:C1:2.0')?.status, 'ignored');
  assert.equal(s.store.get('slack:C1:3.0')?.status, 'replied');
  assert.equal((await post(`${s.base}/api/mentions/bulk-ignore`, {})).status, 400);
});

test('アプリ: お金の記録 → 月の集計 → 直す → 予算 → 削除', async (t) => {
  const s = await start();
  t.after(s.close);
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${s.base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  assert.equal((await (await fetch(`${s.base}/api/status`)).json()).money, true);
  const created = await send('POST', '/api/money/entries', { type: 'expense', amount: 1200, category: '食費', date: '2026-12-31', memo: '年越しそば' });
  assert.equal(created.status, 201);
  const { entry } = await created.json();
  await send('POST', '/api/money/entries', { type: 'income', amount: 200000, category: '給与', date: '2026-12-25' });

  let month = await (await fetch(`${s.base}/api/money?month=2026-12`)).json();
  assert.equal(month.entries.length, 2);
  assert.deepEqual([month.summary.income, month.summary.expense, month.summary.balance], [200000, 1200, 198800]);
  assert.equal(month.monthlyBudget, null);

  assert.equal((await send('PUT', `/api/money/entries/${entry.id}`, { type: 'expense', amount: 1500, category: '食費', date: '2026-12-31' })).status, 200);
  assert.equal((await send('PUT', '/api/money/budget', { amount: 150000 })).status, 200);
  month = await (await fetch(`${s.base}/api/money?month=2026-12`)).json();
  assert.equal(month.summary.expense, 1500);
  assert.equal(month.monthlyBudget, 150000);

  assert.equal((await send('DELETE', `/api/money/entries/${entry.id}`)).status, 200);
  assert.equal((await send('DELETE', `/api/money/entries/${entry.id}`)).status, 404);
  assert.equal((await (await fetch(`${s.base}/api/money?month=2026-12`)).json()).entries.length, 1);
});

test('アプリ: お金のおかしな入力は理由つきで断る。合言葉も必要', async (t) => {
  const s = await start('secret-token');
  t.after(s.close);
  const auth = { Authorization: 'Bearer secret-token' };
  const bad = await post(`${s.base}/api/money/entries`, { type: 'expense', amount: -1, category: '食費', date: '2026-12-31' }, auth);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /金額/);
  assert.equal((await fetch(`${s.base}/api/money?month=2026-13`, { headers: auth })).status, 400);
  assert.equal((await fetch(`${s.base}/api/money?month=2026-12`)).status, 401);
  assert.equal((await post(`${s.base}/api/money/entries`, { type: 'expense', amount: 1, category: '食費', date: '2026-12-31' })).status, 401);
});

test('アプリ: 明細を解析して候補を返し、選んだものをまとめて記録する', async (t) => {
  const seen: StatementFile[] = [];
  const s = await start(undefined, async (file, ctx) => {
    seen.push(file);
    assert.ok(ctx.categories.expense.includes('食費'));
    assert.equal(ctx.today, '2027-01-01');
    return {
      note: 'サンプルカードの12月分です。',
      dropped: 1,
      candidates: [
        { type: 'expense', amount: 1200, category: '食費', date: '2026-12-31', memo: 'そば屋' },
        { type: 'expense', amount: 980, category: '通信', date: '2026-12-20', memo: '動画配信' },
      ],
    };
  });
  t.after(s.close);
  assert.equal((await (await fetch(`${s.base}/api/status`)).json()).moneyImport, true);
  // すでに同じ日・同じ金額の記録があるものは、二重の疑いとして印を付ける
  await post(`${s.base}/api/money/entries`, { type: 'expense', amount: 1200, category: '食費', date: '2026-12-31' });

  const res = await post(`${s.base}/api/money/import/analyze`, { name: 'card.csv', mime: 'text/csv', data: Buffer.from('日付,金額').toString('base64'), today: '2027-01-01' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(seen[0].data.toString(), '日付,金額');
  assert.deepEqual(body.candidates.map((c: { duplicate: boolean }) => c.duplicate), [true, false]);
  assert.equal(body.dropped, 1);
  // 解析しただけでは記録は増えない
  assert.equal((await (await fetch(`${s.base}/api/money?month=2026-12`)).json()).entries.length, 1);

  const saved = await post(`${s.base}/api/money/entries/bulk`, { entries: [body.candidates[1]] });
  assert.equal(saved.status, 201);
  const month = await (await fetch(`${s.base}/api/money?month=2026-12`)).json();
  assert.equal(month.entries.length, 2);
  assert.equal(month.entries.find((e: { memo?: string }) => e.memo === '動画配信').source, 'import');

  // 1件でもおかしければ、何も記録しない
  const bad = await post(`${s.base}/api/money/entries/bulk`, { entries: [body.candidates[1], { ...body.candidates[1], amount: 0 }] });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /2件目/);
  assert.equal((await (await fetch(`${s.base}/api/money?month=2026-12`)).json()).entries.length, 2);
});

test('アプリ: 明細の解析は、キーが無ければ使えず、同時には1つだけ、失敗は理由つきで返す', async (t) => {
  const off = await start();
  t.after(off.close);
  assert.equal((await (await fetch(`${off.base}/api/status`)).json()).moneyImport, false);
  assert.equal((await post(`${off.base}/api/money/import/analyze`, { name: 'a.csv', data: 'YQ==' })).status, 404);

  let release = () => {};
  let fail = false;
  const s = await start('secret-token', async () => {
    if (fail) throw new AnalyzeError('AIの利用量の上限に当たりました', 502);
    await new Promise<void>((r) => (release = r));
    return { note: '', dropped: 0, candidates: [] };
  });
  t.after(s.close);
  const auth = { Authorization: 'Bearer secret-token' };
  assert.equal((await post(`${s.base}/api/money/import/analyze`, { name: 'a.csv', data: 'YQ==' })).status, 401);
  const first = post(`${s.base}/api/money/import/analyze`, { name: 'a.csv', data: 'YQ==' }, auth);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await post(`${s.base}/api/money/import/analyze`, { name: 'a.csv', data: 'YQ==' }, auth)).status, 429);
  release();
  assert.equal((await first).status, 200);

  fail = true;
  const failed = await post(`${s.base}/api/money/import/analyze`, { name: 'a.csv', data: 'YQ==' }, auth);
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /上限/);
  assert.equal((await post(`${s.base}/api/money/import/analyze`, { name: 'a.csv' }, auth)).status, 400);
});

test('アプリ: 収入に数えないルールの登録 → 今の記録を更新 → 削除', async (t) => {
  const s = await start(undefined, async () => ({
    note: '',
    dropped: 0,
    candidates: [{ type: 'income', amount: 30000, category: 'その他', date: '2026-12-15', memo: 'ﾌﾘｺﾐ ｽｽﾞｷ ﾊﾅｺ' }],
  }));
  t.after(s.close);
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${s.base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  await send('POST', '/api/money/entries/bulk', { entries: [{ type: 'income', amount: 30000, category: 'その他', date: '2026-12-01', memo: '振込 スズキ ハナコ' }] });

  assert.equal((await send('POST', '/api/money/rules', { keywords: ['ス'] })).status, 400);
  const created = await send('POST', '/api/money/rules', { keywords: ['鈴木花子', 'スズキハナコ'] });
  assert.equal(created.status, 201);
  const { rule } = await created.json();

  // 登録しただけでは、今ある記録は変わらない
  let month = await (await fetch(`${s.base}/api/money?month=2026-12`)).json();
  assert.equal(month.rules.length, 1);
  assert.equal(month.summary.income, 30000);
  // AIでの付け直しが使えないときは、その旨が分かる
  assert.deepEqual(await (await send('POST', '/api/money/reapply', { dryRun: true })).json(), { changed: 1, keptManual: 0, ai: { available: false, targets: 0, estimateYen: 0 } });
  assert.equal((await (await fetch(`${s.base}/api/money?month=2026-12`)).json()).summary.income, 30000);

  assert.deepEqual(await (await send('POST', '/api/money/reapply', { ai: true })).json(), { changed: 1, keptManual: 0, aiTargets: 0, aiChanged: 0 });
  month = await (await fetch(`${s.base}/api/money?month=2026-12`)).json();
  assert.deepEqual([month.summary.income, month.summary.excludedIncome], [0, 30000]);
  assert.equal(month.entries[0].category, '仕送り');

  // 明細の候補にも、最初から印とカテゴリが付く
  const analyzed = await (await send('POST', '/api/money/import/analyze', { name: 'a.csv', data: 'YQ==' })).json();
  assert.equal(analyzed.candidates[0].excluded, true);
  assert.equal(analyzed.candidates[0].category, '仕送り');

  assert.equal((await send('DELETE', `/api/money/rules/${rule.id}`)).status, 200);
  assert.equal((await send('DELETE', `/api/money/rules/${rule.id}`)).status, 404);
});

test('アプリ: 更新でAIの付け直しを選ぶと、対象だけをAIに渡してカテゴリを入れ替える。選ばなければAIは呼ばない', async (t) => {
  const seen: { memo: string }[][] = [];
  let fail = false;
  const s = await start(undefined, undefined, async (items, ctx) => {
    if (fail) throw new AnalyzeError('AIの利用量の上限に当たりました', 502);
    seen.push(items);
    assert.ok(ctx.categories.expense.includes('サブスク'));
    return items.map((it) => (it.memo === '動画配信' ? 'サブスク' : it.category));
  });
  t.after(s.close);
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${s.base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const row = { type: 'expense', amount: 980, category: 'その他', date: '2026-12-05' };
  await send('POST', '/api/money/entries/bulk', {
    entries: [{ ...row, memo: '動画配信' }, { ...row, memo: 'スーパー', category: '食費' }, { ...row, memo: '自分で決めた', categoryEdited: true }],
  });
  await send('POST', '/api/money/entries', { ...row, memo: '手入力' });

  const plan = await (await send('POST', '/api/money/reapply', { dryRun: true })).json();
  assert.deepEqual(plan.ai, { available: true, targets: 2, estimateYen: 4 });
  // AIを選ばない更新では、AIに何も送らない
  assert.deepEqual(await (await send('POST', '/api/money/reapply', {})).json(), { changed: 0, keptManual: 0, aiTargets: 0, aiChanged: 0 });
  assert.equal(seen.length, 0);

  assert.deepEqual(await (await send('POST', '/api/money/reapply', { ai: true })).json(), { changed: 0, keptManual: 0, aiTargets: 2, aiChanged: 1 });
  assert.deepEqual(seen[0].map((i) => i.memo), ['動画配信', 'スーパー']);
  const month = await (await fetch(`${s.base}/api/money?month=2026-12`)).json();
  const cat = (memo: string) => month.entries.find((e: { memo?: string }) => e.memo === memo).category;
  assert.deepEqual([cat('動画配信'), cat('スーパー'), cat('自分で決めた'), cat('手入力')], ['サブスク', '食費', 'その他', 'その他']);

  fail = true;
  const failed = await send('POST', '/api/money/reapply', { ai: true });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /上限/);
});

test('アプリ: 自分の口座の登録 → 口座を選んで明細を記録 → 確認が必要な取引が出て、相手の明細で解消する', async (t) => {
  const s = await start(undefined, async () => ({
    note: '',
    dropped: 0,
    candidates: [
      { type: 'expense', amount: 5000, category: 'その他', date: '2026-12-10', memo: 'ﾁｬｰｼﾞ ｻﾝﾌﾟﾙﾍﾟｲ' },
      { type: 'expense', amount: 30000, category: 'その他', date: '2026-12-12', memo: 'サンプル取引所' },
    ],
  }));
  t.after(s.close);
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${s.base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const month = async () => (await fetch(`${s.base}/api/money?month=2026-12`)).json();

  const bank = (await (await send('POST', '/api/money/accounts', { name: 'サンプル銀行' })).json()).account;
  const pay = (await (await send('POST', '/api/money/accounts', { name: 'サンプルペイ' })).json()).account;
  assert.equal((await send('POST', '/api/money/accounts', { name: 'サンプルペイ' })).status, 400);
  assert.equal((await send('POST', '/api/money/rules', { keywords: ['サンプル取引所'], applies: 'expense', category: '投資テスト', exclude: false })).status, 201);

  // 候補の段階で、振替とルールのカテゴリが分かる
  const analyzed = await (await send('POST', '/api/money/import/analyze', { name: 'bank.csv', data: 'YQ==' })).json();
  assert.deepEqual(analyzed.candidates.map((c: { category: string; transfer?: boolean }) => [c.category, c.transfer === true]), [['振替', true], ['投資テスト', false]]);

  assert.equal((await send('POST', '/api/money/entries/bulk', { entries: analyzed.candidates, accountId: 'nope' })).status, 400);
  assert.equal((await send('POST', '/api/money/entries/bulk', { entries: analyzed.candidates, accountId: bank.id })).status, 201);
  let m = await month();
  assert.equal(m.accounts.length, 2);
  assert.deepEqual([m.summary.expense, m.summary.transferOut], [30000, 5000]);
  assert.deepEqual(m.issues.map((i: { issue: string; accountName?: string }) => [i.issue, i.accountName]), [['no-destination-statement', 'サンプルペイ']]);

  await send('POST', '/api/money/entries/bulk', { entries: [{ type: 'income', amount: 5000, category: '振替', date: '2026-12-10', memo: 'チャージ' }], accountId: pay.id });
  m = await month();
  assert.deepEqual(m.issues, []);
  assert.equal(m.summary.income, 0);

  assert.equal((await send('DELETE', `/api/money/accounts/${pay.id}`)).status, 200);
  assert.equal((await send('DELETE', `/api/money/accounts/${pay.id}`)).status, 404);
});

test('アプリ: 給与明細と源泉徴収票を読み取り → 記録 → 月の画面に出て、入金と突き合わせる', async (t) => {
  const payslip = { kind: 'salary' as const, payDate: '2026-12-25', gross: 300000, net: 240000, deductions: [{ name: '所得税', amount: 60000 }], payer: 'サンプル株式会社' };
  const withholding = { year: 2026, payment: 4200000, afterDeduction: -1, withholdingTax: 82000, socialInsurance: 610000, payer: 'サンプル株式会社' };
  const s = await start(undefined, async () => ({ note: '', dropped: 0, candidates: [], payslips: [payslip], withholdings: [withholding] }));
  t.after(s.close);
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${s.base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const month = async () => (await fetch(`${s.base}/api/money?month=2026-12`)).json();

  const analyzed = await (await send('POST', '/api/money/import/analyze', { name: 'slip.pdf', data: 'YQ==' })).json();
  assert.deepEqual([analyzed.candidates.length, analyzed.payslips.length, analyzed.withholdings.length], [0, 1, 1]);
  assert.equal((await send('POST', '/api/money/documents', {})).status, 400);
  assert.deepEqual(await (await send('POST', '/api/money/documents', { payslips: analyzed.payslips, withholdings: analyzed.withholdings })).json(), { payslips: 1, withholdings: 1, skipped: 0 });

  let m = await month();
  // 銀行の明細に入金が無いあいだは、給与明細の手取りを収入に数える
  assert.deepEqual([m.summary.income, m.summary.payslipIncome], [240000, 240000]);
  assert.equal(m.payslips.length, 1);
  assert.equal(m.withholdings[0].year, 2026);
  assert.deepEqual(m.issues, []);

  await send('POST', '/api/money/entries/bulk', { entries: [{ type: 'income', amount: 240000, category: '給与', date: '2026-12-25', memo: 'キュウヨ' }] });
  m = await month();
  assert.deepEqual(m.issues, []);
  assert.equal(m.summary.income, 240000);
  assert.equal(m.payslips[0].entryId, m.entries[0].id);

  assert.equal((await send('DELETE', `/api/money/payslips/${m.payslips[0].id}`)).status, 200);
  assert.equal((await send('DELETE', `/api/money/withholdings/${m.withholdings[0].id}`)).status, 200);
  assert.equal((await send('DELETE', `/api/money/withholdings/${m.withholdings[0].id}`)).status, 404);
  m = await month();
  assert.deepEqual([m.payslips.length, m.withholdings.length, m.entries[0].payslipId], [0, 0, undefined]);
});

test('アプリ: 支給日が書かれていない給与明細は、候補として返し、同じ金額の入金の日を参考に付ける。支給日なしでは記録できない', async (t) => {
  const payslip = { kind: 'salary' as const, issueDate: '2026-12-20', gross: 300000, net: 240000, deductions: [{ name: '所得税', amount: 60000 }] };
  const s = await start(undefined, async () => ({ note: '', dropped: 0, candidates: [], payslips: [payslip], withholdings: [] }));
  t.after(s.close);
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${s.base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  await send('POST', '/api/money/entries/bulk', { entries: [{ type: 'income', amount: 240000, category: '給与', date: '2026-12-24', memo: 'キュウヨ' }] });

  const analyzed = await (await send('POST', '/api/money/import/analyze', { name: 'slip.pdf', data: 'YQ==' })).json();
  assert.equal(analyzed.payslips[0].payDate, undefined);
  assert.deepEqual(analyzed.payslips[0].depositDates, ['2026-12-24']);
  // 給料日を決めておくと、その決まりから求めた日を入れて返す（本人が確かめる印つき）
  assert.equal((await send('PUT', '/api/money/payday', { payday: { day: 40, shift: 'before', month: 'same' } })).status, 400);
  assert.equal((await send('PUT', '/api/money/payday', { payday: { day: 25, shift: 'before', month: 'same' } })).status, 200);
  const guessed = await (await send('POST', '/api/money/import/analyze', { name: 'slip.pdf', data: 'YQ==' })).json();
  assert.deepEqual([guessed.payslips[0].payDate, guessed.payslips[0].payDateFromRule], ['2026-12-25', true]);
  assert.equal((await send('POST', '/api/money/documents', { payslips: analyzed.payslips })).status, 400);
  // 本人が支給日を入れれば記録でき、入金と対になる
  assert.equal((await send('POST', '/api/money/documents', { payslips: [{ ...analyzed.payslips[0], payDate: '2026-12-24' }] })).status, 201);
  const m = await (await fetch(`${s.base}/api/money?month=2026-12`)).json();
  assert.equal(m.payslips[0].entryId, m.entries[0].id);
  assert.equal(m.payslips[0].issueDate, undefined); // 参考の項目は保存しない
});

test('アプリ: 開発部に回せるお金を渡す入口は、専用の合言葉だけで開き、金額と期間だけを返す', async (t) => {
  const s = await start('app-secret-token', undefined, undefined, 'funds-secret-token');
  t.after(s.close);
  const get = (token?: string, path = '/api/funds') => fetch(`${s.base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  // 合言葉なし・アプリの合言葉・URLに載せた合言葉では開かない
  assert.equal((await get()).status, 401);
  assert.equal((await get('app-secret-token')).status, 401);
  assert.equal((await get(undefined, '/api/funds?token=funds-secret-token')).status, 401);
  // 専用の合言葉では、ほかのAPIは開かない
  assert.equal((await get('funds-secret-token', '/api/money?month=2026-12')).status, 401);
  assert.equal((await get('funds-secret-token', '/api/mentions')).status, 401);
  assert.equal((await post(`${s.base}/api/funds`, {}, { Authorization: 'Bearer funds-secret-token' })).status, 405);

  // 記録が無いうちは、数字を作らない
  let body = await (await get('funds-secret-token')).json();
  assert.equal(body.amount, null);
  assert.equal(typeof body.reason, 'string');

  // 今日は 2026-12-15（金額はすべて架空）。生活費は 12/1〜12/14 の14日で 28,000 → 1日 2,000、残り17日を見込む
  s.money.addMany([
    { type: 'expense', amount: 300000, category: '食費', date: '2026-11-20', memo: 'サンプル' },
    { type: 'income', amount: 200000, category: '給与', date: '2026-12-10', memo: 'サンプル' },
    { type: 'expense', amount: 60000, category: '住まい', date: '2026-12-12', memo: 'サンプル' },
    { type: 'expense', amount: 28000, category: '食費', date: '2026-12-14', memo: 'サンプル' },
  ]);
  const res = await get('funds-secret-token');
  body = await res.json();
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(body).sort(), ['amount', 'from', 'to']);
  assert.equal(body.amount, 200000 - 60000 - 28000 - 2000 * 17);
  assert.deepEqual([body.from, body.to], ['2026-12-01', '2026-12-31']);
  // 生活費の予想は、アプリの合言葉でだけ変えられる
  const put = (token: string) => fetch(`${s.base}/api/money/living-estimate`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ amount: 100000 }) });
  assert.equal((await put('funds-secret-token')).status, 401);
  assert.equal((await put('app-secret-token')).status, 200);
  assert.equal((await (await get('funds-secret-token')).json()).amount, 40000);
});

test('アプリ: 専用の合言葉を設定していなければ、開発部に回せるお金を渡す入口は無い', async (t) => {
  const s = await start('app-secret-token');
  t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/funds`, { headers: { Authorization: 'Bearer app-secret-token' } })).status, 404);
});
