import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MoneyStore } from '../src/money/store.ts';
import { SURPLUS_REASONS } from '../src/money/surplus.ts';
import { tempFile } from './helpers.ts';

// 金額・名前はすべて架空
const row = (type: 'income' | 'expense', amount: number, category: string, date: string, memo = 'サンプル') => ({ type, amount, category, date, memo });

test('余り: 直前に終わった期間の、収入 − 固定費 − 生活費。今の期間の記録は入れない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addMany([
    row('income', 200000, '給与', '2026-11-25'),
    row('expense', 60000, '住まい', '2026-11-27'),
    row('expense', 80000, '食費', '2026-11-30'),
    // 今の期間（12月）の分は数えない
    row('income', 210000, '給与', '2026-12-25'),
    row('expense', 5000, '食費', '2026-12-03'),
  ]);
  assert.deepEqual(store.surplus('2026-12-31'), { amount: 60000, from: '2026-11-01', to: '2026-11-30' });
  // 給料日が決めてあれば、給料日から次の給料日の前日までで区切る（12/25 が今の期間の始まり）
  store.setPayday({ day: 25, shift: 'before', month: 'same' });
  assert.deepEqual(store.surplus('2027-01-01'), { amount: 200000 - 60000 - 80000 - 5000, from: '2026-11-25', to: '2026-12-24' });
});

test('余り: 賞与・収入に数えないもの・合計に数えない出金・自分の口座への振替は入れない。赤字はマイナスのまま返す', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addRule({ keywords: ['ヤマダタロウ'] });
  store.addRule({ keywords: ['サンプル開発部'], category: '開発部', applies: 'expense', exclude: true });
  store.addAccount({ name: 'サンプルペイ', keywords: ['サンプルペイ'] });
  store.addMany([
    row('income', 100000, '給与', '2026-11-25'),
    row('income', 300000, '賞与', '2026-11-10'),
    row('income', 50000, 'その他', '2026-11-12', 'ﾔﾏﾀﾞ ﾀﾛｳ'),
    row('expense', 20000, 'その他', '2026-11-13', 'サンプルペイ チャージ'),
    row('expense', 90000, 'その他', '2026-11-14', 'サンプル開発部 報酬'),
    row('expense', 130000, '食費', '2026-11-20'),
    row('expense', 100, '食費', '2026-12-01'),
  ]);
  assert.equal(store.surplus('2026-12-15').amount, -30000);
});

test('余り: 銀行の明細に入金が無い月は、給与明細の手取りを収入に数える', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addDocuments({ payslips: [{ kind: 'salary', payDate: '2026-11-25', gross: 250000, net: 200000, deductions: [{ name: '所得税', amount: 50000 }] }] });
  store.addMany([row('expense', 150000, '食費', '2026-11-20'), row('expense', 100, '食費', '2026-12-01')]);
  assert.equal(store.surplus('2026-12-15').amount, 50000);
});

test('余り: 記録が足りないときは数字を作らず、決まった理由だけを返す（金額や明細の中身は入れない）', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const reason = () => {
    const s = store.surplus('2026-12-15');
    assert.equal(s.amount, null);
    assert.deepEqual([s.from, s.to], ['2026-11-01', '2026-11-30']);
    return s.reason;
  };
  assert.equal(reason(), SURPLUS_REASONS.noIncome);
  store.addMany([row('income', 200000, '給与', '2026-11-25')]);
  assert.equal(reason(), SURPLUS_REASONS.noExpense);
  // 期間の途中までしか明細が入っていないと、支出が少なく見えて余りが多く出るので、出さない
  store.addMany([row('expense', 30000, '食費', '2026-11-10')]);
  assert.equal(reason(), SURPLUS_REASONS.notClosed);
  store.addMany([row('expense', 500, '食費', '2026-12-02')]);
  assert.equal(store.surplus('2026-12-15').amount, 170000);
  for (const r of Object.values(SURPLUS_REASONS)) assert.doesNotMatch(r, /\d/);
});

test('余り: 画面用の内訳（収入・固定費・生活費・カテゴリ別・大きい支出・確認が必要な件数）を出す。外に渡す形には内訳を入れない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addMany([
    row('income', 200000, '給与', '2026-11-25'),
    row('expense', 60000, '住まい', '2026-11-27'),
    row('expense', 30000, '食費', '2026-11-28'),
    row('expense', 50000, '食費', '2026-11-30'),
    row('expense', 70000, '振替', '2026-11-29'),
    row('expense', 100, '食費', '2026-12-01'),
  ]);
  const d = store.surplusDetail('2026-12-15');
  assert.deepEqual([d.amount, d.income, d.fixed, d.living, d.issues], [-10000, 200000, 60000, 150000, 1]);
  assert.deepEqual(d.byCategory, [{ category: '食費', amount: 80000 }, { category: '振替', amount: 70000 }, { category: '住まい', amount: 60000 }]);
  assert.deepEqual(d.largest.map((e) => e.amount), [70000, 60000, 50000, 30000]);
  assert.deepEqual(Object.keys(store.surplus('2026-12-15')).sort(), ['amount', 'from', 'to']);
});
