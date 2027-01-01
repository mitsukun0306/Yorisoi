import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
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

// ---- 出金のルールと、自分の口座あての振替（名前はすべて架空） ----
const bankRow = (over: Record<string, unknown>) => ({ type: 'expense', amount: 5000, category: 'その他', date: '2026-12-10', memo: '', ...over });

test('お金: 出金のルールでカテゴリを付けられる。合計に数えるかは切り替えられ、更新で今の記録に反映される', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const rule = store.addRule({ keywords: ['サンプル取引所', 'ｻﾝﾌﾟﾙﾄﾘﾋｷｼﾞﾖ'], applies: 'expense', category: '投資テスト', exclude: false });
  const [a] = store.addMany([bankRow({ amount: 30000, memo: '振込 ｻﾝﾌﾟﾙﾄﾘﾋｷｼﾞｮ(ｶ' }), bankRow({ type: 'income', memo: 'サンプル取引所 出金' })]);
  assert.equal(a.category, '投資テスト');
  assert.equal(a.excluded, undefined);
  let s = store.summary('2026-12');
  assert.deepEqual([s.expense, s.excludedExpense, s.income], [30000, 0, 5000]); // 入金には当たらない

  // 「合計に数えない」に切り替えて更新
  store.removeRule(rule.id);
  store.addRule({ keywords: ['サンプル取引所', 'サンプルトリヒキジョ'], applies: 'expense', category: '投資テスト', exclude: true });
  assert.equal(store.summary('2026-12').expense, 30000); // 更新するまでは変わらない
  assert.deepEqual(store.reapplyRules(), { changed: 1, keptManual: 0 });
  s = store.summary('2026-12');
  assert.deepEqual([s.expense, s.excludedExpense], [0, 30000]);
  assert.deepEqual(s.expenseByCategory, []);
  assert.throws(() => store.addRule({ keywords: ['サンプル'], applies: 'expense' }), MoneyInputError); // 出金はカテゴリが必要
  assert.throws(() => store.addRule({ keywords: ['サンプル'], applies: 'expense', category: '振替' }), MoneyInputError);
});

test('お金: 自分の口座あての振替は支出に数えず、振り込み先の明細の入金と突き合わせる', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const bank = store.addAccount({ name: 'サンプル銀行' });
  const pay = store.addAccount({ name: 'サンプルペイ', keywords: ['サンプルペイ', 'SAMPLEPAY'] });

  // 銀行の明細だけを読み込んだ段階: 振り込み先の明細が無いので、確認が必要
  const [out] = store.addMany([bankRow({ memo: 'ﾁｬｰｼﾞ ｻﾝﾌﾟﾙﾍﾟｲ' }), bankRow({ amount: 800, category: '食費', memo: 'コンビニ' })], bank.id);
  assert.equal(store.get(out.id)?.category, '振替');
  assert.equal(store.get(out.id)?.excluded, true);
  assert.equal(store.get(out.id)?.issue, 'no-destination-statement');
  assert.deepEqual(store.issues().map((i) => [i.issue, i.accountName]), [['no-destination-statement', 'サンプルペイ']]);
  let s = store.summary('2026-12');
  assert.deepEqual([s.expense, s.transferOut], [800, 5000]);

  // 振り込み先の明細を読み込むと対になり、実際の使い道はそちらで数える
  const [inc] = store.addMany(
    [bankRow({ type: 'income', category: '振替', date: '2026-12-11', memo: 'チャージ' }), bankRow({ amount: 1200, category: '食費', date: '2026-12-12', memo: 'ラーメン屋' })],
    pay.id,
  );
  assert.equal(store.get(out.id)?.issue, undefined);
  assert.equal(store.get(out.id)?.pairId, inc.id);
  assert.equal(store.get(inc.id)?.excluded, true);
  assert.equal(store.issues().length, 0);
  s = store.summary('2026-12');
  assert.deepEqual([s.income, s.excludedIncome, s.expense, s.transferOut, s.balance], [0, 0, 2000, 5000, -2000]);

  // 対の入金を消すと、また確認が必要になる（明細はあるのに入金が無い）
  store.remove(inc.id);
  assert.equal(store.get(out.id)?.issue, 'no-matching-deposit');
  assert.equal(store.get(out.id)?.pairId, undefined);
});

