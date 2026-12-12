import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAdapter } from '../src/adapters/mock.ts';
import { MentionStore } from '../src/core/store.ts';
import { Yorisoi } from '../src/core/yorisoi.ts';
import { DEFAULT_AUTO_REPLY, validateRules, type AutoReplyConfig } from '../src/core/rules.ts';
import type { Mention, Notifier, SnsAdapter } from '../src/core/types.ts';
import { tempFile } from './helpers.ts';

const mention = (id: string, author: string, text: string, createdAt = '2026-11-18T00:00:00Z'): Mention => ({
  id: `mock:${id}`,
  platform: 'mock',
  author,
  text,
  createdAt,
  replyRef: {},
});

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const recent = () => daysAgo(0.01);

class RecordingNotifier implements Notifier {
  readonly name = 'rec';
  batches: Mention[][] = [];
  fail = false;
  async notify(m: Mention[]) {
    if (this.fail) throw new Error('down');
    this.batches.push(m);
  }
}

async function setup(autoReply: AutoReplyConfig = DEFAULT_AUTO_REPLY, adapters?: SnsAdapter[]) {
  const store = new MentionStore(await tempFile());
  const adapter = new MockAdapter([]);
  const notifier = new RecordingNotifier();
  const logs: string[] = [];
  const app = new Yorisoi({
    adapters: adapters ?? [adapter],
    notifiers: [notifier],
    store,
    autoReply,
    log: (l) => logs.push(l),
  });
  return { store, adapter, notifier, app, logs };
}

test('新しいメンションだけを通知し、2回目は同じものを通知しない', async () => {
  const { app, adapter, notifier, store } = await setup();
  const mentions = (adapter as unknown as { mentions: Mention[] }).mentions;
  mentions.push(mention('1', 'a', 'hi'));
  await app.sync();
  mentions.push(mention('2', 'b', 'yo', '2026-11-18T01:00:00Z'));
  const r = await app.sync();
  assert.deepEqual(r.added.map((m) => m.id), ['mock:2']);
  assert.equal(notifier.batches.length, 2);
  assert.equal(store.get('mock:1')?.status, 'notified');
});

test('保存したものは読み直しても残る', async () => {
  const path = await tempFile();
  const s1 = new MentionStore(path);
  s1.addNew([mention('1', 'a', 'hi')]);
  await s1.save();
  const s2 = new MentionStore(path);
  await s2.load();
  assert.equal(s2.get('mock:1')?.text, 'hi');
});

test('通知に失敗したら「未通知」のまま残す', async () => {
  const { app, adapter, notifier, store } = await setup();
  (adapter as unknown as { mentions: Mention[] }).mentions.push(mention('1', 'a', 'hi'));
  notifier.fail = true;
  const r = await app.sync();
  assert.equal(store.get('mock:1')?.status, 'new');
  assert.equal(r.errors[0].platform, 'notifier:rec');
});

test('1つのSNSが失敗しても他のSNSは集める', async () => {
  const broken: SnsAdapter = {
    platform: 'slack',
    fetchMentions: async () => {
      throw new Error('boom');
    },
    reply: async () => {},
  };
  const ok = new MockAdapter([mention('1', 'a', 'hi')]);
  const { app } = await setup(DEFAULT_AUTO_REPLY, [broken, ok]);
  const r = await app.sync();
  assert.equal(r.added.length, 1);
  assert.deepEqual(r.errors, [{ platform: 'slack', error: 'boom' }]);
});

test('指示した返信を送り、返信済みにする', async () => {
  const { app, adapter, store } = await setup();
  (adapter as unknown as { mentions: Mention[] }).mentions.push(mention('abc', 'a', 'hi'));
  await app.sync();
  await app.sendReply('mock:ab', 'どうも'); // 前方一致
  assert.equal(adapter.sent[0].text, 'どうも');
  assert.equal(store.get('mock:abc')?.status, 'replied');
  assert.equal(store.get('mock:abc')?.reply?.by, 'manual');
});

test('自動返信: 初期設定では何も送らない', async () => {
  const { app, adapter } = await setup();
  const mentions = (adapter as unknown as { mentions: Mention[] }).mentions;
  mentions.push(mention('0', 'x', 'seed'));
  await app.sync();
  mentions.push(mention('1', 'a', 'ありがとう'));
  await app.sync();
  assert.equal(adapter.sent.length, 0);
});

const rules: AutoReplyConfig['rules'] = [{ name: 'お礼', contains: ['ありがとう'], reply: 'こちらこそ！' }];

test('自動返信: お試しモードでは送らずに予定だけ記録する', async () => {
  const { app, adapter, logs } = await setup({ enabled: true, dryRun: true, rules });
  const mentions = (adapter as unknown as { mentions: Mention[] }).mentions;
  mentions.push(mention('0', 'x', 'seed'));
  await app.sync();
  mentions.push(mention('1', 'a', 'ありがとう', recent()));
  const r = await app.sync();
  assert.equal(adapter.sent.length, 0);
  assert.equal(r.autoReplies[0].sent, false);
  assert.match(logs[0], /お試しモード/);
});

test('自動返信: 有効にするとルールに一致したものだけに返信する', async () => {
  const { app, adapter, store } = await setup({ enabled: true, dryRun: false, rules });
  const mentions = (adapter as unknown as { mentions: Mention[] }).mentions;
  mentions.push(mention('0', 'x', 'ありがとう（初回取り込み分）'));
  await app.sync();
  assert.equal(adapter.sent.length, 0, '初回に取り込んだ過去分には返信しない');
  mentions.push(mention('1', 'a', 'ありがとう', recent()), mention('2', 'b', 'こんにちは', recent()), mention('3', 'c', 'ありがとう（3日前）', daysAgo(3)));
  await app.sync();
  assert.deepEqual(adapter.sent.map((s) => [s.mention.id, s.text]), [['mock:1', 'こちらこそ！']]);
  assert.equal(store.get('mock:1')?.reply?.by, 'rule');
  assert.equal(store.get('mock:2')?.status, 'notified');
  assert.equal(store.get('mock:3')?.status, 'notified', '1日より古いものには自動で返信しない');
});

