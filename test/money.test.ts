import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MoneyInputError, MoneyStore, normalizeName } from '../src/money/store.ts';
import { tempFile } from './helpers.ts';

const lunch = { type: 'expense', amount: 900, category: '食費', date: '2026-12-30', memo: '昼ごはん' };

test('お金: 記録して保存し、読み直しても残っている', async () => {
  const path = await tempFile('money.json');
  const store = new MoneyStore(path);
  await store.load();
  const e = store.add(lunch);
  store.setMonthlyBudget(100000);
  await store.save();

  const again = new MoneyStore(path);
  await again.load();
  assert.deepEqual(again.get(e.id), e);
  assert.equal(again.monthlyBudget, 100000);
});

test('お金: 月ごとに集計する（収入・支出・収支・カテゴリ別）', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.add(lunch);
  store.add({ ...lunch, amount: 1100, date: '2026-12-31' });
  store.add({ type: 'expense', amount: 5000, category: '交通', date: '2026-12-01' });
  store.add({ type: 'income', amount: 250000, category: '給与', date: '2026-12-25' });
  store.add({ type: 'expense', amount: 7777, category: '食費', date: '2026-11-30' }); // 別の月

  const s = store.summary('2026-12');
  assert.equal(s.income, 250000);
  assert.equal(s.expense, 7000);
  assert.equal(s.balance, 243000);
  assert.deepEqual(s.expenseByCategory, [{ category: '交通', amount: 5000 }, { category: '食費', amount: 2000 }]);
  assert.deepEqual(store.list('2026-12').map((e) => e.date), ['2026-12-31', '2026-12-30', '2026-12-25', '2026-12-01']);
  assert.equal(store.summary('2026-10').balance, 0);
  assert.deepEqual(store.categories('expense'), ['食費', '交通']);
});

test('お金: 直す・削除する', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const e = store.add(lunch);
  const updated = store.update(e.id, { ...lunch, amount: 1200 });
  assert.equal(updated?.amount, 1200);
  assert.equal(updated?.createdAt, e.createdAt);
  assert.equal(store.update('nope', lunch), undefined);
  assert.equal(store.remove(e.id), true);
  assert.equal(store.remove(e.id), false);
  assert.equal(store.list('2026-12').length, 0);
});

test('お金: おかしな入力は受け付けない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const bad = [
    { ...lunch, amount: 0 },
    { ...lunch, amount: -5 },
    { ...lunch, amount: 1.5 },
    { ...lunch, amount: '900' },
    { ...lunch, type: 'other' },
    { ...lunch, category: '  ' },
    { ...lunch, category: 'あ'.repeat(31) },
    { ...lunch, date: '2026-02-30' },
    { ...lunch, date: '2026/12/30' },
    { ...lunch, memo: 'あ'.repeat(201) },
  ];
  for (const input of bad) assert.throws(() => store.add(input), MoneyInputError, JSON.stringify(input));
  assert.throws(() => store.setMonthlyBudget(0), MoneyInputError);
  store.setMonthlyBudget(null);
  assert.equal(store.monthlyBudget, null);
});

test('お金: 続けて保存しても、ファイルが壊れない', async () => {
  const path = await tempFile('money.json');
  const store = new MoneyStore(path);
  const saves = [];
  for (let i = 1; i <= 20; i++) {
    store.add({ ...lunch, amount: i });
    saves.push(store.save());
  }
  await Promise.all(saves);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(Object.keys(saved.entries).length, 20);
});