test('お金: 突き合わせは金額と日付（前1日〜後3日）で行い、1つの入金は1つの振替にだけ対応させる', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const pay = store.addAccount({ name: 'サンプルペイ' });
  const inc = (date: string, amount = 5000) => bankRow({ type: 'income', category: '振替', date, amount, memo: 'チャージ' });
  const [late, , wrongAmount, ok] = store.addMany([inc('2026-12-20'), inc('2026-12-11'), inc('2026-12-10', 4999), inc('2026-12-13')], pay.id);
  const [a, b, c] = store.addMany([bankRow({ memo: 'サンプルペイ' }), bankRow({ memo: 'サンプルペイ 2回目' }), bankRow({ memo: 'サンプルペイ 3回目' })]);

  assert.equal(store.get(a.id)?.pairId !== undefined && store.get(b.id)?.pairId !== undefined, true);
  assert.notEqual(store.get(a.id)?.pairId, store.get(b.id)?.pairId);
  assert.equal(store.get(ok.id)?.pairId !== undefined, true);
  assert.equal(store.get(c.id)?.issue, 'no-matching-deposit'); // 3つ目に対応する入金は無い
  // 対にならなかった振替の入金は、収入に数えず、確認が必要として出す
  assert.equal(store.get(late.id)?.issue, 'unknown-source');
  assert.equal(store.get(wrongAmount.id)?.issue, 'unknown-source');
  assert.equal(store.summary('2026-12').income, 0);
});

test('お金: 行き先の分からない振替は、支出に数えたまま確認が必要として出す。口座を登録して更新すると解消する', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const [t, chosen] = store.addMany([bankRow({ category: '振替', memo: 'ﾌﾘｺﾐ ｻﾝﾌﾟﾙﾁﾖｷﾝ' }), bankRow({ category: '貯金', memo: 'サンプル貯金 積立', categoryEdited: true })]);
  assert.equal(store.get(t.id)?.issue, 'unknown-destination');
  assert.equal(store.summary('2026-12').expense, 10000);

  const savings = store.addAccount({ name: 'サンプル貯金', keywords: ['サンプル貯金', 'サンプルチョキン'] });
  assert.equal(store.get(t.id)?.issue, 'unknown-destination'); // 登録しただけでは変わらない
  assert.deepEqual(store.reapplyRules(true), { changed: 2, keptManual: 1 });
  assert.deepEqual(store.reapplyRules(), { changed: 2, keptManual: 1 });
  assert.equal(store.get(t.id)?.issue, 'no-destination-statement');
  assert.equal(store.get(t.id)?.transferAccountId, savings.id);
  // 本人が決めたカテゴリは変えないが、数え方（振替）は反映する
  assert.equal(store.get(chosen.id)?.category, '貯金');
  assert.equal(store.get(chosen.id)?.excluded, true);
  assert.equal(store.summary('2026-12').expense, 0);

  // 口座を消して更新すると元に戻る（AIが付けていたカテゴリにも戻る）
  store.removeAccount(savings.id);
  store.reapplyRules();
  assert.equal(store.get(t.id)?.category, '振替');
  assert.equal(store.get(t.id)?.issue, 'unknown-destination');
  assert.equal(store.summary('2026-12').expense, 10000);
});

test('お金: その口座自身の明細では、同じ名前が出ても振替にしない。知らない口座や同じ名前の登録は断る', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const pay = store.addAccount({ name: 'サンプルペイ' });
  const [own] = store.addMany([bankRow({ amount: 300, category: '食費', memo: 'サンプルペイ加盟店 パン屋' })], pay.id);
  assert.equal(own.transferAccountId, undefined);
  assert.equal(store.summary('2026-12').expense, 300);
  assert.throws(() => store.addMany([bankRow({})], 'nope'), MoneyInputError);
  assert.throws(() => store.addAccount({ name: 'サンプルペイ' }), MoneyInputError);
  assert.throws(() => store.addAccount({ name: 'ペ' }), MoneyInputError);
  assert.throws(() => store.addAccount({ name: '' }), MoneyInputError);
});