test('条件の無いルール（全員に返信）は受け付けない', () => {
  assert.throws(() => validateRules([{ name: 'all', reply: 'hi' }]), /from か contains/);
});

test('保存期間: 古いものは消し、取り込み直して「新着」にもしない', async () => {
  const store = new MentionStore(await tempFile());
  const adapter = new MockAdapter([mention('old', 'a', '古い', daysAgo(100)), mention('new', 'b', '新しい', daysAgo(10))]);
  const notifier = new RecordingNotifier();
  const app = new Yorisoi({ adapters: [adapter], notifiers: [notifier], store, autoReply: DEFAULT_AUTO_REPLY, keepDays: 62, log: () => {} });
  store.addNew([mention('stored-old', 'c', '保存済みの古いもの', daysAgo(90)), mention('edge', 'd', '境目', daysAgo(62.5))]);

  const r = await app.sync();
  assert.deepEqual(r.added.map((m) => m.id), ['mock:new']);
  assert.equal(store.get('mock:old'), undefined, '期間より古いものは取り込まない');
  assert.equal(store.get('mock:stored-old'), undefined, '期間を過ぎた保存分は消す');
  assert.ok(store.get('mock:edge'), '境目の1日は消さない（消してすぐ取り込み直すのを防ぐ）');
  assert.equal((await app.sync()).added.length, 0);
});

test('複数アカウント: 返信は、そのメッセージが届いたアカウントから送る', async () => {
  class Acc extends MockAdapter {
    readonly account?: string;
    constructor(mentions: Mention[], account?: string) {
      super(mentions);
      this.account = account;
    }
  }
  const first = new Acc([mention('1', 'a', '1つ目宛て')]);
  const second = new Acc([{ ...mention('2:1', 'b', '2つ目宛て'), account: '2' }], '2');
  const { app } = await setup(DEFAULT_AUTO_REPLY, [first, second]);
  await app.sync();
  await app.sendReply('mock:2:1', '了解です');
  await app.sendReply('mock:1', 'はい');
  assert.deepEqual(second.sent.map((s) => s.text), ['了解です']);
  assert.deepEqual(first.sent.map((s) => s.text), ['はい']);
});

test('同期: 保存済みかどうかをアダプタに伝える（取り直しを省くため）', async () => {
  const seen: boolean[] = [];
  const adapter: SnsAdapter = {
    platform: 'mock',
    async fetchMentions(options) {
      seen.push(options?.known?.('mock:1') ?? false);
      return [mention('1', 'a', 'x')];
    },
    async reply() {},
  };
  const { app } = await setup(DEFAULT_AUTO_REPLY, [adapter]);
  await app.sync();
  await app.sync();
  assert.deepEqual(seen, [false, true]);
});

test('対応不要: 直近の分だけ残して削除し、削除したものは取り込み直さない', async () => {
  const path = await tempFile();
  const store = new MentionStore(path, { keepIgnored: 2 });
  const all = ['a', 'b', 'c', 'd'].map((id, i) => mention(id, 'x', id, daysAgo(10 - i)));
  const adapter = new MockAdapter(all);
  const notifier = new RecordingNotifier();
  const app = new Yorisoi({ adapters: [adapter], notifiers: [notifier], store, autoReply: DEFAULT_AUTO_REPLY, keepDays: 62, log: () => {} });
  await app.sync();

  // d → a → b の順に対応不要にする。残るのは「新しく対応不要にした」a と b
  store.setStatus('mock:d', 'ignored', new Date('2026-12-01T00:00:00Z'));
  store.setStatus('mock:a', 'ignored', new Date('2026-12-02T00:00:00Z'));
  store.setStatus('mock:b', 'ignored', new Date('2026-12-03T00:00:00Z'));
  await store.save();
  assert.deepEqual(store.list().map((m) => m.id).sort(), ['mock:a', 'mock:b', 'mock:c']);
  assert.equal(store.has('mock:d'), true, '削除したことは覚えている');

  const r = await app.sync();
  assert.equal(r.added.length, 0, '削除したものを新着として取り込み直さない');
  assert.equal(notifier.batches.length, 1);

  // 再起動しても覚えている。未返信・返信済みは何件あっても消さない
  const again = new MentionStore(path, { keepIgnored: 2 });
  await again.load();
  assert.deepEqual(again.addNew(all), []);
  assert.equal(again.get('mock:c')?.status, 'notified');

  // 上限なし（未設定）なら消さない
  const unlimited = new MentionStore(await tempFile());
  unlimited.addNew(all);
  for (const m of all) unlimited.setStatus(m.id, 'ignored');
  await unlimited.save();
  assert.equal(unlimited.list().length, 4);
});

test('対応不要: 削除の覚え書きは、取り込みの対象期間を過ぎたら片づける', async () => {
  const store = new MentionStore(await tempFile(), { keepIgnored: 0 });
  store.addNew([mention('old', 'x', '古い', daysAgo(80)), mention('new', 'y', '新しい', daysAgo(5))]);
  store.setStatus('mock:old', 'ignored');
  store.setStatus('mock:new', 'ignored');
  await store.save();
  assert.equal(store.list().length, 0);
  store.prune(new Date(Date.now() - 63 * 86_400_000));
  assert.equal(store.has('mock:old'), false);
  assert.equal(store.has('mock:new'), true);
});