test('お金: 壊れたファイルは空で上書きせず、エラーにする', async () => {
  const path = await tempFile('money.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, '{こわれている');
  await assert.rejects(new MoneyStore(path).load());
});

// 名前はすべて架空のもの
const gift = { type: 'income', amount: 50000, category: 'その他', date: '2026-12-10', memo: '振込 ﾔﾏﾀﾞ ﾀﾛｳ' };

test('お金: 名前の照合は、半角カナ・空白・小さいカナ・ひらがなの違いを同じものとして扱う', () => {
  const a = normalizeName('ヤマダ　タロウ');
  for (const v of ['ﾔﾏﾀﾞ ﾀﾛｳ', 'やまだたろう', 'ヤマダ・タロウ', ' ﾔﾏﾀﾞﾀﾛｳ ']) assert.equal(normalizeName(v), a, v);
  assert.equal(normalizeName('ｼﾞﾖｳｼﾞ'), normalizeName('ジョウジ'));
  assert.equal(normalizeName('ＡＢＣ　ｓｈｏｐ'), 'ABCSHOP');
  assert.notEqual(normalizeName('ヤマダ ジロウ'), a);
});

test('お金: ルールに当てはまる入金は、カテゴリを付けて収入の合計から外す', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addRule({ keywords: ['山田太郎', 'ヤマダタロウ'] });
  const [imported] = store.addMany([gift, { ...gift, memo: '山田　太郎', date: '2026-12-20', categoryEdited: true }]);
  const typed = store.add({ ...gift, category: 'お祝い', date: '2026-12-21' });
  store.add({ type: 'income', amount: 200000, category: '給与', date: '2026-12-25', memo: 'ヤマダ商事' });
  store.add({ type: 'expense', amount: 3000, category: '交際', date: '2026-12-26', memo: 'ヤマダ タロウ へ送金' }); // 支出は対象外

  // 明細から取り込んだものはルールのカテゴリになる。本人が選んだカテゴリはそのままで、数え方だけ変わる
  assert.equal(imported.category, '仕送り');
  assert.equal(imported.excluded, true);
  assert.equal(typed.category, 'お祝い');
  assert.equal(typed.excluded, true);
  const s = store.summary('2026-12');
  assert.equal(s.income, 200000);
  assert.equal(s.excludedIncome, 150000);
  assert.equal(s.expense, 3000);
  assert.equal(s.balance, 197000);
  assert.deepEqual(s.incomeByCategory, [{ category: '給与', amount: 200000 }]);
});

test('お金: 更新（ルールの当てはめ直し）は今ある記録に反映し、本人が決めたカテゴリは変えない', async () => {
  const path = await tempFile('money.json');
  const store = new MoneyStore(path);
  const [a, b, c] = store.addMany([gift, { ...gift, date: '2026-11-10' }, { ...gift, date: '2026-10-10', category: 'お祝い', categoryEdited: true }]);
  const salary = store.add({ type: 'income', amount: 200000, category: '給与', date: '2026-12-25', memo: '給与' });
  store.update(b.id, { ...gift, date: '2026-11-10', category: 'お祝い' }); // あとから手で直した
  assert.equal(store.summary('2026-12').income, 250000);

  const rule = store.addRule({ keywords: ['ヤマダ タロウ'], category: '仕送り' });
  // 数えるだけのときは書き換えない
  assert.deepEqual(store.reapplyRules(true), { changed: 3, keptManual: 2 });
  assert.equal(store.get(a.id)?.excluded, undefined);

  assert.deepEqual(store.reapplyRules(), { changed: 3, keptManual: 2 });
  assert.equal(store.get(a.id)?.category, '仕送り');
  assert.equal(store.get(a.id)?.updatedAt, undefined);
  assert.equal(store.get(b.id)?.category, 'お祝い');
  assert.equal(store.get(b.id)?.excluded, true);
  assert.equal(store.get(c.id)?.category, 'お祝い');
  assert.equal(store.get(c.id)?.excluded, true);
  assert.deepEqual(store.get(salary.id), salary);
  assert.equal(store.summary('2026-12').income, 200000);
  assert.equal(store.summary('2026-11').excludedIncome, 50000);
  assert.deepEqual(store.reapplyRules(), { changed: 0, keptManual: 2 });

  // 保存して読み直しても、ルールと印は残る
  await store.save();
  const again = new MoneyStore(path);
  await again.load();
  assert.equal(again.rules.length, 1);
  assert.equal(again.summary('2026-12').excludedIncome, 50000);

  // ルールを消して更新すると、収入に戻る
  assert.equal(again.removeRule(rule.id), true);
  assert.deepEqual(again.reapplyRules(), { changed: 3, keptManual: 0 });
  assert.equal(again.summary('2026-12').income, 250000);
  assert.equal(again.get(a.id)?.category, 'その他');
  assert.equal(again.get(b.id)?.category, 'お祝い');
});

test('お金: AIでの付け直しの対象は、AIが付けたカテゴリの記録だけ。本人が決めたもの・ルールのものは触らない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addRule({ keywords: ['ヤマダ タロウ'] });
  const shop = { type: 'expense', amount: 980, category: 'その他', date: '2026-12-05', memo: '動画配信サービス' };
  const [ai, , chosen, ruled] = store.addMany([shop, { ...shop, memo: '' }, { ...shop, memo: '本屋', categoryEdited: true }, gift]);
  const typed = store.add({ ...shop, memo: '手入力' });
  const edited = store.addMany([{ ...shop, memo: 'あとで直す' }])[0];
  store.update(edited.id, { ...shop, memo: 'あとで直す', category: '趣味・娯楽' });

  assert.deepEqual(store.recategorizeTargets().map((e) => e.id), [ai.id]);
  const changed = store.applyCategories(new Map([
    [ai.id, 'サブスク'],
    [chosen.id, 'サブスク'], // 本人が選んだもの
    [ruled.id, '給与'], // ルールで決まったもの
    [typed.id, 'サブスク'], // 手入力
    [edited.id, 'サブスク'], // あとから直したもの
    ['nope', 'サブスク'],
  ]));
  assert.equal(changed, 1);
  assert.equal(store.get(ai.id)?.category, 'サブスク');
  assert.equal(store.get(chosen.id)?.category, 'その他');
  assert.equal(store.get(ruled.id)?.category, '仕送り');
  assert.equal(store.get(typed.id)?.category, 'その他');
  assert.equal(store.get(edited.id)?.category, '趣味・娯楽');
  // 選べないカテゴリをAIが返しても入れない
  assert.equal(store.applyCategories(new Map([[ai.id, '存在しないカテゴリ']])), 0);
  assert.equal(store.get(ai.id)?.category, 'サブスク');
});

test('お金: 短すぎる名前や空のルールは受け付けない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  for (const keywords of [[], ['  '], ['ア'], ['・ '], 'ヤマダ']) assert.throws(() => store.addRule({ keywords }), MoneyInputError, JSON.stringify(keywords));
  assert.equal(store.rules.length, 0);
});