test('お金: 以前の形式のデータ（入金だけのルール、口座なし）もそのまま読める', async () => {
  const path = await tempFile('money.json');
  await writeFile(path, JSON.stringify({
    version: 1,
    monthlyBudget: null,
    rules: [{ id: 'r1', keywords: ['ヤマダタロウ'], category: '仕送り' }],
    entries: { e1: { id: 'e1', type: 'income', amount: 50000, category: '仕送り', date: '2026-12-10', memo: 'ﾔﾏﾀﾞ ﾀﾛｳ', source: 'import', excluded: true, ruleId: 'r1', createdAt: '2026-12-10T00:00:00Z' } },
  }));
  const store = new MoneyStore(path);
  await store.load();
  assert.deepEqual(store.rules[0], { id: 'r1', keywords: ['ヤマダタロウ'], category: '仕送り', applies: 'income', exclude: true });
  assert.deepEqual(store.accounts, []);
  assert.deepEqual(store.reapplyRules(), { changed: 0, keptManual: 0 });
  assert.equal(store.summary('2026-12').excludedIncome, 50000);
  // ルールを消して更新すると、収入に戻り、カテゴリは「その他」になる
  store.removeRule('r1');
  store.reapplyRules();
  assert.equal(store.get('e1')?.category, 'その他');
  assert.equal(store.summary('2026-12').income, 50000);
});

test('お金: 口座なしで取り込み済みの行は、口座を選んで取り込み直すと二重にならず口座だけが付く', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const pay = store.addAccount({ name: 'サンプルペイ' });
  const rows = [bankRow({ type: 'income', category: '振替', memo: 'チャージ' }), bankRow({ amount: 700, category: '食費', memo: 'パン屋' })];
  const [old] = store.addMany(rows);
  store.addMany([bankRow({ memo: 'サンプルペイ チャージ' })]); // 銀行側の出金
  assert.equal(store.issues().length, 2); // 出金は明細なし、入金は出どころ不明

  const added = store.addMany([...rows, bankRow({ amount: 900, category: '食費', memo: '新しい行' })], pay.id);
  assert.equal(added.length, 1);
  assert.equal(store.lastAdopted, 2);
  assert.equal(store.list('2026-12').length, 4);
  assert.equal(store.get(old.id)?.accountId, pay.id);
  assert.equal(store.issues().length, 0);
});

// ---- 給与明細と源泉徴収票（金額・名前はすべて架空） ----
const slip = (over: Record<string, unknown> = {}) => ({
  kind: 'salary',
  payDate: '2026-12-25',
  gross: 300000,
  net: 240000,
  deductions: [{ name: '健康保険', amount: 15000 }, { name: '厚生年金', amount: 27000 }, { name: '所得税', amount: 8000 }, { name: '住民税', amount: 10000 }],
  payer: 'サンプル株式会社',
  ...over,
});

test('お金: 給与明細は、銀行に入金が無い月だけ手取りを収入に数え、入金が見つかれば入金の側に一本化する', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  assert.deepEqual(store.addDocuments({ payslips: [slip()] }), { payslips: 1, withholdings: 0, skipped: 0 });
  // 銀行の明細が無い月: 手取りを収入に数える。確認が必要には出さない
  let s = store.summary('2026-12');
  assert.deepEqual([s.income, s.payslipIncome, s.incomeByCategory], [240000, 240000, [{ category: '給与', amount: 240000 }]]);
  assert.equal(store.issues().length, 0);

  // 日付が離れた入金とは対にしない（別の収入として数える）
  store.addMany([bankRow({ type: 'income', category: '給与', amount: 240000, date: '2026-12-30' })]);
  assert.equal(store.payslips('2026-12')[0].entryId, undefined);

  // 休日で前倒しになった入金と対になり、収入は入金の1回だけ数える
  const [dep] = store.addMany([bankRow({ type: 'income', category: '給与', amount: 240000, date: '2026-12-24', memo: 'キュウヨ' })]);
  const [p] = store.payslips('2026-12');
  assert.equal(p.entryId, dep.id);
  assert.equal(p.counted, undefined);
  assert.equal(store.get(dep.id)?.payslipId, p.id);
  s = store.summary('2026-12');
  assert.deepEqual([s.income, s.payslipIncome], [480000, 0]);

  // 同じ給与明細をもう一度読み込んでも二重にならない
  assert.deepEqual(store.addDocuments({ payslips: [slip()] }), { payslips: 0, withholdings: 0, skipped: 1 });

  // 入金を消すと、また給与明細から数える。給与明細を消すと、その分は無くなる
  store.remove(dep.id);
  assert.equal(store.summary('2026-12').payslipIncome, 240000);
  assert.equal(store.removePayslip(p.id), true);
  assert.equal(store.summary('2026-12').income, 240000);
  assert.equal(store.removePayslip(p.id), false);
});

