import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MoneyStore } from '../src/money/store.ts';
import { SURPLUS_REASONS } from '../src/money/surplus.ts';
import { tempFile } from './helpers.ts';

// 金額・名前はすべて架空
const row = (type: 'income' | 'expense', amount: number, category: string, date: string, memo = 'サンプル') => ({ type, amount, category, date, memo });

test('開発部に回せるお金: 今の期間の 収入 − 固定費（払った分とこれから払う見込み）。生活費は引かない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.setPayday({ day: 25, shift: 'before', month: 'same' });
  store.addMany([
    // 前の期間: 固定費の見込みの元になる
    row('income', 200000, '給与', '2026-11-25'),
    row('expense', 60000, '住まい', '2026-11-27'),
    row('expense', 8000, '通信', '2026-12-05'),
    row('expense', 150000, '食費', '2026-12-10'),
    // 今の期間（12/25〜1/24）
    row('income', 208000, '給与', '2026-12-25'),
    row('expense', 5000, '通信', '2026-12-27'),
    row('expense', 63000, '食費', '2026-12-30'),
  ]);
  // 固定費: 通信は 5,000 払い済みで、見込み 8,000 との差 3,000 と、住まい 60,000 がこれから
  const d = store.surplusDetail('2027-01-01');
  assert.deepEqual([d.income, d.source, d.fixedPaid, d.fixedUpcoming, d.amount], [208000, 'income', 5000, 63000, 140000]);
  assert.deepEqual(store.surplus('2027-01-01'), { amount: 140000, from: '2026-12-25', to: '2027-01-24' });
  // 「今日あと使えるお金」の画面と同じ数字になる（残り + 固定費以外で使った額）
  const p = store.plan('2027-01-01');
  assert.equal(d.amount, p.periodLeft! + p.spent);
  // 手で決めた「使う予算」は収入ではないので、ここには使わない
  store.setMonthlyBudget(100000);
  assert.equal(store.surplus('2027-01-01').amount, 140000);
});

test('開発部に回せるお金: 今の期間の収入がまだなら、過去の期間のうち一番少ない収入で見込む。賞与・収入に数えないものは入れない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addRule({ keywords: ['ヤマダタロウ'] });
  store.addMany([
    row('income', 200000, '給与', '2026-09-25'),
    row('income', 180000, '給与', '2026-10-23'),
    row('income', 300000, '賞与', '2026-10-10'),
    row('income', 50000, 'その他', '2026-10-12', 'ﾔﾏﾀﾞ ﾀﾛｳ'),
    row('expense', 70000, '住まい', '2026-10-27'),
  ]);
  const d = store.surplusDetail('2026-11-10');
  assert.deepEqual([d.source, d.income, d.fixedUpcoming, d.amount], ['estimate', 180000, 70000, 110000]);
});

test('開発部に回せるお金: 収入の記録が足りないときは数字を作らず、決まった理由だけを返す', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addMany([row('expense', 30000, '食費', '2026-12-10')]);
  store.setMonthlyBudget(100000);
  assert.deepEqual(store.surplus('2026-12-15'), { amount: null, from: '2026-12-01', to: '2026-12-31', reason: SURPLUS_REASONS.noIncome });
  for (const r of Object.values(SURPLUS_REASONS)) assert.doesNotMatch(r, /\d/);
});