test('お金: 近い日に金額の違う給与の入金があるときは、二重に数えず、確認が必要として出す', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const [dep] = store.addMany([bankRow({ type: 'income', category: '給与', amount: 239000, date: '2026-12-25' })]);
  store.addDocuments({ payslips: [slip()] });
  assert.deepEqual(store.issues().map((i) => [i.issue, i.payslip, i.amount]), [['salary-amount-mismatch', true, 240000]]);
  assert.deepEqual([store.summary('2026-12').income, store.summary('2026-12').payslipIncome], [239000, 0]);
  // 給与でない入金（カテゴリが別）は、ぶつかるものと見なさない
  store.update(dep.id, bankRow({ type: 'income', category: '副収入', amount: 239000, date: '2026-12-25' }));
  assert.equal(store.issues().length, 0);
  assert.equal(store.summary('2026-12').income, 239000 + 240000);
});

test('お金: 1つの入金は1枚の給与明細にだけ対応させる。振替の入金は給与と見なさない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const pay = store.addAccount({ name: 'サンプルペイ' });
  store.addMany([bankRow({ type: 'income', category: '振替', amount: 240000, date: '2026-12-25', memo: 'チャージ' })], pay.id);
  store.addDocuments({ payslips: [slip(), slip({ gross: 310000 })] });
  assert.equal(store.payslips('2026-12').filter((p) => p.entryId).length, 0);
  store.addMany([bankRow({ type: 'income', category: '給与', amount: 240000, date: '2026-12-25' })]);
  assert.equal(store.payslips('2026-12').filter((p) => p.entryId).length, 1);
  assert.equal(store.payslips('2026-12').filter((p) => p.counted).length, 1);
});

test('お金: 以前の決まりで保存された給与明細も、読み込んだ時点で今の決まりにそろう。更新の下見は変更なしになる', async () => {
  const path = await tempFile('money.json');
  const store = new MoneyStore(path);
  store.addDocuments({ payslips: [slip()] });
  const [dep] = store.addMany([bankRow({ type: 'income', category: '給与', amount: 240000, date: '2026-12-25' })]);
  await store.save();
  const raw = JSON.parse(await readFile(path, 'utf8'));
  delete raw.entries[dep.id].payslipId;
  delete raw.payslips[0].entryId;
  raw.payslips[0].issue = 'no-salary-deposit';
  await writeFile(path, JSON.stringify(raw));
  const again = new MoneyStore(path);
  await again.load();
  assert.equal(again.issues().length, 0);
  assert.equal(again.payslips('2026-12')[0].entryId, dep.id);
  assert.deepEqual(again.reapplyRules(true), { changed: 0, keptManual: 0 });
});

test('お金: 給料日の決まりから、支給日を求める（土日・祝日・年末年始をよける）', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  assert.equal(store.guessPayDate({ forMonth: '2026-09' }), undefined); // 決まりが無ければ求めない
  store.setPayday({ day: 25, shift: 'before', month: 'same' });
  assert.equal(store.guessPayDate({ forMonth: '2026-09' }), '2026-09-25'); // 金曜
  assert.equal(store.guessPayDate({ forMonth: '2026-10' }), '2026-10-23'); // 25日が日曜 → 金曜
  assert.equal(store.guessPayDate({ issueDate: '2026-07-10' }), '2026-07-24'); // 「○月分」が無ければ発行日の月。25日が土曜
  assert.equal(store.guessPayDate({}), undefined);
  store.setPayday({ day: 25, shift: 'after', month: 'same' });
  assert.equal(store.guessPayDate({ forMonth: '2026-10' }), '2026-10-26');
  store.setPayday({ day: 23, shift: 'before', month: 'same' });
  assert.equal(store.guessPayDate({ forMonth: '2026-11' }), '2026-11-20'); // 23日は祝日（月曜）→ 前の金曜
  assert.equal(store.guessPayDate({ forMonth: '2026-09' }), '2026-09-18'); // 21〜23日が連休 → 18日（金）
  store.setPayday({ day: 31, shift: 'before', month: 'same' });
  assert.equal(store.guessPayDate({ forMonth: '2026-12' }), '2026-12-30'); // 12/31 は銀行が休み
  assert.equal(store.guessPayDate({ forMonth: '2027-02' }), '2027-02-26'); // 月末（28日は日曜）
  store.setPayday({ day: 3, shift: 'after', month: 'same' });
  assert.equal(store.guessPayDate({ forMonth: '2027-01' }), '2027-01-04'); // 1/3 は銀行が休み
  store.setPayday({ day: 25, shift: 'none', month: 'same' });
  assert.equal(store.guessPayDate({ forMonth: '2026-10' }), '2026-10-25');
  assert.throws(() => store.setPayday({ day: 0, shift: 'before', month: 'same' }), MoneyInputError);
  assert.throws(() => store.setPayday({ day: 25, shift: 'x', month: 'same' }), MoneyInputError);
  assert.throws(() => store.setPayday({ day: 25, shift: 'before' }), MoneyInputError);
  // 翌月払い: 1月分は2月25日、12月分は翌年1月25日
  store.setPayday({ day: 25, shift: 'before', month: 'next' });
  assert.equal(store.guessPayDate({ forMonth: '2027-01', issueDate: '2027-01-25' }), '2027-02-25');
  assert.equal(store.guessPayDate({ forMonth: '2026-12' }), '2027-01-25');
  assert.equal(store.guessPayDate({ issueDate: '2026-09-25' }), '2026-09-25'); // 「○月分」が分からなければ発行日の月
  store.setPayday(null);
  assert.equal(store.payday, null);
});

test('お金: 源泉徴収票は年ごとの記録として持ち、月の収入には足さない。おかしな内容は断る', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const w = { year: 2026, payment: 4200000, afterDeduction: 2920000, withholdingTax: 82000, socialInsurance: -1, payer: 'サンプル株式会社 1234567890123' };
  assert.deepEqual(store.addDocuments({ withholdings: [w, { ...w, year: 2025 }] }), { payslips: 0, withholdings: 2, skipped: 0 });
  assert.deepEqual(store.withholdings.map((x) => x.year), [2026, 2025]);
  assert.equal(store.withholdings[0].socialInsurance, undefined); // 書かれていない項目は持たない
  assert.equal(store.withholdings[0].payer, 'サンプル株式会社'); // 長い数字の並び（法人番号など）は保存しない
  assert.equal(store.summary('2026-12').income, 0);
  assert.equal(store.issues().length, 0);
  assert.deepEqual(store.addDocuments({ withholdings: [w] }), { payslips: 0, withholdings: 0, skipped: 1 });

  assert.throws(() => store.addDocuments({}), MoneyInputError);
  assert.throws(() => store.addDocuments({ withholdings: [{ ...w, year: 26 }] }), MoneyInputError);
  assert.throws(() => store.addDocuments({ payslips: [slip({ net: 300001 })] }), MoneyInputError); // 手取りが総支給額より多い
  assert.throws(() => store.addDocuments({ payslips: [slip({ payDate: '2026-02-30' })] }), MoneyInputError);
  // 1件でもおかしければ、何も記録しない
  assert.throws(() => store.addDocuments({ payslips: [slip({ payDate: '2026-11-25' }), slip({ gross: 0 })] }), MoneyInputError);
  assert.equal(store.payslips('2026-11').length, 0);
});
